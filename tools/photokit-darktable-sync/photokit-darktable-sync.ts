#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const TAG_ROOT = 'Apple Photos';
const RED_LABEL = '0';

const JPEG_EXT = new Set(['.jpg', '.jpeg', '.jpe', '.jfif']);
const RAW_EXT = new Set([
  '.3fr', '.arw', '.cr2', '.cr3', '.crw', '.dcr', '.dng', '.erf', '.iiq',
  '.kdc', '.mef', '.mos', '.mrw', '.nef', '.nrw', '.orf', '.pef', '.raf',
  '.raw', '.rw2', '.rwl', '.sr2', '.srf', '.srw', '.x3f',
]);
const OTHER_EXT = new Set(['.heic', '.heif', '.png', '.tif', '.tiff', '.webp']);
const IMAGE_EXT = new Set([...JPEG_EXT, ...RAW_EXT, ...OTHER_EXT]);

const USAGE = `Use photokit-darktable-sync to copy album and favourite state from Apple Photos into darktable XMP sidecars.

usage: photokit-darktable-sync --album NAME --source DIR [options]

  --album NAME     The --album option names the Photos album to read. The name
                   must match exactly.
  --source DIR     The --source option sets the folder of original images to
                   search for matching files and sidecars.
  --recursive      The --recursive option also searches subfolders of --source.
                   The default reads only the top level.
  --dry-run        The --dry-run option shows the planned changes. It changes
                   no files.
  --force          The --force option writes sidecars even while darktable
                   runs.
  --touch          The --touch option refreshes the modification time of every
                   matched sidecar, including unchanged ones, so darktable
                   offers it for reload.
  help             The word help shows this text. The -h and --help flags do
                   the same.

The tool tags matched images with "Apple Photos|<album>" and marks favourites
with the red colour label. Quit darktable before you run it, then reload the
changed XMP files in darktable.
`;

/* ------------------------------------------------------------------- types */

interface PhotoAsset {
  filename: string;
  favorite: boolean;
}

interface SourceFile {
  path: string;
  name: string;
  dir: string;
  stem: string;
  ext: string;
  kind: 'jpeg' | 'raw' | 'other';
}

interface Match {
  files: SourceFile[];
  favourite: boolean;
  assets: PhotoAsset[];
}

interface Ambiguous {
  name: string;
  files: SourceFile[];
}

interface Conflict {
  name: string;
  favourites: boolean[];
}

interface MatchResult {
  matches: Match[];
  missing: PhotoAsset[];
  ignored: PhotoAsset[];
  ambiguous: Ambiguous[];
  conflicts: Conflict[];
}

interface SidecarPlan {
  path: string;
  exists: boolean;
  created: boolean;
  changed: boolean;
  tagAdded: boolean;
  redAdded: boolean;
  redRemoved: boolean;
  text: string;
}

interface PlanError {
  path: string;
  error: string;
}

interface WriteError {
  path: string;
  error: string;
}

interface Options {
  album: string | null;
  source: string | null;
  recursive: boolean;
  dryRun: boolean;
  force: boolean;
  touch: boolean;
  help: boolean;
}

interface ElementBounds {
  start: number;
  openEnd: number;
  innerStart: number;
  innerEnd: number;
  end: number;
  selfClosing: boolean;
}

interface Container {
  qname: string;
  start: number;
  openEnd: number;
  closeStart: number;
  selfClosing: boolean;
}

interface ItemBounds {
  value: string;
  start: number;
  end: number;
}

interface XmpOptions {
  album: string;
  favourite: boolean;
}

interface XmpResult {
  text: string;
  changed: boolean;
  tagAdded: boolean;
  redAdded: boolean;
  redRemoved: boolean;
}

/* ------------------------------------------------------------------- names */

const albumTag = (album: string): string => `${TAG_ROOT}|${album}`;

function validateAlbumName(name: string): string {
  if (!name) throw new Error('album name is empty');
  if (/[|\u0000-\u001F\u007F]/.test(name)) {
    throw new Error('album name contains a pipe or control character');
  }
  return name;
}

