'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const ls = require('../dt-spektrafilm-sync.ts');

const FIX = path.join(__dirname, 'fixtures');
const cat = JSON.parse(fs.readFileSync(path.join(FIX, 'catalog.json'), 'utf8'));
const rawPack = fs.readFileSync(path.join(FIX, 'pack', 'pack.json'), 'utf8');
const RC = 'plugins/darkroom/spektrafilm/default_pack';

test('fnv-1a matches the reference value', () => {
  assert.equal(ls.hex8(ls.fnv('a', 2166136261)), 'e40c292c');
});

test('the fixture pack.json is the one the catalogue publishes', () => {
  const digest = crypto.createHash('sha256').update(rawPack).digest('hex');
  assert.equal(digest, cat.shared_files['pack.json'].sha256);
});

test('the full selection hashes to the pack the site offers', () => {
  const sel = ls.selectStocks(cat, null);
  assert.equal(ls.computeHash(cat, ls.declaredTables(cat), sel.stocks), 'c6cb1a58');
});

test('the hash does not depend on the order stocks are named in', () => {
  const decls = ls.declaredTables(cat);
  const a = ls.selectStocks(cat, ['kodak_gold_200', 'kodak_portra_400']);
  const b = ls.selectStocks(cat, ['kodak_portra_400', 'kodak_gold_200']);
  assert.equal(ls.computeHash(cat, decls, a.stocks), ls.computeHash(cat, decls, b.stocks));
  assert.notEqual(ls.computeHash(cat, decls, a.stocks), 'c6cb1a58');
});

test('a paper that a selected film prints on is added', () => {
  const film = cat.stocks.find((s: { stock: string }) => s.stock === 'kodak_portra_400');
  const sel = ls.selectStocks(cat, ['kodak_portra_400']);
  assert.equal(sel.films, 1);
  assert.ok(sel.stocks.some((s: { stock: string }) => s.stock === film.paper), `expected paper ${film.paper}`);
  assert.deepEqual(sel.added, [film.paper]);
});

test('unknown stocks are refused', () => {
  assert.throws(() => ls.selectStocks(cat, ['not_a_stock']), /unknown stock/);
});

test('a printing-only selection is refused', () => {
  const paper = cat.stocks.find((s: { stage: string }) => s.stage === 'printing');
  assert.throws(() => ls.selectStocks(cat, [paper.stock]), /no film stocks/);
});

test('patching changes only the tables and the hash', () => {
  const patched = ls.patchPackJson(rawPack, ls.declaredTables(cat), '0123abcd');
  const obj = JSON.parse(patched);
  assert.equal(obj.pack_hash, '0123abcd');
  assert.deepEqual(
    obj.spectral_upsampling.map((t: { identifier: string }) => t.identifier),
    ['hanatos2025', 'arctic2026beta04']
  );

  // restoring the original hash and tables must reproduce the published bytes
  const original = JSON.parse(rawPack);
  assert.equal(ls.patchPackJson(patched, original.spectral_upsampling, original.pack_hash), rawPack);
});

test('a subset declares only its own tables', () => {
  const arctic = ls.declaredTables(cat).find((t: { identifier: string }) => t.identifier === 'arctic2026beta04');
  const obj = JSON.parse(ls.patchPackJson(rawPack, [{ ...arctic, default: true }], 'deadbeef'));
  assert.equal(obj.spectral_upsampling.length, 1);
  assert.equal(obj.spectral_upsampling[0].identifier, 'arctic2026beta04');
  assert.equal(obj.spectral_upsampling[0].default, true);
});

test('a pack.json without an identity is refused', () => {
  const broken = rawPack.replace(/"pack_hash"\s*:\s*"[0-9a-f]{8}"/, '"pack_hash": 1');
  assert.throws(() => ls.patchPackJson(broken, ls.declaredTables(cat), '0123abcd'), /no pack_hash/);
});

