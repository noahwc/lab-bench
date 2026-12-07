#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const DEFAULT_BASE = 'https://piratenpanda.github.io/spektrafilm-stock-repo';
const RC_KEY = 'plugins/darkroom/spektrafilm/default_pack';
const WORKERS = 6;
const TIMEOUT_MS = 60000;

const USAGE = `Use dt-spektrafilm-sync to install Spektrafilm Pack Creator film packs for darktable.

usage: dt-spektrafilm-sync [options]

  --stocks a,b,c   The --stocks option installs only the named stocks. It also
                   adds the papers that their films print on.
  --dry-run        The --dry-run option shows the pack hash and the paths. It
                   changes no files.
  --force          The --force option edits darktablerc even while darktable
                   runs.
  --packs DIR      The --packs option sets the pack folder. The default is
                   ~/.local/share/darktable/spektrafilm/packs.
  --rc FILE        The --rc option sets the config file. The default is
                   ~/.config/darktable/darktablerc.
  --base URL       The --base option sets the site root. The default is
                   ${DEFAULT_BASE}.
  help             The word help shows this text. The -h and --help flags do
                   the same.
`;

/* ------------------------------------------------------------------- types */

interface TableDecl {
  identifier: string;
  kind: string;
  file: string;
  default?: boolean;
  scene_illuminant?: string;
}

interface Table {
  identifier: string;
  kind: string;
  file: string;
  size: number;
  sha256: string;
  decl: TableDecl;
}

interface Stock {
  stock: string;
  name: string;
  file: string;
  stage: 'filming' | 'printing';
  paper?: string | null;
  size: number;
  fnv: string;
  sha256: string;
}

interface Catalogue {
  built_at: string;
  pack_format: number;
  spektrafilm_version: string;
  pack_hash_seed: string;
  tables: Table[];
  stocks: Stock[];
  shared_files: Record<string, { size: number; sha256: string }>;
}

interface Selection {
  stocks: Stock[];
  films: number;
  papers: number;
  added: string[];
}

interface Changes {
  added: Stock[];
  changed: Stock[];
  dropped: string[];
}

interface Options {
  stocks: string[] | null;
  dryRun: boolean;
  force: boolean;
  help: boolean;
  packs: string | null;
  rc: string | null;
  base: string;
}

interface StagedFile {
  url: string;
  dest: string;
  sha: string;
}

/* ------------------------------------------------------------------ hashing */

function fnv(str: string, h: number): number {
  const bytes = Buffer.from(str, 'utf8');
  for (let i = 0; i < bytes.length; i++) h = Math.imul(h ^ bytes[i], 16777619) >>> 0;
  return h >>> 0;
}

const hex8 = (n: number): string => n.toString(16).padStart(8, '0');

function declaredTables(cat: Catalogue): TableDecl[] {
  return cat.tables
    .map((t, i) => ({ ...t.decl, default: i === 0 }))
    .sort((a, b) => (b.default ? 1 : 0) - (a.default ? 1 : 0));
}

