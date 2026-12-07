#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const readline = require('node:readline/promises');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const { backupConfig, parseVersionOutput, expandHome } = require('../dt-config-backup/dt-config-backup.ts');

const REPO = 'darktable-org/darktable';
const API = 'https://api.github.com';
const UA = 'lab-bench';
const DEFAULT_APP = '/Applications/darktable.app';
const DEFAULT_CONFIG = path.join(os.homedir(), '.config/darktable');
const MIN_MACOS = '15.0';
const LISTED = 20;

const USAGE = `Use dt-nightly-update to move a macOS darktable app to the latest nightly.

usage: dt-nightly-update [options]

  --check              The --check option shows the PR diff. It applies nothing.
  --yes                The --yes option accepts the update and clears quarantine
                       without asking.
  --keep-quarantine    The --keep-quarantine option accepts the update but leaves
                       the quarantine flag set.
  --from REF           The --from option overrides the installed base commit or
                       tag.
  --app PATH           The --app option sets the app bundle. The default is
                       /Applications/darktable.app.
  --config-dir DIR     The --config-dir option sets the darktable config folder.
                       The default is ~/.config/darktable.
  --arch arm64|x86_64  The --arch option overrides architecture detection.
  --keep-backups N     The --keep-backups option keeps only the newest N backups
                       from this update. The default keeps every backup.
  --keep-dmg           The --keep-dmg option keeps the downloaded disk image.
  help                 The word help shows this text. The -h and --help flags do
                       the same.
`;

/* ------------------------------------------------------------------- types */

interface Options {
  check: boolean;
  yes: boolean;
  keepQuarantine: boolean;
  from: string | null;
  app: string | null;
  configDir: string | null;
  arch: string | null;
  keepBackups: number | null;
  keepDmg: boolean;
  help: boolean;
}

interface AssetJson {
  name?: string;
  browser_download_url?: string;
  size?: number;
  digest?: string;
}

interface ReleaseJson {
  name?: string;
  published_at?: string;
  assets?: AssetJson[];
}

interface Asset {
  name: string;
  url: string;
  size: number;
  digest: string | null;
  version: string;
  commit: string;
  arch: string;
}

interface CommitJson {
  sha?: string;
  parents?: { sha?: string }[];
  commit?: {
    message?: string;
    committer?: { date?: string };
  };
}

interface CompareJson {
  ahead_by?: number;
  behind_by?: number;
  total_commits?: number;
  base_commit?: CommitJson;
  commits?: CommitJson[];
}

interface PrItem {
  number: number;
  title?: string;
  user?: { login?: string };
  html_url?: string;
}

interface Pr {
  number: number;
  title: string;
  author: string | null;
  url: string;
}

interface Installed {
  version: string;
  commit: string | null;
  app: string;
  text: string;
}

/* --------------------------------------------------------------------- util */

function formatSize(n: number): string {
  if (!n) return 'unknown size';
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}

function normalizeArch(value: string | null | undefined): string | null {
  if (!value) return null;
  const v = String(value).toLowerCase();
  if (v === 'arm64' || v === 'aarch64') return 'arm64';
  if (v === 'x86_64' || v === 'amd64' || v === 'x64') return 'x86_64';
  return null;
}

function versionAtLeast(version: string, min: string): boolean {
  const a = String(version).split('.').map(Number);
  const b = String(min).split('.').map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] || 0;
    const y = b[i] || 0;
    if (x !== y) return x > y;
  }
  return true;
}

function parseDigest(digest: string | null | undefined): string | null {
  const m = String(digest || '').match(/^(?:sha256:)?([0-9a-f]{64})$/i);
  return m ? m[1].toLowerCase() : null;
}

function digestMatches(expected: string | null, actual: string): boolean {
  return expected !== null && expected.toLowerCase() === actual.toLowerCase();
}

function searchDateRange(baseDate: string, headDate: string): { from: string; to: string } {
  const day = 86400000;
  const from = new Date(new Date(baseDate).getTime() - day).toISOString().slice(0, 10);
  const to = new Date(new Date(headDate).getTime() + day).toISOString().slice(0, 10);
  return { from, to };
}

/* ------------------------------------------------------------------ parse */