function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

/* ------------------------------------------------------------------- cli */

function parseArgs(argv: string[]): Options {
  const opts: Options = {
    album: null,
    source: null,
    recursive: false,
    dryRun: false,
    force: false,
    touch: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--recursive') opts.recursive = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--force') opts.force = true;
    else if (a === '--touch') opts.touch = true;
    else if (a === '--help' || a === '-h' || a === 'help') opts.help = true;
    else {
      const eq = a.indexOf('=');
      const name = a.startsWith('--') ? (eq >= 0 ? a.slice(2, eq) : a.slice(2)) : a;
      if (name !== 'album' && name !== 'source') throw new Error(`unknown argument: ${a}`);
      const v = eq >= 0 ? a.slice(eq + 1) : argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      if (name === 'album') opts.album = v;
      else opts.source = v;
    }
  }
  return opts;
}

/* ------------------------------------------------------------------- photos */

const FIELD = '\u001F';
const RECORD = '\u001E';

function appleString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function photosScript(album: string): string {
  return `tell application "Photos"
  set matches to (every album whose name is ${appleString(album)})
  if (count of matches) is 0 then return "NOT_FOUND"
  if (count of matches) > 1 then return "AMBIGUOUS"
  set theAlbum to item 1 of matches
  set theItems to (media items of theAlbum)
  set fs to (ASCII character 31)
  set rs to (ASCII character 30)
  set out to {}
  repeat with anItem in theItems
    set fav to "false"
    set fname to ""
    try
      set fav to (favorite of anItem as text)
    end try
    try
      set fname to (filename of anItem)
    end try
    set end of out to (fav & fs & fname)
  end repeat
  set AppleScript's text item delimiters to rs
  set joined to out as text
  set AppleScript's text item delimiters to ""
  return joined
end tell`;
}

function parsePhotoRecords(raw: string): PhotoAsset[] {
  if (!raw) return [];
  return raw
    .split(RECORD)
    .map(record => {
      const cut = record.indexOf(FIELD);
      if (cut < 0) return null;
      return { filename: record.slice(cut + 1), favorite: record.slice(0, cut) === 'true' };
    })
    .filter((asset): asset is PhotoAsset => Boolean(asset && asset.filename));
}

function readPhotosAlbum(album: string): PhotoAsset[] {
  if (process.platform !== 'darwin') throw new Error('Apple Photos is only available on macOS');
  const r = spawnSync('osascript', ['-e', photosScript(album)], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error) throw new Error(`could not run osascript: ${r.error.message}`);
  if (r.status !== 0) {
    const msg = (r.stderr || '').trim().split('\n').pop() || `osascript exited ${r.status}`;
    const denied = /not authorized|not allowed|-1743/i.test(msg);
    throw new Error(
      denied
        ? `could not read Photos: ${msg}. Allow automation in System Settings > Privacy & Security > Automation.`
        : `could not read Photos: ${msg}`
    );
  }
  const raw = (r.stdout || '').replace(/\r?\n$/, '');
  if (raw === 'NOT_FOUND') throw new Error(`no album named "${album}"`);
  if (raw === 'AMBIGUOUS') throw new Error(`more than one album is named "${album}"`);
  return parsePhotoRecords(raw);
}

/* -------------------------------------------------------------------- source */

function kindOf(ext: string): 'jpeg' | 'raw' | 'other' {
  if (JPEG_EXT.has(ext)) return 'jpeg';
  if (RAW_EXT.has(ext)) return 'raw';
  return 'other';
}

function indexSource(root: string, recursive = false): SourceFile[] {
  const out: SourceFile[] = [];
  const walk = (dir: string): void => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name.startsWith('.')) continue;
      if (ent.name.toLowerCase().endsWith('.photoslibrary')) continue;
      const p = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        if (recursive) walk(p);
        continue;
      }
      if (!ent.isFile()) continue;
      const ext = path.extname(ent.name).toLowerCase();
      if (!IMAGE_EXT.has(ext)) continue;
      out.push({
        path: p,
        name: ent.name,
        dir,
        stem: path.basename(ent.name, path.extname(ent.name)),
        ext,
        kind: kindOf(ext),
      });
    }
  };
  walk(root);
  out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return out;
}

