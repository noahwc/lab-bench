'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const backup = require('../dt-config-backup.ts');

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dt-config-backup-'));
}

function makeConfig(root: string): void {
  fs.mkdirSync(path.join(root, 'styles'), { recursive: true });
  fs.mkdirSync(path.join(root, 'lua'), { recursive: true });
  fs.writeFileSync(path.join(root, 'library.db'), Buffer.alloc(1000));
  fs.writeFileSync(path.join(root, 'data.db'), Buffer.alloc(500));
  fs.writeFileSync(path.join(root, 'darktablerc'), 'a=1\n');
  fs.writeFileSync(path.join(root, 'shortcutsrc'), 'b=2\n');
  fs.writeFileSync(path.join(root, 'styles', 's1'), 'style');
  fs.writeFileSync(path.join(root, 'lua', 'x.lua'), 'script');
  fs.writeFileSync(path.join(root, 'library.db-snp-20260101000000'), 'snap');
  fs.writeFileSync(path.join(root, 'data.db-pre-5.7.0'), 'pre');
  fs.writeFileSync(path.join(root, '.DS_Store'), 'junk');
}

const readManifest = (dir: string): any => JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));

/* ------------------------------------------------------------------ version */

test('version output is split into version and commit', () => {
  assert.deepEqual(backup.parseVersionOutput('darktable 5.7.0+2536~gc466293533 [mac arm neon release]'), {
    version: '5.7.0+2536',
    commit: 'c466293533',
  });
  assert.deepEqual(backup.parseVersionOutput('darktable 5.7.0+2556.ge577330ea3'), {
    version: '5.7.0+2556',
    commit: 'e577330ea3',
  });
  assert.deepEqual(backup.parseVersionOutput('darktable 5.6.2'), { version: '5.6.2', commit: null });
  assert.deepEqual(backup.parseVersionOutput('nothing useful'), { version: null, commit: null });
});

test('backup names carry the version, commit, and UTC timestamp', () => {
  const now = new Date('2026-12-07T03:20:00Z');
  assert.equal(
    backup.backupName('5.7.0+2536', 'c466293533', now),
    'darktable-5.7.0+2536-gc466293533-20261207T032000Z'
  );
  assert.equal(backup.backupName(null, null, now), 'darktable-unknown-20261207T032000Z');
});

/* ---------------------------------------------------------------------- cli */

test('arguments parse in both spellings', () => {
  const a = backup.parseArgs([
    '--to',
    '/tmp/b',
    '--config-dir=/tmp/c',
    '--keep',
    '3',
    '--dry-run',
    '--force',
  ]);
  assert.equal(a.to, '/tmp/b');
  assert.equal(a.configDir, '/tmp/c');
  assert.equal(a.keep, 3);
  assert.equal(a.dryRun, true);
  assert.equal(a.force, true);
  assert.throws(() => backup.parseArgs(['--keep', '0']), /positive integer/);
  assert.throws(() => backup.parseArgs(['--keep', 'x']), /positive integer/);
  assert.throws(() => backup.parseArgs(['--nope']), /unknown argument/);
  assert.throws(() => backup.parseArgs(['--to']), /needs a value/);
});

/* ------------------------------------------------------------------- backup */

