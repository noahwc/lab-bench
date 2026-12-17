'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const sync = require('../photokit-darktable-sync.ts');

const FIX = path.join(__dirname, 'fixtures');
const sample = fs.readFileSync(path.join(FIX, 'sample.xmp'), 'utf8');

const desc = (text: string): any => sync.findElement(text, 'rdf:Description', 0, text.length);

function values(text: string, qname: string): string[] {
  const d = desc(text);
  const el = sync.findElement(text, qname, d.innerStart, d.innerEnd);
  if (!el) return [];
  return sync.listItems(text.slice(el.innerStart, el.innerEnd)).map((i: any) => sync.decodeXml(i.value).trim());
}

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'photokit-darktable-sync-'));
}

/* -------------------------------------------------------------------- names */

test('album tags use a pipe hierarchy', () => {
  assert.equal(sync.albumTag('Italy 2026'), 'Apple Photos|Italy 2026');
});

test('album names with a pipe or control character are refused', () => {
  assert.equal(sync.validateAlbumName('Italy 2026'), 'Italy 2026');
  assert.equal(sync.validateAlbumName('Rock & Roll'), 'Rock & Roll');
  assert.throws(() => sync.validateAlbumName('a|b'), /pipe or control/);
  assert.throws(() => sync.validateAlbumName('a\nb'), /pipe or control/);
  assert.throws(() => sync.validateAlbumName('a\u0000b'), /pipe or control/);
  assert.throws(() => sync.validateAlbumName(''), /empty/);
});

test('home directories expand', () => {
  assert.equal(sync.expandHome('~'), os.homedir());
  assert.equal(sync.expandHome('~/Pictures'), path.join(os.homedir(), 'Pictures'));
  assert.equal(sync.expandHome('/tmp/x'), '/tmp/x');
});

/* ---------------------------------------------------------------------- cli */

test('arguments parse in both spellings', () => {
  assert.deepEqual(sync.parseArgs(['--album', 'A', '--source', 'B']), {
    album: 'A',
    source: 'B',
    recursive: false,
    dryRun: false,
    force: false,
    touch: false,
    help: false,
  });
  assert.equal(sync.parseArgs(['--album=A', '--source=B', '--dry-run']).dryRun, true);
  assert.equal(sync.parseArgs(['--album=A', '--source=B', '--force']).force, true);
  assert.equal(sync.parseArgs(['--album=A', '--source=B', '--recursive']).recursive, true);
  assert.equal(sync.parseArgs(['--album=A', '--source=B', '--touch']).touch, true);
  assert.throws(() => sync.parseArgs(['--nope']), /unknown argument/);
  assert.throws(() => sync.parseArgs(['--album']), /needs a value/);
});

test('help works as a word and as flags', () => {
  for (const arg of ['help', '-h', '--help']) assert.equal(sync.parseArgs([arg]).help, true, arg);
});