const groupKey = (f: SourceFile): string => path.join(f.dir, f.stem.toLowerCase());

/* ------------------------------------------------------------------ matching */

function matchAssets(assets: PhotoAsset[], files: SourceFile[]): MatchResult {
  const byName = new Map<string, SourceFile[]>();
  const byStem = new Map<string, SourceFile[]>();
  for (const f of files) {
    const named = byName.get(f.name.toLowerCase());
    if (named) named.push(f);
    else byName.set(f.name.toLowerCase(), [f]);
    const stem = f.stem.toLowerCase();
    const stemmed = byStem.get(stem);
    if (stemmed) stemmed.push(f);
    else byStem.set(stem, [f]);
  }

  const collected = new Map<string, { files: SourceFile[]; assets: PhotoAsset[]; favourites: boolean[] }>();
  const missing: PhotoAsset[] = [];
  const ignored: PhotoAsset[] = [];
  const ambiguous: Ambiguous[] = [];
  const conflicts: Conflict[] = [];

  for (const a of assets) {
    const ext = path.extname(a.filename).toLowerCase();
    if (!IMAGE_EXT.has(ext)) {
      ignored.push(a);
      continue;
    }

    let group: SourceFile[];
    const hits = byName.get(a.filename.toLowerCase());
    if (hits && hits.length) {
      if (hits.length > 1) {
        ambiguous.push({ name: a.filename, files: hits });
        continue;
      }
      const stemmed = byStem.get(hits[0].stem.toLowerCase()) || [];
      group = stemmed.filter(f => f.dir === hits[0].dir);
    } else {
      const stem = path.basename(a.filename, path.extname(a.filename)).toLowerCase();
      const stemmed = byStem.get(stem) || [];
      if (!stemmed.length) {
        missing.push(a);
        continue;
      }
      if (new Set(stemmed.map(f => f.dir)).size > 1) {
        ambiguous.push({ name: a.filename, files: stemmed });
        continue;
      }
      group = stemmed;
    }

    if (group.length > 2) {
      ambiguous.push({ name: a.filename, files: group });
      continue;
    }
    if (group.length === 2) {
      const kinds = group.map(f => f.kind).sort();
      if (!(kinds[0] === 'jpeg' && kinds[1] === 'raw')) {
        ambiguous.push({ name: a.filename, files: group });
        continue;
      }
    }
    const key = groupKey(group[0]);
    const entry = collected.get(key);
    if (entry) {
      entry.assets.push(a);
      entry.favourites.push(a.favorite);
    } else {
      collected.set(key, { files: group, assets: [a], favourites: [a.favorite] });
    }
  }

  const matches: Match[] = [];
  for (const entry of collected.values()) {
    const favourites = [...new Set(entry.favourites)];
    if (favourites.length > 1) {
      conflicts.push({ name: entry.files[0].name, favourites });
      continue;
    }
    matches.push({ files: entry.files, favourite: favourites[0], assets: entry.assets });
  }
  matches.sort((a, b) => (a.files[0].path < b.files[0].path ? -1 : 1));
  return { matches, missing, ignored, ambiguous, conflicts };
}

/* ----------------------------------------------------------------------- xml */

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function decodeXml(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (m, g: string) => {
    if (g === 'amp') return '&';
    if (g === 'lt') return '<';
    if (g === 'gt') return '>';
    if (g === 'quot') return '"';
    if (g === 'apos') return "'";
    if (g[1] === 'x') return String.fromCodePoint(parseInt(g.slice(2), 16));
    return String.fromCodePoint(parseInt(g.slice(1), 10));
  });
}

function tagEnd(text: string, from: number): number {
  let quote: string | null = null;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '>') {
      return i;
    }
  }
  return -1;
}