test('a backup copies live files and skips generated snapshots', () => {
  const root = tempDir();
  const configDir = path.join(root, 'config');
  makeConfig(configDir);
  const to = path.join(configDir, 'backups');

  const res = backup.backupConfig({
    configDir,
    to,
    version: '5.7.0+2536',
    commit: 'c466293533',
    now: new Date('2026-12-07T03:20:00Z'),
    appPath: '/Applications/darktable.app',
  });

  assert.equal(path.basename(res.path), 'darktable-5.7.0+2536-gc466293533-20261207T032000Z');
  assert.deepEqual(res.files.slice().sort(), ['darktablerc', 'data.db', 'library.db', 'lua', 'shortcutsrc', 'styles']);
  assert.equal(res.kept, 1);
  assert.equal(fs.existsSync(path.join(res.path, 'library.db')), true);
  assert.equal(fs.existsSync(path.join(res.path, 'styles', 's1')), true);
  assert.equal(fs.existsSync(path.join(res.path, 'lua', 'x.lua')), true);
  assert.equal(fs.existsSync(path.join(res.path, 'library.db-snp-20260101000000')), false);
  assert.equal(fs.existsSync(path.join(res.path, 'data.db-pre-5.7.0')), false);
  assert.equal(fs.existsSync(path.join(res.path, '.DS_Store')), false);
  assert.equal(fs.existsSync(path.join(res.path, 'backups')), false);

  const manifest = readManifest(res.path);
  assert.equal(manifest.tool, 'lab-bench/dt-config-backup');
  assert.equal(manifest.schema, 1);
  assert.equal(manifest.version, '5.7.0+2536');
  assert.equal(manifest.commit, 'c466293533');
  assert.equal(manifest.sourceConfigDir, configDir);
  assert.equal(manifest.appPath, '/Applications/darktable.app');
  assert.ok(manifest.totalBytes >= 1500);

  const readme = fs.readFileSync(path.join(res.path, 'README.txt'), 'utf8');
  assert.match(readme, /Restore/);
  assert.match(readme, /Quit darktable/);

  fs.rmSync(root, { recursive: true, force: true });
});

