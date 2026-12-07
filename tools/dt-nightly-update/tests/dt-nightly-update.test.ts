'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const nightly = require('../dt-nightly-update.ts');

const FIX = path.join(__dirname, 'fixtures');
const release = JSON.parse(fs.readFileSync(path.join(FIX, 'release.json'), 'utf8'));
const compare = JSON.parse(fs.readFileSync(path.join(FIX, 'compare.json'), 'utf8'));
const search = JSON.parse(fs.readFileSync(path.join(FIX, 'search.json'), 'utf8'));

test('asset names split into version and commit', () => {
  assert.deepEqual(nightly.parseAssetName('darktable-5.7.0+2556.ge577330ea3-arm64.dmg'), {
    version: '5.7.0+2556',
    commit: 'e577330ea3',
    arch: 'arm64',
  });
  assert.throws(() => nightly.parseAssetName('darktable-5.7.0-arm64.dmg'), /no commit/);
  assert.throws(() => nightly.parseAssetName('something-else.dmg'), /unexpected/);
});

test('the macOS asset is picked for the machine architecture', () => {
  const arm = nightly.pickMacAsset(release, 'arm64');
  assert.equal(arm.name, 'darktable-5.7.0+2556.ge577330ea3-arm64.dmg');
  assert.equal(arm.version, '5.7.0+2556');
  assert.equal(arm.commit, 'e577330ea3');
  assert.equal(arm.size, 116472525);
  assert.equal(arm.digest, '3d01baebfa495f9ec0f03650fdccc3e2bcb878807e30ce7a1276f605db3b7890');

  const intel = nightly.pickMacAsset(release, 'x86_64');
  assert.equal(intel.arch, 'x86_64');

  assert.throws(() => nightly.pickMacAsset({ assets: [] }, 'arm64'), /no arm64/);
});

test('merge commits provide PR numbers, titles, and claimed branch commits', () => {
  const parsed = nightly.parseMergeCommits(compare.commits);
  assert.deepEqual(parsed.numbers, [23390]);
  assert.equal(parsed.titles.get(23390), 'masks: avoid history_mutex/global_mutex deadlock on mask edits');
  assert.equal(parsed.claimed.has('b1'), true);
  assert.deepEqual(
    parsed.unclaimed.map((c: any) => c.subject),
    [
      'Update Swedish translation',
      'history: direct fix without a pull request',
      'Precision for basic module OpenCL code',
    ]
  );
});

test('squashed commits are matched to merged PRs by title', () => {
  const parsed = nightly.parseMergeCommits(compare.commits);
  const matched = nightly.matchSquashes(parsed.unclaimed, search.items);
  assert.deepEqual(matched.numbers.slice().sort((a: number, b: number) => a - b), [23387, 23389]);
  assert.equal(matched.claimed.has('s1'), true);
  assert.equal(matched.claimed.has('s2'), true);
  assert.equal(matched.claimed.has('d1'), false);
});

test('a (#N) suffix attributes a squash without a title match', () => {
  const matched = nightly.matchSquashes(
    [{ sha: 'x', subject: 'Swedish translation update (#23365)' }],
    [{ number: 23365, title: 'Some other title' }]
  );
  assert.deepEqual(matched.numbers, [23365]);
  assert.equal(matched.claimed.has('x'), true);
});

test('ambiguous titles are not guessed', () => {
  const matched = nightly.matchSquashes(
    [{ sha: 'x', subject: 'Update Swedish translation' }],
    [
      { number: 1, title: 'Update Swedish translation' },
      { number: 2, title: 'Update Swedish translation' },
    ]
  );
  assert.deepEqual(matched.numbers, []);
  assert.equal(matched.claimed.has('x'), false);
});

test('search results enrich PRs and commit messages fill the gaps', () => {
  const parsed = nightly.parseMergeCommits(compare.commits);
  const matched = nightly.matchSquashes(parsed.unclaimed, search.items);
  const numbers = [...new Set([...parsed.numbers, ...matched.numbers])].sort((a, b) => b - a);
  const prs = nightly.mergePullRequests(numbers, parsed.titles, search.items);
  assert.deepEqual(prs.map((p: any) => p.number), [23390, 23389, 23387]);
  assert.equal(prs[0].author, 'masterpiga');
  assert.equal(prs[1].author, 'jenshannoschwalm');
  assert.equal(prs[2].author, 'yeager');

  const fallback = nightly.mergePullRequests([99999], new Map(), search.items);
  assert.equal(fallback[0].title, 'pull request #99999');
  assert.equal(fallback[0].author, null);
});

test('the search window covers the commit dates with a day of slack', () => {
  assert.deepEqual(nightly.searchDateRange('2026-12-01T00:00:00Z', '2026-12-06T21:00:51Z'), {
    from: '2026-11-30',
    to: '2026-12-07',
  });
});

test('architecture names normalize', () => {
  assert.equal(nightly.normalizeArch('arm64'), 'arm64');
  assert.equal(nightly.normalizeArch('aarch64'), 'arm64');
  assert.equal(nightly.normalizeArch('x86_64'), 'x86_64');
  assert.equal(nightly.normalizeArch('x64'), 'x86_64');
  assert.equal(nightly.normalizeArch('ppc'), null);
});

test('macOS versions compare numerically', () => {
  assert.equal(nightly.versionAtLeast('26.0.1', '15.0'), true);
  assert.equal(nightly.versionAtLeast('15.0', '15.0'), true);
  assert.equal(nightly.versionAtLeast('14.6', '15.0'), false);
  assert.equal(nightly.versionAtLeast('', '15.0'), false);
});

test('sha256 digests are normalized and compared', () => {
  const digest = '3d01baebfa495f9ec0f03650fdccc3e2bcb878807e30ce7a1276f605db3b7890';
  assert.equal(nightly.parseDigest(`sha256:${digest.toUpperCase()}`), digest);
  assert.equal(nightly.parseDigest('nonsense'), null);
  assert.equal(nightly.digestMatches(digest, digest.toUpperCase()), true);
  assert.equal(nightly.digestMatches(null, digest), false);
});

test('arguments parse in both spellings', () => {
  const a = nightly.parseArgs([
    '--check',
    '--yes',
    '--keep-quarantine',
    '--from',
    'c466293533',
    '--app',
    '/tmp/darktable.app',
    '--config-dir=/tmp/config',
    '--arch',
    'arm64',
    '--keep-backups',
    '3',
    '--keep-dmg',
  ]);
  assert.equal(a.check, true);
  assert.equal(a.yes, true);
  assert.equal(a.keepQuarantine, true);
  assert.equal(a.from, 'c466293533');
  assert.equal(a.app, '/tmp/darktable.app');
  assert.equal(a.configDir, '/tmp/config');
  assert.equal(a.arch, 'arm64');
  assert.equal(a.keepBackups, 3);
  assert.equal(a.keepDmg, true);

  assert.throws(() => nightly.parseArgs(['--nope']), /unknown argument/);
  assert.throws(() => nightly.parseArgs(['--from']), /needs a value/);
  assert.throws(() => nightly.parseArgs(['--arch', 'ppc']), /arm64 or x86_64/);
  assert.throws(() => nightly.parseArgs(['--keep-backups', '0']), /positive integer/);
});

test('help works as a word and as flags', () => {
  for (const arg of ['help', '-h', '--help']) assert.equal(nightly.parseArgs([arg]).help, true, arg);
});