function findElement(text: string, qname: string, from: number, to: number): ElementBounds | null {
  const needle = `<${qname}`;
  let i = from;
  while (i < to) {
    const at = text.indexOf(needle, i);
    if (at < 0 || at >= to) return null;
    const next = text[at + needle.length];
    if (next && !/[\s/>]/.test(next)) {
      i = at + needle.length;
      continue;
    }
    const gt = tagEnd(text, at + needle.length);
    if (gt < 0 || gt >= to) return null;
    const open = text.slice(at, gt + 1);
    if (/\/\s*>$/.test(open)) {
      return { start: at, openEnd: gt + 1, innerStart: gt + 1, innerEnd: gt + 1, end: gt + 1, selfClosing: true };
    }
    const closeAt = text.indexOf(`</${qname}`, gt + 1);
    if (closeAt < 0 || closeAt >= to) return null;
    const closeGt = tagEnd(text, closeAt + 2 + qname.length);
    if (closeGt < 0 || closeGt >= to) return null;
    return {
      start: at,
      openEnd: gt + 1,
      innerStart: gt + 1,
      innerEnd: closeAt,
      end: closeGt + 1,
      selfClosing: false,
    };
  }
  return null;
}

function findDesc(text: string): ElementBounds {
  const d = findElement(text, 'rdf:Description', 0, text.length);
  if (!d) throw new Error('no rdf:Description element');
  if (findElement(text, 'rdf:Description', d.end, text.length)) {
    throw new Error('more than one rdf:Description element');
  }
  return d;
}

function findContainer(inner: string): Container | null {
  for (const qname of ['rdf:Bag', 'rdf:Seq']) {
    const el = findElement(inner, qname, 0, inner.length);
    if (!el) continue;
    return { qname, start: el.start, openEnd: el.openEnd, closeStart: el.innerEnd, selfClosing: el.selfClosing };
  }
  return null;
}

function listItems(inner: string): ItemBounds[] {
  const out: ItemBounds[] = [];
  let i = 0;
  while (i < inner.length) {
    const at = inner.indexOf('<rdf:li', i);
    if (at < 0) break;
    const next = inner[at + 7];
    if (next && !/[\s/>]/.test(next)) {
      i = at + 7;
      continue;
    }
    const gt = tagEnd(inner, at + 7);
    if (gt < 0) break;
    if (/\/\s*>$/.test(inner.slice(at, gt + 1))) {
      out.push({ value: '', start: at, end: gt + 1 });
      i = gt + 1;
      continue;
    }
    const closeAt = inner.indexOf('</rdf:li', gt + 1);
    if (closeAt < 0) break;
    const closeGt = tagEnd(inner, closeAt + 8);
    if (closeGt < 0) break;
    out.push({ value: inner.slice(gt + 1, closeAt), start: at, end: closeGt + 1 });
    i = closeGt + 1;
  }
  return out;
}

function lineIndent(text: string, pos: number): string {
  const start = text.lastIndexOf('\n', pos) + 1;
  const pre = text.slice(start, pos);
  return /^[ \t]*$/.test(pre) ? pre : '';
}

function childIndent(text: string, desc: ElementBounds): string {
  const inner = text.slice(desc.innerStart, desc.innerEnd);
  const m = inner.match(/\n([ \t]+)</);
  if (m) return m[1];
  return `${lineIndent(text, desc.innerEnd)} `;
}

function buildCollection(qname: string, values: string[], indent: string, kind: 'Bag' | 'Seq'): string {
  const li = values.map(v => `${indent}    <rdf:li>${escapeXml(v)}</rdf:li>`).join('\n');
  return `${indent}<${qname}>\n${indent}  <rdf:${kind}>\n${li}\n${indent}  </rdf:${kind}>\n${indent}</${qname}>`;
}

function insertChild(text: string, desc: ElementBounds, node: string): string {
  const closeAt = desc.innerEnd;
  const lineStart = text.lastIndexOf('\n', closeAt) + 1;
  if (/^[ \t]*$/.test(text.slice(lineStart, closeAt))) {
    return text.slice(0, lineStart) + node + '\n' + text.slice(lineStart);
  }
  return text.slice(0, closeAt) + '\n' + node + '\n' + text.slice(closeAt);
}