test('the rc line is replaced in place', () => {
  const before = `a=1\n${RC}=deadbeef\nb=2\n`;
  assert.equal(ls.editRc(before, '0123abcd'), `a=1\n${RC}=0123abcd\nb=2\n`);
});

test('the rc line is added without disturbing the trailing newline', () => {
  assert.equal(ls.editRc('a=1\n', '0123abcd'), `a=1\n${RC}=0123abcd\n`);
  assert.equal(ls.editRc('', '0123abcd'), `${RC}=0123abcd\n`);
  assert.equal(ls.editRc('a=1', '0123abcd'), `a=1\n${RC}=0123abcd`);
});

test('duplicate rc lines collapse to one', () => {
  const before = `${RC}=1\n${RC}=2\n`;
  assert.equal(ls.editRc(before, '0123abcd'), `${RC}=0123abcd\n`);
});

test('arguments parse in both spellings', () => {
  assert.deepEqual(ls.parseArgs(['--stocks', 'a,b', '--dry-run']).stocks, ['a', 'b']);
  assert.equal(ls.parseArgs(['--base=https://example.test/x/']).base, 'https://example.test/x/');
  assert.throws(() => ls.parseArgs(['--nope']), /unknown argument/);
  assert.throws(() => ls.parseArgs(['--rc']), /needs a value/);
});

test('help works as a word and as flags', () => {
  for (const arg of ['help', '-h', '--help']) assert.equal(ls.parseArgs([arg]).help, true, arg);
});

test('a format 2 catalogue is refused', () => {
  assert.throws(() => ls.validateCatalogue({ ...cat, pack_format: 2 }, 'test'), /pack format 3/);
});

test('a profile path escaping the pack is refused', () => {
  const evil = { ...cat, stocks: [{ ...cat.stocks[0], file: 'profiles/../../evil.json' }] };
  assert.throws(() => ls.validateCatalogue(evil, 'test'), /metadata for stock/);
});

const sha = (s: string): string => crypto.createHash('sha256').update(s).digest('hex');

test('stock changes are classified against the previous pack', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-spektrafilm-sync-'));
  fs.mkdirSync(path.join(dir, 'profiles'));
  fs.writeFileSync(path.join(dir, 'profiles', 'a.json'), 'same');
  fs.writeFileSync(path.join(dir, 'profiles', 'b.json'), 'old');
  fs.writeFileSync(path.join(dir, 'profiles', 'gone.json'), 'bye');

  const prev = ls.profileShas(dir);
  const diff = ls.diffStocks(prev, [
    { name: 'A', file: 'profiles/a.json', sha256: sha('same') },
    { name: 'B', file: 'profiles/b.json', sha256: sha('new') },
    { name: 'C', file: 'profiles/c.json', sha256: sha('ccc') },
  ]);
  assert.deepEqual(diff.added.map((s: { name: string }) => s.name), ['C']);
  assert.deepEqual(diff.changed.map((s: { name: string }) => s.name), ['B']);
  assert.deepEqual(diff.dropped, ['gone.json']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the previous pack is the one darktablerc names, else the newest', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-spektrafilm-sync-'));
  const made = (name: string, mtime: Date): string => {
    const dir = path.join(root, name);
    fs.mkdirSync(path.join(dir, 'profiles'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'pack.json'), '{}');
    fs.utimesSync(dir, mtime, mtime);
    return dir;
  };
  const old = made('aaaaaaaa', new Date(1000));
  const newer = made('bbbbbbbb', new Date(9000));
  assert.equal(ls.previousPackDir(root, 'cccccccc', `${RC}=aaaaaaaa\n`), old);
  assert.equal(ls.previousPackDir(root, 'cccccccc', ''), newer);
  assert.equal(ls.previousPackDir(root, 'aaaaaaaa', `${RC}=aaaaaaaa\n`), newer);
  fs.rmSync(root, { recursive: true, force: true });
});