function parseAssetName(name: string): { version: string; commit: string; arch: string } {
  const m = String(name).match(/^darktable-(.+?)-(arm64|x86_64)\.dmg$/);
  if (!m) throw new Error(`unexpected nightly asset name: ${name}`);
  const g = m[1].match(/[.~]g([0-9a-f]{7,40})$/i);
  if (!g) throw new Error(`nightly asset has no commit: ${name}`);
  return { version: m[1].slice(0, -g[0].length), commit: g[1], arch: m[2] };
}

function pickMacAsset(release: ReleaseJson, arch: string): Asset {
  const suffix = arch === 'arm64' ? '-arm64.dmg' : '-x86_64.dmg';
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const found = assets.find(a => typeof a.name === 'string' && a.name.endsWith(suffix));
  if (!found || !found.name || !found.browser_download_url) {
    throw new Error(`the nightly has no ${arch} disk image`);
  }
  const parsed = parseAssetName(found.name);
  return {
    name: found.name,
    url: found.browser_download_url,
    size: Number(found.size) || 0,
    digest: parseDigest(found.digest),
    version: parsed.version,
    commit: parsed.commit,
    arch: parsed.arch,
  };
}

function reachable(start: string | undefined, bySha: Map<string, CommitJson>): Set<string> {
  const seen = new Set<string>();
  if (!start) return seen;
  const stack = [start];
  while (stack.length) {
    const sha = stack.pop() as string;
    if (!sha || seen.has(sha)) continue;
    const node = bySha.get(sha);
    if (!node) continue;
    seen.add(sha);
    for (const p of node.parents || []) if (p.sha) stack.push(p.sha);
  }
  return seen;
}