function removeElement(text: string, el: ElementBounds): string {
  let start = el.start;
  const lineStart = text.lastIndexOf('\n', el.start) + 1;
  if (/^[ \t]*$/.test(text.slice(lineStart, el.start))) start = lineStart;
  let end = el.end;
  const nl = text.indexOf('\n', end);
  if (nl >= 0 && /^[ \t\r]*$/.test(text.slice(end, nl))) end = nl + 1;
  return text.slice(0, start) + text.slice(end);
}

function replaceElement(text: string, el: ElementBounds, build: (indent: string) => string): string {
  const lineStart = text.lastIndexOf('\n', el.start) + 1;
  const atLineStart = /^[ \t]*$/.test(text.slice(lineStart, el.start));
  const start = atLineStart ? lineStart : el.start;
  const indent = lineIndent(text, el.start);
  return text.slice(0, start) + build(indent) + text.slice(el.end);
}

function ensureNamespaces(text: string, desc: ElementBounds): string {
  const decls: [string, string][] = [
    ['dc', 'http://purl.org/dc/elements/1.1/'],
    ['lr', 'http://ns.adobe.com/lightroom/1.0/'],
    ['darktable', 'http://darktable.sf.net/'],
  ];
  const need = decls.filter(([prefix]) => !new RegExp(`xmlns:${prefix}\\s*=`).test(text));
  if (!need.length) return text;
  const attrs = need.map(([prefix, uri]) => ` xmlns:${prefix}="${uri}"`).join('');
  const open = text.slice(desc.start, desc.openEnd);
  const at = /\/\s*>$/.test(open) ? desc.start + open.replace(/\/\s*>$/, '').length : desc.openEnd - 1;
  return text.slice(0, at) + attrs + text.slice(at);
}

function setBagValue(
  text: string,
  qname: string,
  value: string,
  want: boolean,
  kind: 'Bag' | 'Seq' = 'Bag'
): { text: string; changed: boolean } {
  const desc = findDesc(text);
  const el = findElement(text, qname, desc.innerStart, desc.innerEnd);

  if (!el) {
    if (!want) return { text, changed: false };
    return {
      text: insertChild(text, desc, buildCollection(qname, [value], childIndent(text, desc), kind)),
      changed: true,
    };
  }

  if (el.selfClosing) {
    if (!want) return { text: removeElement(text, el), changed: true };
    return {
      text: replaceElement(text, el, indent => buildCollection(qname, [value], indent, kind)),
      changed: true,
    };
  }

  const inner = text.slice(el.innerStart, el.innerEnd);
  const container = findContainer(inner);
  if (!container) {
    if (!want) return { text, changed: false };
    if (inner.trim() === '') {
      return {
        text: replaceElement(text, el, indent => buildCollection(qname, [value], indent, kind)),
        changed: true,
      };
    }
    throw new Error(`<${qname}> has no rdf:Bag or rdf:Seq`);
  }

  if (container.selfClosing) {
    const open = inner.slice(container.start, container.openEnd).replace(/\/\s*>$/, '>');
    const expanded = `${open}</${container.qname}>`;
    const newInner = inner.slice(0, container.start) + expanded + inner.slice(container.openEnd);
    const newText = text.slice(0, el.innerStart) + newInner + text.slice(el.innerEnd);
    return setBagValue(newText, qname, value, want, kind);
  }

  const items = listItems(inner);
  const present = items.some(it => decodeXml(it.value).trim() === value);
  if (present === want) return { text, changed: false };

  let newInner: string;
  if (want) {
    const closeStart = container.closeStart;
    const lineStart = inner.lastIndexOf('\n', closeStart) + 1;
    const closingIndent = inner.slice(lineStart, closeStart);
    const li = `<rdf:li>${escapeXml(value)}</rdf:li>`;
    if (/^[ \t]*$/.test(closingIndent)) {
      let indent = `${closingIndent}  `;
      if (items.length) {
        const liLine = inner.lastIndexOf('\n', items[0].start) + 1;
        const liIndent = inner.slice(liLine, items[0].start);
        if (/^[ \t]*$/.test(liIndent)) indent = liIndent;
      }
      newInner = inner.slice(0, lineStart) + indent + li + '\n' + inner.slice(lineStart);
    } else {
      newInner = inner.slice(0, closeStart) + li + inner.slice(closeStart);
    }
  } else {
    const hit = items.find(it => decodeXml(it.value).trim() === value)!;
    let start = hit.start;
    const lineStart = inner.lastIndexOf('\n', hit.start) + 1;
    if (/^[ \t]*$/.test(inner.slice(lineStart, hit.start))) start = lineStart;
    let end = hit.end;
    const nl = inner.indexOf('\n', end);
    if (nl >= 0 && /^[ \t\r]*$/.test(inner.slice(end, nl))) end = nl + 1;
    newInner = inner.slice(0, start) + inner.slice(end);
  }

  return { text: text.slice(0, el.innerStart) + newInner + text.slice(el.innerEnd), changed: true };
}