test('a backup can go outside the configuration directory', () => {
  const root = tempDir();
  const configDir = path.join(root, 'config');
  makeConfig(configDir);
  const to = path.join(root, 'elsewhere');

  const res = backup.backupConfig({ configDir, to, version: '1', commit: 'abcdef1', now: new Date() });
  assert.equal(path.dirname(res.path), to);
  assert.equal(fs.existsSync(path.join(res.path, 'library.db')), true);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a destination inside the configuration does not recurse', () => {
  const root = tempDir();
  const configDir = path.join(root, 'config');
  makeConfig(configDir);
  const to = path.join(configDir, 'mybackups');

  const first = backup.backupConfig({ configDir, to, version: '1', commit: 'abcdef1', now: new Date() });
  assert.equal(fs.existsSync(path.join(first.path, 'mybackups')), false);

  const second = backup.backupConfig({ configDir, to, version: '1', commit: 'abcdef1', now: new Date(Date.now() + 1000) });
  assert.equal(fs.existsSync(path.join(second.path, 'mybackups')), false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('the same name twice gets a numbered suffix', () => {
  const root = tempDir();
  const configDir = path.join(root, 'config');
  makeConfig(configDir);
  const to = path.join(root, 'backups');
  const now = new Date('2026-12-07T03:20:00Z');

  const a = backup.backupConfig({ configDir, to, version: '1', commit: 'abcdef1', now });
  const b = backup.backupConfig({ configDir, to, version: '1', commit: 'abcdef1', now });
  assert.equal(b.path, `${a.path}-2`);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a destination that contains the configuration is refused', () => {
  const root = tempDir();
  const configDir = path.join(root, 'config');
  makeConfig(configDir);
  assert.throws(
    () => backup.backupConfig({ configDir, to: root, version: '1', commit: 'abcdef1' }),
    /must not contain/
  );
  fs.rmSync(root, { recursive: true, force: true });
});

/* ---------------------------------------------------------------- retention */

function makeBackups(configDir: string, to: string, times: Date[]): string[] {
  return times.map(t => backup.backupConfig({ configDir, to, version: '1', commit: 'abcdef1', now: t }).path);
}

test('--keep leaves the newest N backups', () => {
  const root = tempDir();
  const configDir = path.join(root, 'config');
  makeConfig(configDir);
  const to = path.join(root, 'backups');
  const times = [0, 1, 2, 3, 4].map(i => new Date(Date.UTC(2026, 11, 1, 0, 0, i)));
  const paths = makeBackups(configDir, to, times);
  assert.equal(backup.listBackups(to).length, 5);

  const res = backup.backupConfig({
    configDir,
    to,
    version: '2',
    commit: 'beef1234',
    keep: 3,
    now: new Date('2026-12-02T00:00:00Z'),
  });

  assert.equal(res.removed.length, 3);
  assert.equal(res.kept, 3);
  assert.equal(backup.listBackups(to).length, 3);
  assert.equal(fs.existsSync(res.path), true);
  for (const p of paths.slice(0, 3)) assert.equal(fs.existsSync(p), false, p);
  for (const p of paths.slice(3)) assert.equal(fs.existsSync(p), true, p);

  fs.rmSync(root, { recursive: true, force: true });
});

test('--keep 1 leaves only the new backup', () => {
  const root = tempDir();
  const configDir = path.join(root, 'config');
  makeConfig(configDir);
  const to = path.join(root, 'backups');
  makeBackups(configDir, to, [0, 1, 2].map(i => new Date(Date.UTC(2026, 11, 1, 0, 0, i))));

  const res = backup.backupConfig({ configDir, to, version: '2', commit: 'beef1234', keep: 1, now: new Date('2026-12-02T00:00:00Z') });
  assert.equal(backup.listBackups(to).length, 1);
  assert.equal(fs.existsSync(res.path), true);
  fs.rmSync(root, { recursive: true, force: true });
});

test('foreign and unmarked folders are not pruned', () => {
  const root = tempDir();
  const configDir = path.join(root, 'config');
  makeConfig(configDir);
  const to = path.join(root, 'backups');
  makeBackups(configDir, to, [0, 1].map(i => new Date(Date.UTC(2026, 11, 1, 0, 0, i))));
  fs.mkdirSync(path.join(to, 'not-a-backup'));
  fs.mkdirSync(path.join(to, 'darktable-fake-g000-20260101T000000Z'));

  const res = backup.backupConfig({ configDir, to, version: '3', commit: 'cafe1234', keep: 1, now: new Date('2026-12-02T00:00:00Z') });
  assert.equal(fs.existsSync(path.join(to, 'not-a-backup')), true);
  assert.equal(fs.existsSync(path.join(to, 'darktable-fake-g000-20260101T000000Z')), true);
  assert.deepEqual(res.skipped, ['darktable-fake-g000-20260101T000000Z']);
  fs.rmSync(root, { recursive: true, force: true });
});

test('--keep below one is refused', () => {
  const root = tempDir();
  const configDir = path.join(root, 'config');
  makeConfig(configDir);
  assert.throws(
    () => backup.backupConfig({ configDir, to: path.join(root, 'b'), version: '1', commit: 'abcdef1', keep: 0 }),
    /positive integer/
  );
  fs.rmSync(root, { recursive: true, force: true });
});

test('prune order is newest first', () => {
  const entries = [
    { name: 'a', path: '/a', createdAt: '2026-01-01T00:00:00Z', version: null, commit: null },
    { name: 'b', path: '/b', createdAt: '2026-01-03T00:00:00Z', version: null, commit: null },
    { name: 'c', path: '/c', createdAt: '2026-01-02T00:00:00Z', version: null, commit: null },
  ];
  assert.deepEqual(backup.selectBackupsToPrune(entries, 2).map((e: any) => e.name), ['a']);
});

/* ----------------------------------------------------------------- dry run */

test('a dry run reports removals without writing', () => {
  const root = tempDir();
  const configDir = path.join(root, 'config');
  makeConfig(configDir);
  const to = path.join(root, 'backups');
  const paths = makeBackups(configDir, to, [0, 1, 2, 3, 4].map(i => new Date(Date.UTC(2026, 11, 1, 0, 0, i))));

  const res = backup.backupConfig({
    configDir,
    to,
    version: '9',
    commit: 'deadbeef',
    keep: 3,
    dryRun: true,
    now: new Date('2026-12-02T00:00:00Z'),
  });

  assert.equal(res.removed.length, 3);
  assert.equal(res.kept, 3);
  assert.equal(backup.listBackups(to).length, 5);
  assert.equal(fs.existsSync(res.path), false);
  for (const p of paths) assert.equal(fs.existsSync(p), true, p);
  fs.rmSync(root, { recursive: true, force: true });
});