// The pack identity from darktable-spektrafilm. Start with the catalogue seed.
// Add one line for each declared table, in declaration order. Then add one line
// for each profile, in file order.
function computeHash(cat: Catalogue, decls: TableDecl[], stocks: Stock[]): string {
  let h = parseInt(cat.pack_hash_seed, 16) >>> 0;
  for (const d of decls) h = fnv(`\ntable=${d.identifier}:${d.kind}:${d.file}`, h);
  const list: [string, string][] = stocks
    .map(s => [s.file.replace(/^profiles\//, ''), s.fnv])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  for (const [name, f] of list) h = fnv(`\nprofile=${name}:${f}`, h);
  return hex8(h);
}

/* ---------------------------------------------------------------- pack.json */

// Change only the declared tables and the pack hash. All other bytes stay the
// same.
function patchPackJson(raw: string, decls: TableDecl[], hash: string): string {
  const kv = /^\{"[^"]*": /.test(raw) ? [', ', ': '] : [',', ':'];
  const obj = (o: TableDecl): string =>
    '{' + Object.entries(o).map(([k, v]) => JSON.stringify(k) + kv[1] + JSON.stringify(v)).join(kv[0]) + '}';
  const decl: TableDecl[] = decls.map(d => {
    const c = { ...d };
    delete c.default;
    return c;
  });
  const def = decls.findIndex(d => d.default);
  if (def >= 0) decl[def].default = true;

  const key = '"spectral_upsampling"' + kv[1] + '[';
  const a = raw.indexOf(key);
  if (a < 0) throw new Error('pack.json declares no spectral_upsampling tables');
  const b = raw.indexOf(']', a + key.length);
  if (b < 0) throw new Error('pack.json has an unterminated spectral_upsampling array');
  let out = raw.slice(0, a + key.length - 1) + '[' + decl.map(obj).join(kv[0]) + raw.slice(b);

  const m = out.match(/"pack_hash"\s*:\s*"[0-9a-f]{8}"/);
  if (!m) throw new Error('pack.json carries no pack_hash');
  out = out.replace(m[0], `"pack_hash"${kv[1]}"${hash}"`);

  const check = JSON.parse(out);
  if (check.pack_hash !== hash) throw new Error('patched pack.json does not carry the computed hash');
  if (JSON.stringify(check.spectral_upsampling) !== JSON.stringify(decl))
    throw new Error('patched pack.json declares different spectral tables');
  return out;
}

/* --------------------------------------------------------------- selection */

function selectStocks(cat: Catalogue, wanted: string[] | null): Selection {
  const byId = new Map<string, Stock>(cat.stocks.map(s => [s.stock, s]));
  let picked: Set<string>;
  if (wanted && wanted.length) {
    const bad = wanted.filter(id => !byId.has(id));
    if (bad.length) throw new Error(`unknown stock${bad.length > 1 ? 's' : ''}: ${bad.join(', ')}`);
    picked = new Set(wanted);
  } else {
    picked = new Set(cat.stocks.map(s => s.stock));
  }
  const all = new Set(picked);
  const added: string[] = [];
  for (const id of picked) {
    const s = byId.get(id);
    if (s && s.stage === 'filming' && s.paper && byId.has(s.paper) && !all.has(s.paper)) {
      all.add(s.paper);
      added.push(s.paper);
    }
  }
  const stocks = [...all].sort().map(id => byId.get(id)!);
  const films = stocks.filter(s => s.stage === 'filming').length;
  if (!films) throw new Error('the selection has no film stocks; papers alone make an empty pack');
  return { stocks, films, papers: stocks.length - films, added: added.sort() };
}

function validateCatalogue(cat: unknown, url: string): void {
  const bad = (what: string): never => {
    throw new Error(`${url} is missing ${what}. The site may be mid-update. Try again later.`);
  };
  const file = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
  const sum = /^[0-9a-f]{64}$/;
  const c = cat as Catalogue | null;
  if (!c || typeof c !== 'object') bad('a catalogue');
  if (!(c.pack_format >= 3)) bad(`pack format 3 (got ${c.pack_format})`);
  if (!/^[0-9a-f]{8}$/.test(c.pack_hash_seed || '')) bad('pack_hash_seed');
  if (!Array.isArray(c.tables) || !c.tables.length) bad('spectral upsampling tables');
  for (const t of c.tables) {
    if (!t.identifier || !t.kind || !file.test(t.file || '') || !t.decl || !sum.test(t.sha256 || ''))
      bad(`metadata for table ${t.file || '?'}`);
  }
  if (!Array.isArray(c.stocks) || !c.stocks.length) bad('film stocks');
  for (const s of c.stocks) {
    if (
      !s.stock ||
      !/^profiles\/[A-Za-z0-9][A-Za-z0-9._-]*\.json$/.test(s.file || '') ||
      !s.stage ||
      !/^[0-9a-f]{8}$/.test(s.fnv || '') ||
      !sum.test(s.sha256 || '')
    )
      bad(`metadata for stock ${s.stock || '?'}`);
  }
  if (!sum.test(c.shared_files?.['pack.json']?.sha256 || '')) bad('the pack.json checksum');
}

/* ----------------------------------------------------------------------- rc */

function editRc(text: string, hash: string): string {
  const line = `${RC_KEY}=${hash}`;
  const lines = text.split('\n');
  const out: string[] = [];
  let seen = false;
  for (const l of lines) {
    if (l.startsWith(`${RC_KEY}=`)) {
      if (!seen) {
        out.push(line);
        seen = true;
      }
      continue;
    }
    out.push(l);
  }
  if (!seen) {
    if (out.length && out[out.length - 1] === '') out.splice(out.length - 1, 0, line);
    else out.push(line);
  }
  return out.join('\n');
}

/* ----------------------------------------------------------------------- io */

const sha256 = (b: Buffer): string => crypto.createHash('sha256').update(b).digest('hex');

async function get(url: string): Promise<Buffer> {
  let last = new Error('fetch failed');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetch(url, {
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { 'user-agent': 'dt-spektrafilm-sync' },
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return Buffer.from(await r.arrayBuffer());
    } catch (e) {
      last = e as Error;
    }
  }
  throw new Error(`${url}: ${last.message}`);
}

async function pool<T>(items: T[], n: number, fn: (item: T) => Promise<void>): Promise<void> {
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) await fn(items[i++]);
    })
  );
}