// darktable ignores dc:subject when lr:hierarchicalSubject exists. Adding a
// hierarchy to a file with only dc:subject would drop its old tags on reload,
// so mirror them first.
function seedHierarchy(text: string): string {
  const d = findDesc(text);
  const dc = findElement(text, 'dc:subject', d.innerStart, d.innerEnd);
  if (!dc) return text;
  const dcValues = listItems(text.slice(dc.innerStart, dc.innerEnd))
    .map(it => decodeXml(it.value).trim())
    .filter(Boolean);
  if (!dcValues.length) return text;

  const lr = findElement(text, 'lr:hierarchicalSubject', d.innerStart, d.innerEnd);
  if (!lr) {
    return insertChild(text, d, buildCollection('lr:hierarchicalSubject', dcValues, childIndent(text, d), 'Bag'));
  }
  if (listItems(text.slice(lr.innerStart, lr.innerEnd)).length) return text;
  return replaceElement(text, lr, indent => buildCollection('lr:hierarchicalSubject', dcValues, indent, 'Bag'));
}

function updateXmp(input: string, opts: XmpOptions): XmpResult {
  const album = validateAlbumName(opts.album);
  let text = input;
  let desc = findDesc(text);

  if (desc.selfClosing) {
    const open = text.slice(desc.start, desc.openEnd).replace(/\/\s*>$/, '>');
    text = text.slice(0, desc.start) + open + '</rdf:Description>' + text.slice(desc.openEnd);
    desc = findDesc(text);
  }

  const openTag = text.slice(desc.start, desc.openEnd);
  if (/(^|\s)xmp:Label\s*=/.test(openTag)) throw new Error('uses xmp:Label');
  if (findElement(text, 'xmp:Label', desc.innerStart, desc.innerEnd)) throw new Error('uses xmp:Label');

  text = ensureNamespaces(text, desc);
  text = seedHierarchy(text);

  let tagAdded = false;

  let r = setBagValue(text, 'dc:subject', album, true, 'Bag');
  text = r.text;
  tagAdded = tagAdded || r.changed;

  r = setBagValue(text, 'lr:hierarchicalSubject', albumTag(album), true, 'Bag');
  text = r.text;
  tagAdded = tagAdded || r.changed;

  let redAdded = false;
  let redRemoved = false;

  r = setBagValue(text, 'darktable:colorlabels', RED_LABEL, opts.favourite, 'Seq');
  text = r.text;
  if (r.changed) {
    if (opts.favourite) redAdded = true;
    else redRemoved = true;
  }

  if (!opts.favourite) {
    const d = findDesc(text);
    const el = findElement(text, 'darktable:colorlabels', d.innerStart, d.innerEnd);
    if (el) {
      const empty = el.selfClosing || listItems(text.slice(el.innerStart, el.innerEnd)).length === 0;
      if (empty) text = removeElement(text, el);
    }
  }

  return { text, changed: text !== input, tagAdded, redAdded, redRemoved };
}