test('the Photos script embeds the album safely', () => {
  assert.match(sync.photosScript('a"b'), /"a\\"b"/);
  assert.match(sync.photosScript('Rock & Roll'), /Rock & Roll/);
  assert.ok(sync.photosScript('a\\b').includes('a\\\\b'));
});

test('Photos records parse into filename and favourite', () => {
  const raw =
    ['true', 'IMG_1.JPG'].join('\u001F') + '\u001E' + ['false', 'IMG_2.RAF'].join('\u001F');
  assert.deepEqual(sync.parsePhotoRecords(raw), [
    { filename: 'IMG_1.JPG', favorite: true },
    { filename: 'IMG_2.RAF', favorite: false },
  ]);
  assert.deepEqual(sync.parsePhotoRecords(''), []);
});

/* ---------------------------------------------------------------------- xml */

test('xml escaping round-trips', () => {
  assert.equal(sync.escapeXml('a & b <c>'), 'a &amp; b &lt;c&gt;');
  assert.equal(sync.decodeXml('a &amp; b &lt;c&gt;'), 'a & b <c>');
  assert.equal(sync.decodeXml('&#65;&#x42;&apos;&quot;'), 'AB\'"');
});

test('an album tag and red label are added without disturbing anything else', () => {
  const r = sync.updateXmp(sample, { album: 'Italy 2026', favourite: true });
  assert.equal(r.changed, true);
  assert.equal(r.tagAdded, true);
  assert.equal(r.redAdded, true);
  assert.deepEqual(values(r.text, 'dc:subject'), ['existing tag', 'Italy 2026']);
  assert.deepEqual(values(r.text, 'lr:hierarchicalSubject'), ['existing tag', 'Apple Photos|Italy 2026']);
  assert.deepEqual(values(r.text, 'darktable:colorlabels'), ['1', '0']);
  assert.match(r.text, /xmp:Rating="3"/);
  assert.match(r.text, /rawprepare/);
  assert.match(r.text, /darktable:history/);
});

test('a second run changes nothing', () => {
  const once = sync.updateXmp(sample, { album: 'Italy 2026', favourite: true });
  const twice = sync.updateXmp(once.text, { album: 'Italy 2026', favourite: true });
  assert.equal(twice.changed, false);
  assert.equal(twice.text, once.text);
});

test('an unfavourited album item loses red but keeps other labels', () => {
  const fav = sync.updateXmp(sample, { album: 'Italy 2026', favourite: true });
  const r = sync.updateXmp(fav.text, { album: 'Italy 2026', favourite: false });
  assert.equal(r.changed, true);
  assert.equal(r.redRemoved, true);
  assert.deepEqual(values(r.text, 'darktable:colorlabels'), ['1']);
});

test('an item without red is unchanged by an unfavourite', () => {
  const r = sync.updateXmp(sample, { album: 'Italy 2026', favourite: false });
  assert.equal(r.redRemoved, false);
  assert.deepEqual(values(r.text, 'darktable:colorlabels'), ['1']);
});

test('an emptied colour label element is removed', () => {
  const onlyRed = sample.replace('<rdf:li>1</rdf:li>', '<rdf:li>0</rdf:li>');
  const r = sync.updateXmp(onlyRed, { album: 'Italy 2026', favourite: false });
  assert.equal(r.text.includes('<darktable:colorlabels>'), false);
  assert.equal(r.text.includes('darktable:colorlabels'), false);
});

test('missing tag and label elements are created', () => {
  const bare = `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmp:Rating="2">
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>`;
  const r = sync.updateXmp(bare, { album: 'A', favourite: true });
  assert.deepEqual(values(r.text, 'dc:subject'), ['A']);
  assert.deepEqual(values(r.text, 'lr:hierarchicalSubject'), ['Apple Photos|A']);
  assert.deepEqual(values(r.text, 'darktable:colorlabels'), ['0']);
  assert.match(r.text, /xmlns:dc="http:\/\/purl.org\/dc\/elements\/1.1\/"/);
  assert.match(r.text, /xmlns:lr="http:\/\/ns.adobe.com\/lightroom\/1.0\/"/);
  assert.match(r.text, /xmlns:darktable="http:\/\/darktable.sf.net\/"/);
  assert.match(r.text, /xmp:Rating="2"/);
});

test('album names are escaped in the sidecar', () => {
  const r = sync.updateXmp(sample, { album: 'Rock & Roll <Live>', favourite: false });
  assert.match(r.text, /Rock &amp; Roll &lt;Live&gt;/);
  assert.deepEqual(values(r.text, 'dc:subject'), ['existing tag', 'Rock & Roll <Live>']);
  assert.deepEqual(values(r.text, 'lr:hierarchicalSubject'), ['existing tag', 'Apple Photos|Rock & Roll <Live>']);
});

test('a sidecar with only dc:subject keeps its tags when the hierarchy is added', () => {
  const noLr = sample.replace(/   <lr:hierarchicalSubject>[\s\S]*?<\/lr:hierarchicalSubject>\n/, '');
  assert.equal(noLr.includes('lr:hierarchicalSubject'), false);
  const r = sync.updateXmp(noLr, { album: 'Italy 2026', favourite: false });
  assert.deepEqual(values(r.text, 'lr:hierarchicalSubject'), ['existing tag', 'Apple Photos|Italy 2026']);
});

test('an empty hierarchy is seeded from dc:subject', () => {
  const emptyLr = sample.replace(
    /<lr:hierarchicalSubject>[\s\S]*?<\/lr:hierarchicalSubject>/,
    '<lr:hierarchicalSubject>\n    <rdf:Bag>\n    </rdf:Bag>\n   </lr:hierarchicalSubject>'
  );
  const r = sync.updateXmp(emptyLr, { album: 'Italy 2026', favourite: false });
  assert.deepEqual(values(r.text, 'lr:hierarchicalSubject'), ['existing tag', 'Apple Photos|Italy 2026']);
});

test('a minimal sidecar carries the requested state', () => {
  const x = sync.minimalXmp('Italy 2026', true);
  assert.match(x, /rdf:Description/);
  assert.deepEqual(values(x, 'dc:subject'), ['Italy 2026']);
  assert.deepEqual(values(x, 'lr:hierarchicalSubject'), ['Apple Photos|Italy 2026']);
  assert.deepEqual(values(x, 'darktable:colorlabels'), ['0']);
  assert.equal(sync.updateXmp(x, { album: 'Italy 2026', favourite: true }).changed, false);
});

test('a standard xmp:Label is refused', () => {
  const labelled = sample.replace('xmp:Rating="3"', 'xmp:Rating="3" xmp:Label="Red"');
  assert.throws(() => sync.updateXmp(labelled, { album: 'A', favourite: true }), /xmp:Label/);
});

test('more than one rdf:Description is refused', () => {
  const two = sample.replace('</rdf:RDF>', '  <rdf:Description rdf:about=""/>\n </rdf:RDF>');
  assert.throws(() => sync.updateXmp(two, { album: 'A', favourite: true }), /more than one/);
});

test('a file without rdf:Description is refused', () => {
  assert.throws(() => sync.updateXmp('<x:xmpmeta/>', { album: 'A', favourite: true }), /no rdf:Description/);
});

/* ------------------------------------------------------------------- source */

test('the source index reads only the top level by default', () => {
  const root = tempDir();
  fs.mkdirSync(path.join(root, 'a'));
  fs.writeFileSync(path.join(root, 'IMG_1.JPG'), '');
  fs.writeFileSync(path.join(root, 'IMG_1.RAF'), '');
  fs.writeFileSync(path.join(root, 'IMG_1.JPG.xmp'), '');
  fs.writeFileSync(path.join(root, 'a', 'IMG_2.JPG'), '');
  fs.mkdirSync(path.join(root, '.hidden'));
  fs.writeFileSync(path.join(root, '.hidden', 'IMG_3.JPG'), '');
  fs.writeFileSync(path.join(root, 'notes.txt'), '');

  const files = sync.indexSource(root);
  assert.deepEqual(files.map((f: any) => f.name).sort(), ['IMG_1.JPG', 'IMG_1.RAF']);
  fs.rmSync(root, { recursive: true, force: true });
});

test('the source index recurses when asked', () => {
  const root = tempDir();
  fs.mkdirSync(path.join(root, 'a'));
  fs.writeFileSync(path.join(root, 'IMG_1.JPG'), '');
  fs.writeFileSync(path.join(root, 'a', 'IMG_2.JPG'), '');
  fs.mkdirSync(path.join(root, '.hidden'));
  fs.writeFileSync(path.join(root, '.hidden', 'IMG_3.JPG'), '');

  const files = sync.indexSource(root, true);
  assert.deepEqual(files.map((f: any) => f.name).sort(), ['IMG_1.JPG', 'IMG_2.JPG']);
  fs.rmSync(root, { recursive: true, force: true });
});

/* ----------------------------------------------------------------- matching */

const files = [
  { path: '/x/IMG_1.JPG', name: 'IMG_1.JPG', dir: '/x', stem: 'IMG_1', ext: '.jpg', kind: 'jpeg' },
  { path: '/x/IMG_1.RAF', name: 'IMG_1.RAF', dir: '/x', stem: 'IMG_1', ext: '.raf', kind: 'raw' },
];

test('a JPEG and RAW with the same stem form one update group', () => {
  const m = sync.matchAssets([{ filename: 'IMG_1.JPG', favorite: true }], files);
  assert.equal(m.matches.length, 1);
  assert.equal(m.matches[0].files.length, 2);
  assert.equal(m.matches[0].favourite, true);
});

test('filenames match without regard to case', () => {
  const m = sync.matchAssets([{ filename: 'img_1.jpg', favorite: false }], files);
  assert.equal(m.matches.length, 1);
  assert.equal(m.matches[0].files.length, 2);
});

test('a different extension falls back to the same stem', () => {
  const variants = [
    { path: '/x/IMG_1.JPEG', name: 'IMG_1.JPEG', dir: '/x', stem: 'IMG_1', ext: '.jpeg', kind: 'jpeg' },
    { path: '/x/IMG_1.RAF', name: 'IMG_1.RAF', dir: '/x', stem: 'IMG_1', ext: '.raf', kind: 'raw' },
  ];
  const m = sync.matchAssets([{ filename: 'IMG_1.JPG', favorite: true }], variants);
  assert.equal(m.matches.length, 1);
  assert.equal(m.matches[0].files.length, 2);
});

test('a lone RAW matches a JPEG asset by stem', () => {
  const raw = [
    { path: '/x/IMG_1.RAF', name: 'IMG_1.RAF', dir: '/x', stem: 'IMG_1', ext: '.raf', kind: 'raw' },
  ];
  const m = sync.matchAssets([{ filename: 'IMG_1.JPG', favorite: false }], raw);
  assert.equal(m.matches.length, 1);
  assert.equal(m.matches[0].files.length, 1);
});

test('a stem spread over folders is ambiguous', () => {
  const spread = [
    { path: '/a/IMG_1.JPEG', name: 'IMG_1.JPEG', dir: '/a', stem: 'IMG_1', ext: '.jpeg', kind: 'jpeg' },
    { path: '/b/IMG_1.RAF', name: 'IMG_1.RAF', dir: '/b', stem: 'IMG_1', ext: '.raf', kind: 'raw' },
  ];
  const m = sync.matchAssets([{ filename: 'IMG_1.JPG', favorite: true }], spread);
  assert.equal(m.matches.length, 0);
  assert.equal(m.ambiguous.length, 1);
});

test('an exact filename wins over a stem variant in another folder', () => {
  const exact = [
    { path: '/a/IMG_1.JPG', name: 'IMG_1.JPG', dir: '/a', stem: 'IMG_1', ext: '.jpg', kind: 'jpeg' },
    { path: '/b/IMG_1.RAF', name: 'IMG_1.RAF', dir: '/b', stem: 'IMG_1', ext: '.raf', kind: 'raw' },
  ];
  const m = sync.matchAssets([{ filename: 'IMG_1.JPG', favorite: true }], exact);
  assert.equal(m.matches.length, 1);
  assert.equal(m.matches[0].files[0].path, '/a/IMG_1.JPG');
});

test('two assets that name the same pair collapse into one group', () => {
  const m = sync.matchAssets(
    [
      { filename: 'IMG_1.JPG', favorite: true },
      { filename: 'IMG_1.RAF', favorite: true },
    ],
    files
  );
  assert.equal(m.matches.length, 1);
  assert.equal(m.matches[0].assets.length, 2);
});

test('assets that disagree on favourite status are reported', () => {
  const m = sync.matchAssets(
    [
      { filename: 'IMG_1.JPG', favorite: true },
      { filename: 'IMG_1.RAF', favorite: false },
    ],
    files
  );
  assert.equal(m.matches.length, 0);
  assert.equal(m.conflicts.length, 1);
  assert.deepEqual(m.conflicts[0].favourites.sort(), [false, true]);
});

test('duplicate basenames in different folders are ambiguous', () => {
  const dup = [
    { path: '/a/IMG_1.JPG', name: 'IMG_1.JPG', dir: '/a', stem: 'IMG_1', ext: '.jpg', kind: 'jpeg' },
    { path: '/b/IMG_1.JPG', name: 'IMG_1.JPG', dir: '/b', stem: 'IMG_1', ext: '.jpg', kind: 'jpeg' },
  ];
  const m = sync.matchAssets([{ filename: 'IMG_1.JPG', favorite: true }], dup);
  assert.equal(m.matches.length, 0);
  assert.equal(m.ambiguous.length, 1);
});

test('a three-file stem is ambiguous', () => {
  const three = [
    ...files,
    { path: '/x/IMG_1.TIF', name: 'IMG_1.TIF', dir: '/x', stem: 'IMG_1', ext: '.tif', kind: 'other' },
  ];
  const m = sync.matchAssets([{ filename: 'IMG_1.JPG', favorite: true }], three);
  assert.equal(m.matches.length, 0);
  assert.equal(m.ambiguous.length, 1);
});

test('assets with no source file are missing', () => {
  const m = sync.matchAssets([{ filename: 'NOPE.JPG', favorite: true }], files);
  assert.equal(m.missing.length, 1);
});

test('non-still media is ignored', () => {
  const m = sync.matchAssets([{ filename: 'IMG_1.MOV', favorite: true }], files);
  assert.equal(m.ignored.length, 1);
  assert.equal(m.missing.length, 0);
});

/* -------------------------------------------------------------------- write */

test('a changed sidecar is backed up and replaced', () => {
  const root = tempDir();
  const sidecar = path.join(root, 'IMG_1.JPG.xmp');
  fs.writeFileSync(sidecar, sample);

  const plan = sync.planSidecar(sidecar, 'Italy 2026', true);
  assert.equal(plan.changed, true);
  assert.equal(plan.created, false);

  const w = sync.applyPlan([plan]);
  assert.equal(w.written, 1);
  assert.equal(w.updated, 1);
  assert.equal(w.backups, 1);
  assert.ok(fs.existsSync(`${sidecar}.bak`));
  assert.equal(fs.readFileSync(`${sidecar}.bak`, 'utf8'), sample);
  assert.match(fs.readFileSync(sidecar, 'utf8'), /Apple Photos\|Italy 2026/);

  const again = sync.planSidecar(sidecar, 'Italy 2026', true);
  assert.equal(again.changed, false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('an existing backup is not overwritten', () => {
  const root = tempDir();
  const sidecar = path.join(root, 'IMG_1.JPG.xmp');
  fs.writeFileSync(sidecar, sample);
  fs.writeFileSync(`${sidecar}.bak`, 'original backup');

  const w = sync.applyPlan([sync.planSidecar(sidecar, 'Italy 2026', true)]);
  assert.equal(w.backups, 0);
  assert.equal(fs.readFileSync(`${sidecar}.bak`, 'utf8'), 'original backup');
  fs.rmSync(root, { recursive: true, force: true });
});

test('a missing sidecar is created without a backup', () => {
  const root = tempDir();
  const sidecar = path.join(root, 'IMG_2.JPG.xmp');
  const plan = sync.planSidecar(sidecar, 'Italy 2026', false);
  assert.equal(plan.created, true);
  assert.equal(plan.redAdded, false);

  const w = sync.applyPlan([plan]);
  assert.equal(w.created, 1);
  assert.equal(w.backups, 0);
  assert.ok(fs.existsSync(sidecar));
  assert.equal(fs.existsSync(`${sidecar}.bak`), false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('--touch refreshes an unchanged sidecar', () => {
  const root = tempDir();
  const sidecar = path.join(root, 'IMG_1.JPG.xmp');
  const updated = sync.updateXmp(sample, { album: 'Italy 2026', favourite: true });
  fs.writeFileSync(sidecar, updated.text);
  const old = new Date('2000-01-01T00:00:00Z');
  fs.utimesSync(sidecar, old, old);

  const plan = sync.planSidecar(sidecar, 'Italy 2026', true);
  assert.equal(plan.changed, false);

  const w = sync.applyPlan([plan], true);
  assert.equal(w.touched, 1);
  assert.ok(fs.statSync(sidecar).mtimeMs > old.getTime());

  const w2 = sync.applyPlan([plan], false);
  assert.equal(w2.touched, 0);
  fs.rmSync(root, { recursive: true, force: true });
});

test('change labels name what changed', () => {
  assert.equal(sync.changeLabel({ created: false, tagAdded: true, redAdded: true, redRemoved: false }), '+tag +red');
  assert.equal(sync.changeLabel({ created: false, tagAdded: true, redAdded: false, redRemoved: true }), '+tag -red');
  assert.equal(sync.changeLabel({ created: true, tagAdded: true, redAdded: true, redRemoved: false }), 'create +tag +red');
  assert.equal(sync.changeLabel({ created: false, tagAdded: false, redAdded: false, redRemoved: false }), 'update');
});