function readRc(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw e;
  }
}

function writeRc(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let mode = 0o644;
  try {
    mode = fs.statSync(file).mode & 0o777;
  } catch {}
  const tmp = `${file}.dt-spektrafilm-sync-${process.pid}`;
  fs.writeFileSync(tmp, text);
  fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, file);
}

function packHashOf(dir: string): string | null {
  try {
    const p = JSON.parse(fs.readFileSync(path.join(dir, 'pack.json'), 'utf8'));
    return typeof p.pack_hash === 'string' ? p.pack_hash : null;
  } catch {
    return null;
  }
}

function packComplete(dir: string, hash: string, tables: Table[], stocks: Stock[]): boolean {
  if (packHashOf(dir) !== hash) return false;
  if (!tables.every(t => fs.existsSync(path.join(dir, t.file)))) return false;
  let names: string[];
  try {
    names = fs.readdirSync(path.join(dir, 'profiles'));
  } catch {
    return false;
  }
  if (names.length !== stocks.length) return false;
  const want = new Set(stocks.map(s => path.basename(s.file)));
  return names.every(n => want.has(n));
}

function darktableRunning(): boolean {
  return spawnSync('pgrep', ['-x', 'darktable'], { stdio: 'ignore' }).status === 0;
}

/* ------------------------------------------------------------------ changes */

function profileShas(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  let names: string[];
  try {
    names = fs.readdirSync(path.join(dir, 'profiles'));
  } catch {
    return out;
  }
  for (const n of names) {
    try {
      out.set(n, sha256(fs.readFileSync(path.join(dir, 'profiles', n))));
    } catch {}
  }
  return out;
}

function diffStocks(prev: Map<string, string>, stocks: Stock[]): Changes {
  const now = new Map<string, Stock>(stocks.map(s => [path.basename(s.file), s]));
  const added: Stock[] = [];
  const changed: Stock[] = [];
  const dropped: string[] = [];
  for (const [name, s] of now) {
    const sha = prev.get(name);
    if (sha === undefined) added.push(s);
    else if (sha !== s.sha256) changed.push(s);
  }
  for (const name of prev.keys()) if (!now.has(name)) dropped.push(name);
  return { added, changed, dropped };
}

// Find the pack that this run replaces. Use the pack that darktablerc names.
// If there is none, use the newest other pack folder. An older darktable build
// uses that folder.
function previousPackDir(packsDir: string, exclude: string, rcText: string): string | null {
  const key = RC_KEY.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const named = rcText.match(new RegExp(`^${key}=([0-9a-f]{8})$`, 'm'));
  if (named && named[1] !== exclude) {
    const dir = path.join(packsDir, named[1]);
    if (fs.existsSync(path.join(dir, 'pack.json'))) return dir;
  }
  let names: string[];
  try {
    names = fs.readdirSync(packsDir);
  } catch {
    return null;
  }
  let best: string | null = null;
  let bestTime = -1;
  for (const n of names) {
    if (!/^[0-9a-f]{8}$/.test(n) || n === exclude) continue;
    const dir = path.join(packsDir, n);
    if (!fs.existsSync(path.join(dir, 'pack.json'))) continue;
    const time = fs.statSync(dir).mtimeMs;
    if (time > bestTime) {
      bestTime = time;
      best = dir;
    }
  }
  return best;
}