function minimalXmp(album: string, favourite: boolean): string {
  const skeleton = `<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="photokit-darktable-sync">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about=""
    xmlns:dc="http://purl.org/dc/elements/1.1/"
    xmlns:lr="http://ns.adobe.com/lightroom/1.0/"
    xmlns:darktable="http://darktable.sf.net/">
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>
`;
  return updateXmp(skeleton, { album, favourite }).text;
}

/* ------------------------------------------------------------------ planning */

function planSidecar(sidecar: string, album: string, favourite: boolean): SidecarPlan {
  if (!fs.existsSync(sidecar)) {
    return {
      path: sidecar,
      exists: false,
      created: true,
      changed: true,
      tagAdded: true,
      redAdded: favourite,
      redRemoved: false,
      text: minimalXmp(album, favourite),
    };
  }
  const input = fs.readFileSync(sidecar, 'utf8');
  const r = updateXmp(input, { album, favourite });
  return {
    path: sidecar,
    exists: true,
    created: false,
    changed: r.changed,
    tagAdded: r.tagAdded,
    redAdded: r.redAdded,
    redRemoved: r.redRemoved,
    text: r.text,
  };
}

function buildSidecarPlans(matches: Match[], album: string): { plans: SidecarPlan[]; errors: PlanError[] } {
  const plans: SidecarPlan[] = [];
  const errors: PlanError[] = [];
  const seen = new Set<string>();
  for (const m of matches) {
    for (const f of m.files) {
      const sidecar = `${f.path}.xmp`;
      if (seen.has(sidecar)) continue;
      seen.add(sidecar);
      try {
        plans.push(planSidecar(sidecar, album, m.favourite));
      } catch (e) {
        errors.push({ path: sidecar, error: (e as Error).message });
      }
    }
  }
  plans.sort((a, b) => (a.path < b.path ? -1 : 1));
  return { plans, errors };
}

/* --------------------------------------------------------------------- write */