function parseMergeCommits(commits: CommitJson[]): {
  numbers: number[];
  titles: Map<number, string>;
  claimed: Set<string>;
  unclaimed: { sha: string; subject: string }[];
} {
  const bySha = new Map<string, CommitJson>();
  for (const c of commits) if (c.sha) bySha.set(c.sha, c);

  const numbers: number[] = [];
  const titles = new Map<number, string>();
  const claimed = new Set<string>();

  for (const c of commits) {
    const message = c.commit && c.commit.message ? c.commit.message : '';
    const m = message.match(/Merge pull request #(\d+)/);
    if (!m) continue;
    const n = Number(m[1]);
    if (!numbers.includes(n)) numbers.push(n);
    if (!titles.has(n)) {
      const lines = message.split('\n').map(s => s.trim()).filter(Boolean);
      titles.set(n, lines[1] || `pull request #${n}`);
    }
    const parents = c.parents || [];
    const first = parents[0] && parents[0].sha;
    const second = parents[1] && parents[1].sha;
    const before = reachable(first, bySha);
    for (const sha of reachable(second, bySha)) {
      if (!before.has(sha)) claimed.add(sha);
    }
  }

  const unclaimed: { sha: string; subject: string }[] = [];
  for (const c of commits) {
    const message = c.commit && c.commit.message ? c.commit.message : '';
    if (/Merge pull request #\d+/.test(message)) continue;
    if (c.sha && claimed.has(c.sha)) continue;
    const subject = message.split('\n')[0].trim();
    if (subject) unclaimed.push({ sha: c.sha || '', subject });
  }

  numbers.sort((a, b) => b - a);
  return { numbers, titles, claimed, unclaimed };
}

function normalizeTitle(value: string): string {
  return String(value)
    .toLowerCase()
    .replace(/\[[^\]]*\]\s*/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function matchSquashes(
  unclaimed: { sha: string; subject: string }[],
  items: PrItem[]
): { numbers: number[]; claimed: Set<string> } {
  const byTitle = new Map<string, number[]>();
  for (const item of items) {
    const key = normalizeTitle(item.title || '');
    if (!key) continue;
    const list = byTitle.get(key) || [];
    list.push(Number(item.number));
    byTitle.set(key, list);
  }

  const numbers: number[] = [];
  const claimed = new Set<string>();
  for (const c of unclaimed) {
    const ref = c.subject.match(/\(#(\d+)\)\s*$/);
    if (ref) {
      const n = Number(ref[1]);
      if (!numbers.includes(n)) numbers.push(n);
      claimed.add(c.sha);
      continue;
    }
    const matches = byTitle.get(normalizeTitle(c.subject)) || [];
    if (matches.length === 1) {
      const n = matches[0];
      if (!numbers.includes(n)) numbers.push(n);
      claimed.add(c.sha);
    }
  }
  return { numbers, claimed };
}

function mergePullRequests(numbers: number[], titles: Map<number, string>, items: PrItem[]): Pr[] {
  const byNumber = new Map<number, PrItem>();
  for (const item of items) byNumber.set(Number(item.number), item);
  return numbers.map(n => {
    const item = byNumber.get(n);
    return {
      number: n,
      title: item && item.title ? item.title : titles.get(n) || `pull request #${n}`,
      author: item && item.user && item.user.login ? item.user.login : null,
      url: item && item.html_url ? item.html_url : `https://github.com/${REPO}/pull/${n}`,
    };
  });
}

/* -------------------------------------------------------------------- http */

function githubHeaders(token: string | null): Record<string, string> {
  const h: Record<string, string> = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': UA,
  };
  if (token) h.authorization = `Bearer ${token}`;
  return h;
}

async function githubJson(url: string, token: string | null, timeout: number): Promise<any> {
  let last: Error = new Error('request failed');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetch(url, { headers: githubHeaders(token), signal: AbortSignal.timeout(timeout) });
      if (r.status === 403 || r.status === 429) {
        const reset = r.headers.get('x-ratelimit-reset');
        const when = reset ? new Date(Number(reset) * 1000).toISOString() : 'later';
        throw new Error(`GitHub rate limit reached; resets at ${when}. Set GITHUB_TOKEN for a higher limit.`);
      }
      if (!r.ok) {
        const body = (await r.text()).slice(0, 200).replace(/\s+/g, ' ');
        throw new Error(`GitHub ${r.status} for ${url}: ${body}`);
      }
      return await r.json();
    } catch (e) {
      last = e as Error;
    }
  }
  throw last;
}

async function fetchRelease(token: string | null, timeout: number): Promise<ReleaseJson> {
  return githubJson(`${API}/repos/${REPO}/releases/tags/nightly`, token, timeout);
}

async function fetchCompare(base: string, head: string, token: string | null, timeout: number): Promise<CompareJson> {
  return githubJson(`${API}/repos/${REPO}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`, token, timeout);
}

async function fetchSearch(from: string, to: string, token: string | null, timeout: number): Promise<PrItem[]> {
  const items: PrItem[] = [];
  for (let page = 1; page <= 5; page++) {
    const q = encodeURIComponent(`repo:${REPO} is:pr is:merged merged:${from}..${to}`);
    const data = await githubJson(`${API}/search/issues?q=${q}&per_page=100&page=${page}`, token, timeout);
    const batch = Array.isArray(data.items) ? data.items : [];
    items.push(...batch);
    if (batch.length < 100) break;
  }
  return items;
}

/* ------------------------------------------------------------------ local */

function darktableRunning(): boolean {
  return spawnSync('pgrep', ['-x', 'darktable'], { stdio: 'ignore' }).status === 0;
}

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function quitDarktable(): void {
  spawnSync('osascript', ['-e', 'tell application "darktable" to quit'], { stdio: 'ignore' });
  for (let i = 0; i < 30; i++) {
    if (!darktableRunning()) return;
    sleep(500);
  }
  throw new Error('darktable did not quit within 15 seconds');
}

function readInstalled(app: string): Installed {
  const exe = path.join(app, 'Contents/MacOS/darktable');
  if (!fs.existsSync(exe)) throw new Error(`no darktable binary at ${exe}`);
  const r = spawnSync(exe, ['--version'], { encoding: 'utf8', timeout: 30000 });
  const text = `${r.stdout || ''}${r.stderr || ''}`;
  const parsed = parseVersionOutput(text);
  if (!parsed.version) throw new Error(`could not read the installed version from ${exe}`);
  return { version: parsed.version, commit: parsed.commit, app, text };
}

function detectArch(): string | null {
  const r = spawnSync('uname', ['-m'], { encoding: 'utf8' });
  return normalizeArch((r.stdout || '').trim());
}

function macosVersion(): string {
  const r = spawnSync('sw_vers', ['-productVersion'], { encoding: 'utf8' });
  return (r.stdout || '').trim();
}

async function downloadAsset(asset: Asset, dir: string, token: string | null, timeout: number): Promise<{ dest: string; sha256: string }> {
  const dest = path.join(dir, asset.name);
  const headers: Record<string, string> = { 'user-agent': UA };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(asset.url, { headers, signal: AbortSignal.timeout(timeout) });
  if (!res.ok || !res.body) throw new Error(`download failed: HTTP ${res.status}`);
  if (!asset.digest) throw new Error('the release asset has no sha256 digest; refusing to install it');
  const hash = crypto.createHash('sha256');
  const hasher = new Transform({
    transform(chunk: Buffer, _enc: string, cb: (e?: Error | null, data?: Buffer) => void) {
      hash.update(chunk);
      cb(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(res.body as any), hasher, fs.createWriteStream(dest));
  const actual = hash.digest('hex');
  if (!digestMatches(asset.digest, actual)) {
    fs.rmSync(dest, { force: true });
    throw new Error(`sha256 mismatch: expected ${asset.digest}, got ${actual}`);
  }
  return { dest, sha256: actual };
}

function attachDmg(dmg: string, mount: string): void {
  fs.mkdirSync(mount, { recursive: true });
  const r = spawnSync('hdiutil', ['attach', '-nobrowse', '-readonly', '-mountpoint', mount, dmg], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`could not mount ${path.basename(dmg)}: ${(r.stderr || r.stdout || '').trim()}`);
}

function detachDmg(mount: string): void {
  spawnSync('hdiutil', ['detach', mount], { stdio: 'ignore' });
}

function findApp(volume: string): string {
  const apps = fs.readdirSync(volume).filter(n => n.endsWith('.app'));
  if (apps.length !== 1) throw new Error(`expected one .app in the disk image, found ${apps.length}`);
  return path.join(volume, apps[0]);
}

function stageApp(src: string, dest: string): void {
  fs.rmSync(dest, { recursive: true, force: true });
  const r = spawnSync('ditto', [src, dest], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`could not copy the app: ${(r.stderr || r.stdout || '').trim()}`);
}

function quarantineValue(p: string): string | null {
  const r = spawnSync('xattr', ['-p', 'com.apple.quarantine', p], { encoding: 'utf8' });
  return r.status === 0 ? (r.stdout || '').trim() : null;
}

function clearQuarantine(p: string): void {
  spawnSync('xattr', ['-dr', 'com.apple.quarantine', p], { encoding: 'utf8' });
  if (quarantineValue(p) !== null) throw new Error(`could not clear com.apple.quarantine on ${p}`);
}

function installApp(staged: string, app: string): string {
  const old = path.join(path.dirname(app), `.${path.basename(app)}.old-${process.pid}`);
  fs.renameSync(app, old);
  try {
    fs.renameSync(staged, app);
  } catch (e) {
    fs.renameSync(old, app);
    throw e;
  }
  return old;
}

function rollbackApp(app: string, old: string): void {
  const failed = path.join(path.dirname(app), `.${path.basename(app)}.failed-${process.pid}`);
  fs.renameSync(app, failed);
  fs.renameSync(old, app);
  fs.rmSync(failed, { recursive: true, force: true });
}

/* ---------------------------------------------------------------------- cli */

function parseArgs(argv: string[]): Options {
  const opts: Options = {
    check: false,
    yes: false,
    keepQuarantine: false,
    from: null,
    app: null,
    configDir: null,
    arch: null,
    keepBackups: null,
    keepDmg: false,
    help: false,
  };
  const known = ['from', 'app', 'config-dir', 'arch', 'keep-backups'];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--check') opts.check = true;
    else if (a === '--yes') opts.yes = true;
    else if (a === '--keep-quarantine') opts.keepQuarantine = true;
    else if (a === '--keep-dmg') opts.keepDmg = true;
    else if (a === '--help' || a === '-h' || a === 'help') opts.help = true;
    else {
      const eq = a.indexOf('=');
      const name = a.startsWith('--') ? a.slice(2, eq >= 0 ? eq : undefined) : a;
      if (!known.includes(name)) throw new Error(`unknown argument: ${a}`);
      const value = eq >= 0 ? a.slice(eq + 1) : argv[++i];
      if (value === undefined) throw new Error(`${a} needs a value`);
      if (name === 'from') opts.from = value;
      else if (name === 'app') opts.app = value;
      else if (name === 'config-dir') opts.configDir = value;
      else if (name === 'arch') {
        const arch = normalizeArch(value);
        if (!arch) throw new Error('--arch needs arm64 or x86_64');
        opts.arch = arch;
      } else if (name === 'keep-backups') {
        const n = Number(value);
        if (!Number.isInteger(n) || n < 1) throw new Error('--keep-backups needs a positive integer');
        opts.keepBackups = n;
      }
    }
  }
  return opts;
}

/* --------------------------------------------------------------------- ask */

let rl: any = null;

async function ask(question: string, defaultYes: boolean): Promise<boolean> {
  if (!rl) rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question(question)).trim().toLowerCase();
  if (!answer) return defaultYes;
  return answer === 'y' || answer === 'yes';
}

/* -------------------------------------------------------------------- main */

async function main(): Promise<number> {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (process.platform !== 'darwin') throw new Error('dt-nightly-update is macOS only');
  if (!opts.check && !opts.yes && !process.stdin.isTTY) {
    throw new Error('stdin is not a terminal; use --check to review or --yes to apply');
  }

  const app = path.resolve(expandHome(opts.app || DEFAULT_APP));
  const configDir = path.resolve(expandHome(opts.configDir || DEFAULT_CONFIG));
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || null;
  const timeout = 60000;

  const installed = readInstalled(app);
  const arch = opts.arch || detectArch();
  if (!arch) throw new Error('could not detect the architecture; use --arch');

  const osVersion = macosVersion();
  if (!versionAtLeast(osVersion, MIN_MACOS)) {
    throw new Error(`the nightly needs macOS ${MIN_MACOS} or later; this Mac has ${osVersion || 'an unknown version'}`);
  }

  const release = await fetchRelease(token, timeout);
  const asset = pickMacAsset(release, arch);
  const base = opts.from || installed.commit;

  if (!base) {
    throw new Error('the installed build has no commit; rerun with --from <commit-or-tag>');
  }
  if (installed.commit && installed.commit === asset.commit) {
    process.stdout.write(`installed  ${installed.version} g${installed.commit}\nlatest     ${asset.version} g${asset.commit}\n\nup to date\n`);
    return 0;
  }

  const compare = await fetchCompare(base, asset.commit, token, timeout);
  if ((compare.ahead_by || 0) === 0) {
    process.stdout.write(`installed  ${installed.version}${installed.commit ? ` g${installed.commit}` : ''}\nlatest     ${asset.version} g${asset.commit}\n\nup to date\n`);
    return 0;
  }
  if ((compare.behind_by || 0) > 0) {
    throw new Error(`${base} is not an ancestor of ${asset.commit}; rerun with --from <commit-or-tag>`);
  }

  const commits = Array.isArray(compare.commits) ? compare.commits : [];
  const parsed = parseMergeCommits(commits);
  let items: PrItem[] = [];
  let searchNote: string | null = null;
  const firstDate = compare.base_commit && compare.base_commit.commit && compare.base_commit.commit.committer && compare.base_commit.commit.committer.date;
  const lastCommit = commits.length ? commits[commits.length - 1] : null;
  const lastDate = lastCommit && lastCommit.commit && lastCommit.commit.committer && lastCommit.commit.committer.date;
  if (firstDate && lastDate) {
    const range = searchDateRange(firstDate, lastDate);
    try {
      items = await fetchSearch(range.from, range.to, token, timeout);
    } catch (e) {
      searchNote = (e as Error).message;
    }
  }
  const squashes = matchSquashes(parsed.unclaimed, items);
  const prNumbers = [...new Set([...parsed.numbers, ...squashes.numbers])].sort((a, b) => b - a);
  const prs = mergePullRequests(prNumbers, parsed.titles, items);
  const direct = parsed.unclaimed.filter(c => !squashes.claimed.has(c.sha)).map(c => c.subject);

  const lines = [
    `installed  ${installed.version}${installed.commit ? ` g${installed.commit}` : ''}  ${app}`,
    `candidate  ${asset.version} g${asset.commit}  ${release.name || 'nightly'}  ${formatSize(asset.size)}`,
    `compare    https://github.com/${REPO}/compare/${base}...${asset.commit}`,
    `range      ${compare.ahead_by || 0} commits, ${prs.length} pull requests, ${direct.length} ${direct.length === 1 ? 'other commit' : 'other commits'}`,
    `asset      ${asset.name}`,
  ];
  if (searchNote) lines.push(`note       PR titles unavailable: ${searchNote}`);
  lines.push('', 'pull requests');
  if (!prs.length) lines.push('  (none found)');
  for (const pr of prs) lines.push(`  #${pr.number}  ${pr.title}${pr.author ? `  (${pr.author})` : ''}`);
  if (direct.length) {
    lines.push('', 'other commits');
    for (const subject of direct.slice(0, LISTED)) lines.push(`  ${subject}`);
    if (direct.length > LISTED) lines.push(`  (+${direct.length - LISTED} more)`);
  }
  lines.push('', `backup     ${path.join(configDir, 'backups')}`);
  process.stdout.write(`${lines.join('\n')}\n`);

  if (opts.check) return 0;
  if (!opts.yes && !(await ask('\nApply this update? [y/N] ', false))) {
    process.stdout.write('update rejected\n');
    return 0;
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-nightly-update-'));
  let mount: string | null = null;
  let staged: string | null = null;
  try {
    process.stdout.write(`\ndownloading ${formatSize(asset.size)}...\n`);
    const dl = await downloadAsset(asset, tmp, token, timeout);
    process.stdout.write(`verified   sha256 ${dl.sha256.slice(0, 12)}...\n`);

    if (darktableRunning()) {
      const quit = opts.yes || (await ask('darktable is running. Quit it? [Y/n] ', true));
      if (!quit) throw new Error('quit darktable and rerun');
      quitDarktable();
      process.stdout.write('quit       darktable stopped\n');
    }

    const backup = backupConfig({
      configDir,
      to: path.join(configDir, 'backups'),
      version: installed.version,
      commit: installed.commit,
      keep: opts.keepBackups ?? undefined,
    });
    process.stdout.write(`backup     ${backup.path}\n`);
    if (opts.keepBackups) {
      process.stdout.write(`kept       ${backup.kept} backups (removed ${backup.removed.length})\n`);
    }
    if (backup.failed.length) {
      process.stderr.write(`warning: ${backup.failed.length} old backups could not be removed\n`);
    }

    mount = path.join(tmp, 'mnt');
    attachDmg(dl.dest, mount);
    const srcApp = findApp(mount);
    staged = path.join(path.dirname(app), `.${path.basename(app)}.new-${process.pid}`);
    stageApp(srcApp, staged);

    let quarantine = quarantineValue(staged) !== null;
    if (quarantine) {
      if (opts.keepQuarantine) {
        process.stdout.write(`quarantine kept; run: xattr -dr com.apple.quarantine "${app}"\n`);
      } else {
        const clear = opts.yes || (await ask('macOS quarantined this nightly. Clear the quarantine so it can start? [Y/n] ', true));
        if (clear) {
          clearQuarantine(staged);
          quarantine = false;
          process.stdout.write('quarantine cleared\n');
        } else {
          process.stdout.write(`quarantine kept; run: xattr -dr com.apple.quarantine "${app}"\n`);
        }
      }
    } else {
      process.stdout.write('quarantine not set\n');
    }

    const old = installApp(staged, app);
    staged = null;
    try {
      const now = readInstalled(app);
      if (now.commit !== asset.commit) {
        throw new Error(`new build reports ${now.commit || 'no commit'}, expected ${asset.commit}`);
      }
      process.stdout.write(`\ninstalled  ${now.version} g${now.commit}\n`);
    } catch (e) {
      rollbackApp(app, old);
      throw e;
    }
    fs.rmSync(old, { recursive: true, force: true });
    process.stdout.write(`backup     ${backup.path}\n`);
    process.stdout.write(`quarantine ${quarantine ? 'kept' : 'clear'}\n`);
    process.stdout.write('start darktable when ready\n');
    return backup.failed.length ? 1 : 0;
  } finally {
    if (staged && fs.existsSync(staged)) fs.rmSync(staged, { recursive: true, force: true });
    if (mount) detachDmg(mount);
    if (opts.keepDmg) process.stdout.write(`dmg        ${path.join(tmp, asset.name)}\n`);
    else fs.rmSync(tmp, { recursive: true, force: true });
    if (rl) rl.close();
  }
}

module.exports = {
  parseAssetName,
  pickMacAsset,
  parseMergeCommits,
  matchSquashes,
  normalizeTitle,
  mergePullRequests,
  searchDateRange,
  normalizeArch,
  versionAtLeast,
  parseDigest,
  digestMatches,
  parseArgs,
};

if (require.main === module) {
  main().then(
    code => {
      process.exitCode = code;
      if (rl) rl.close();
    },
    e => {
      process.stderr.write(`dt-nightly-update: ${(e as Error).message}\n`);
      process.exitCode = 1;
      if (rl) rl.close();
    }
  );
}