const LISTED = 8;

function changeLines({ added, changed, dropped }: Changes, from: string): string[] {
  const out = [
    `changes    ${added.length} new, ${changed.length} changed, ${dropped.length} dropped (from ${path.basename(from)})`,
  ];
  const list = (sym: string, items: (Stock | string)[]): void => {
    const names = items.slice(0, LISTED).map(x => (typeof x === 'string' ? x : x.name));
    const more = items.length > LISTED ? ` (+${items.length - LISTED} more)` : '';
    out.push(`         ${sym} ${names.join(', ')}${more}`);
  };
  if (added.length) list('+', added);
  if (changed.length) list('~', changed);
  if (dropped.length) list('-', dropped);
  return out;
}

const tilde = (p: string): string => {
  const home = os.homedir();
  return home && p.startsWith(home + path.sep) ? '~' + p.slice(home.length) : p;
};

/* --------------------------------------------------------------------- main */

function parseArgs(argv: string[]): Options {
  const opts: Options = { stocks: null, dryRun: false, force: false, help: false, packs: null, rc: null, base: DEFAULT_BASE };
  const valueOf = (a: string): string | undefined => {
    const eq = a.indexOf('=');
    return eq >= 0 ? a.slice(eq + 1) : undefined;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--force') opts.force = true;
    else if (a === '--help' || a === '-h' || a === 'help') opts.help = true;
    else {
      const name = a.startsWith('--') ? a.slice(2).split('=')[0] : a;
      if (!['stocks', 'packs', 'rc', 'base'].includes(name)) throw new Error(`unknown argument: ${a}`);
      const v = valueOf(a) ?? argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      if (name === 'stocks') opts.stocks = v.split(',').map(s => s.trim()).filter(Boolean);
      else (opts as unknown as Record<string, string>)[name] = v;
    }
  }
  return opts;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(USAGE);
    return;
  }
  const base = opts.base.replace(/\/+$/, '');
  const catalogUrl = `${base}/data/catalog.json`;
  const packsDir = opts.packs || path.join(os.homedir(), '.local/share/darktable/spektrafilm/packs');
  const rcFile = opts.rc || path.join(os.homedir(), '.config/darktable/darktablerc');

  const cat = JSON.parse((await get(catalogUrl)).toString('utf8')) as Catalogue;
  validateCatalogue(cat, catalogUrl);
  const sel = selectStocks(cat, opts.stocks);
  const decls = declaredTables(cat);
  const hash = computeHash(cat, decls, sel.stocks);
  const target = path.join(packsDir, hash);

  const installed = packComplete(target, hash, cat.tables, sel.stocks);
  const rcText = readRc(rcFile);
  const rcOk = rcText.split('\n').includes(`${RC_KEY}=${hash}`);

  const summary = [
    `catalogue  ${cat.built_at}, ${cat.stocks.length} stocks, pack format ${cat.pack_format}, spektrafilm ${cat.spektrafilm_version}`,
    `selection  ${sel.films} films, ${sel.papers} print stocks${sel.added.length ? ` (+${sel.added.length} papers their films print on)` : ''}, tables ${decls.map(t => t.identifier).join(' + ')}`,
    `pack hash  ${hash}`,
  ];

  let changes: Changes | null = null;
  let from: string | null = null;
  if (!installed) {
    from = previousPackDir(packsDir, hash, rcText);
    if (from) changes = diffStocks(profileShas(from), sel.stocks);
  }
  const changeBlock = changes
    ? changeLines(changes, from!)
    : !installed
      ? [`changes    first run, ${sel.stocks.length} stocks, no earlier pack to compare`]
      : [];

  if (installed && rcOk) {
    process.stdout.write(summary.join('\n') + `\n\nup to date\n`);
    return;
  }

  if (opts.dryRun) {
    process.stdout.write(
      summary.join('\n') +
        '\n\n' +
        (changeBlock.length ? changeBlock.join('\n') + '\n' : '') +
        `${installed ? 'already installed' : 'would install'}  ${tilde(target)}\n` +
        `${rcOk ? 'rc unchanged' : 'would set'}  ${RC_KEY}=${hash}\n`
    );
    return;
  }

  if (!installed) {
    fs.mkdirSync(packsDir, { recursive: true });
    for (const n of fs.readdirSync(packsDir)) {
      if (n.startsWith('.dt-spektrafilm-sync-')) fs.rmSync(path.join(packsDir, n), { recursive: true, force: true });
    }
    const tmp = fs.mkdtempSync(path.join(packsDir, '.dt-spektrafilm-sync-'));
    try {
      const files: StagedFile[] = [
        { url: `${base}/data/pack/pack.json`, dest: 'pack.json', sha: cat.shared_files['pack.json'].sha256 },
        ...cat.tables.map(t => ({ url: `${base}/data/pack/${t.file}`, dest: t.file, sha: t.sha256 })),
        ...sel.stocks.map(s => ({ url: `${base}/data/pack/${s.file}`, dest: s.file, sha: s.sha256 })),
      ];
      process.stderr.write(`fetching ${files.length} files\n`);
      await pool(files, WORKERS, async f => {
        const buf = await get(f.url);
        if (sha256(buf) !== f.sha) throw new Error(`${f.url} does not match the catalogue checksum`);
        const dest = path.join(tmp, f.dest);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, buf);
      });
      const packPath = path.join(tmp, 'pack.json');
      fs.writeFileSync(packPath, patchPackJson(fs.readFileSync(packPath, 'utf8'), decls, hash));
      if (!packComplete(tmp, hash, cat.tables, sel.stocks)) throw new Error('staged pack did not verify');
      if (fs.existsSync(target)) {
        const old = `${target}.dt-spektrafilm-sync-old-${process.pid}`;
        fs.renameSync(target, old);
        try {
          fs.renameSync(tmp, target);
        } catch (e) {
          fs.renameSync(old, target);
          throw e;
        }
        fs.rmSync(old, { recursive: true, force: true });
      } else {
        fs.renameSync(tmp, target);
      }
    } catch (e) {
      fs.rmSync(tmp, { recursive: true, force: true });
      throw e;
    }
  }

  let rcNote = 'unchanged';
  if (!rcOk) {
    if (darktableRunning() && !opts.force) {
      rcNote = 'skipped, darktable is running; quit it and rerun, or add this line to darktablerc:';
    } else {
      writeRc(rcFile, editRc(rcText, hash));
      rcNote = `${rcText.includes(`${RC_KEY}=`) ? 'updated' : 'added'}`;
    }
  }

  const size = sel.stocks.reduce((n, s) => n + s.size, 0) + cat.tables.reduce((n, t) => n + t.size, 0);
  const lines = [...summary, ''];
  if (changeBlock.length) lines.push(...changeBlock, '');
  lines.push(
    `pack  ${tilde(target)}, ${sel.stocks.length} profiles, ${(size / 1048576).toFixed(1)} MB`,
    `rc    ${rcNote === 'unchanged' ? `${RC_KEY}=${hash} (unchanged)` : rcNote.startsWith('skipped') ? `not changed, ${rcNote}` : `${RC_KEY}=${hash} (${rcNote})`}`
  );
  if (rcNote.startsWith('skipped')) lines.push(`      ${RC_KEY}=${hash}`);
  lines.push('', 'restart darktable to pick it up.');
  process.stdout.write(lines.join('\n') + '\n');
}

module.exports = {
  fnv,
  hex8,
  declaredTables,
  computeHash,
  patchPackJson,
  selectStocks,
  validateCatalogue,
  editRc,
  parseArgs,
  profileShas,
  diffStocks,
  previousPackDir,
  changeLines,
};

if (require.main === module) {
  main().catch((e: Error) => {
    process.stderr.write(`dt-spektrafilm-sync: ${e.message}\n`);
    process.exit(1);
  });
}