function writeAtomic(file: string, text: string): void {
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.${path.basename(file)}.photokit-${process.pid}`);
  let mode = 0o644;
  try {
    mode = fs.statSync(file).mode & 0o777;
  } catch {}
  try {
    fs.writeFileSync(tmp, text, 'utf8');
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, file);
  } catch (e) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
    throw e;
  }
}

function applyPlan(plans: SidecarPlan[], touch = false): {
  written: number;
  created: number;
  updated: number;
  backups: number;
  touched: number;
  errors: WriteError[];
} {
  let written = 0;
  let created = 0;
  let updated = 0;
  let backups = 0;
  let touched = 0;
  const errors: WriteError[] = [];
  const now = new Date();
  for (const p of plans) {
    if (!p.changed) {
      if (touch) {
        try {
          fs.utimesSync(p.path, now, now);
          touched++;
        } catch (e) {
          errors.push({ path: p.path, error: (e as Error).message });
        }
      }
      continue;
    }
    try {
      if (p.exists) {
        const bak = `${p.path}.bak`;
        if (!fs.existsSync(bak)) {
          fs.copyFileSync(p.path, bak);
          fs.chmodSync(bak, fs.statSync(p.path).mode & 0o777);
          backups++;
        }
        writeAtomic(p.path, p.text);
        updated++;
      } else {
        writeAtomic(p.path, p.text);
        created++;
      }
      written++;
    } catch (e) {
      errors.push({ path: p.path, error: (e as Error).message });
    }
  }
  return { written, created, updated, backups, touched, errors };
}

function darktableRunning(): boolean {
  return spawnSync('pgrep', ['-x', 'darktable'], { stdio: 'ignore' }).status === 0;
}

/* -------------------------------------------------------------------- report */

const rel = (p: string, root: string): string => {
  const r = path.relative(root, p);
  return r.startsWith('..') ? p : r;
};

function changeLabel(p: SidecarPlan): string {
  const bits: string[] = [];
  if (p.created) bits.push('create');
  if (p.tagAdded) bits.push('+tag');
  if (p.redAdded) bits.push('+red');
  if (p.redRemoved) bits.push('-red');
  return bits.length ? bits.join(' ') : 'update';
}

/* ---------------------------------------------------------------------- main */

function main(): number {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (!opts.album) throw new Error('--album is required');
  if (!opts.source) throw new Error('--source is required');

  const album = validateAlbumName(opts.album);
  const source = expandHome(opts.source);
  if (!fs.existsSync(source) || !fs.statSync(source).isDirectory()) {
    throw new Error(`--source is not a directory: ${source}`);
  }

  const assets = readPhotosAlbum(album);
  const files = indexSource(source, opts.recursive);
  const m = matchAssets(assets, files);
  const { plans, errors: planErrors } = buildSidecarPlans(m.matches, album);

  const changed = plans.filter(p => p.changed);
  const created = changed.filter(p => p.created).length;
  const updated = changed.length - created;
  const unchanged = plans.length - changed.length;
  const matchedAssets = m.matches.reduce((n, x) => n + x.assets.length, 0);

  const lines: string[] = [
    `album      ${album}, ${assets.length} items`,
    `source     ${source}, ${files.length} image files${opts.recursive ? ' (recursive)' : ''}`,
    `matched    ${matchedAssets} items, ${plans.length} sidecars`,
    `changes    ${updated} update, ${created} create, ${unchanged} unchanged`,
  ];

  for (const p of changed) {
    lines.push(`           ${changeLabel(p).padEnd(14)} ${rel(p.path, source)}`);
  }

  if (m.missing.length) {
    lines.push(`missing    ${m.missing.length} items have no source file`);
    for (const a of m.missing) lines.push(`           ${a.filename}`);
  }
  if (m.ignored.length) {
    lines.push(`ignored    ${m.ignored.length} items are not still images`);
  }
  if (m.ambiguous.length) {
    lines.push(`ambiguous  ${m.ambiguous.length} items`);
    for (const a of m.ambiguous) {
      lines.push(`           ${a.name}: ${a.files.map(f => rel(f.path, source)).join(', ')}`);
    }
  }
  if (m.conflicts.length) {
    lines.push(`conflict   ${m.conflicts.length} items`);
    for (const c of m.conflicts) {
      lines.push(`           ${c.name}: favourites disagree (${c.favourites.join(' / ')})`);
    }
  }
  if (planErrors.length) {
    lines.push(`unsafe     ${planErrors.length} sidecars`);
    for (const e of planErrors) {
      lines.push(`           ${rel(e.path, source)}: ${e.error}`);
    }
  }

  const failed = m.ambiguous.length + m.conflicts.length + planErrors.length;

  if (opts.dryRun) {
    lines.push('', !changed.length && !failed ? 'up to date' : 'dry run, no files changed');
    process.stdout.write(`${lines.join('\n')}\n`);
    return failed ? 1 : 0;
  }

  if (changed.length && darktableRunning() && !opts.force) {
    lines.push('', 'darktable is running; quit it and rerun, or add --force');
    process.stdout.write(`${lines.join('\n')}\n`);
    return 1;
  }

  const w = applyPlan(plans, opts.touch);
  lines.push('');
  lines.push(
    `wrote      ${w.written} sidecars (${w.created} created, ${w.updated} updated, ${w.backups} backed up)`
  );
  if (opts.touch) {
    lines.push(`touched    ${w.touched} unchanged sidecars (refreshed for darktable reload)`);
  }
  if (w.errors.length) {
    lines.push(`write      ${w.errors.length} errors`);
    for (const e of w.errors) {
      lines.push(`           ${rel(e.path, source)}: ${e.error}`);
    }
  }
  process.stdout.write(`${lines.join('\n')}\n`);
  return failed + w.errors.length ? 1 : 0;
}

module.exports = {
  albumTag,
  validateAlbumName,
  expandHome,
  parseArgs,
  photosScript,
  parsePhotoRecords,
  indexSource,
  matchAssets,
  escapeXml,
  decodeXml,
  findElement,
  listItems,
  updateXmp,
  minimalXmp,
  planSidecar,
  applyPlan,
  changeLabel,
};

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (e) {
    process.stderr.write(`photokit-darktable-sync: ${(e as Error).message}\n`);
    process.exitCode = 1;
  }
}
