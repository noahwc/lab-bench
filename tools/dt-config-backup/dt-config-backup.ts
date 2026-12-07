#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const TOOL = 'lab-bench/dt-config-backup';
const SCHEMA = 1;
const DEFAULT_CONFIG = path.join(os.homedir(), '.config/darktable');
const DEFAULT_APP = '/Applications/darktable.app';

const USAGE = `Use dt-config-backup to copy a darktable configuration directory.

usage: dt-config-backup [options]

  --to DIR            The --to option sets the backup folder. The default is
                      <config-dir>/backups.
  --config-dir DIR    The --config-dir option sets the darktable configuration
                      directory. The default is ~/.config/darktable.
  --app PATH          The --app option sets the darktable app bundle used to
                      read the installed version. The default on macOS is
                      /Applications/darktable.app.
  --exe PATH          The --exe option sets a darktable binary when there is
                      no app bundle.
  --stamp-version V   The --stamp-version option overrides the detected version.
  --stamp-commit C    The --stamp-commit option overrides the detected commit.
  --keep N            The --keep option keeps only the newest N backups in the
                      destination after the new backup is written.
  --force             The --force option copies while darktable runs.
  --dry-run           The --dry-run option shows the plan. It changes no files.
  help                The word help shows this text. The -h and --help flags do
                      the same.
`;

/* ------------------------------------------------------------------- types */

interface Options {
  to: string | null;
  configDir: string | null;
  app: string | null;
  exe: string | null;
  stampVersion: string | null;
  stampCommit: string | null;
  keep: number | null;
  force: boolean;
  dryRun: boolean;
  help: boolean;
}

interface Entry {
  name: string;
  path: string;
  bytes: number;
}

interface BackupEntry {
  name: string;
  path: string;
  createdAt: string;
  version: string | null;
  commit: string | null;
}

interface BackupOptions {
  configDir: string;
  to: string;
  version: string | null;
  commit: string | null;
  keep?: number;
  dryRun?: boolean;
  now?: Date;
  appPath?: string | null;
}

interface BackupResult {
  path: string;
  files: string[];
  bytes: number;
  kept: number;
  removed: string[];
  skipped: string[];
  failed: string[];
}

interface Manifest {
  schema: number;
  tool: string;
  version: string | null;
  commit: string | null;
  createdAt: string;
  sourceConfigDir: string;
  appPath: string | null;
  files: { name: string; bytes: number }[];
  totalBytes: number;
}

/* -------------------------------------------------------------------- paths */

function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

const formatBytes = (n: number): string => {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1073741824) return `${(n / 1048576).toFixed(1)} MB`;
  return `${(n / 1073741824).toFixed(1)} GB`;
};

/* ------------------------------------------------------------------ version */

function parseVersionOutput(text: string): { version: string | null; commit: string | null } {
  const m = String(text || '').match(/\bdarktable\s+([0-9][^\s[]*)/i);
  if (!m) return { version: null, commit: null };
  const token = m[1];
  const g = token.match(/[.~]g([0-9a-f]{7,40})$/i);
  return {
    version: g ? token.slice(0, -g[0].length) : token,
    commit: g ? g[1] : null,
  };
}

function sanitize(value: string): string {
  return value.replace(/[^A-Za-z0-9._+-]+/g, '-').replace(/^-+|-+$/g, '');
}

function backupName(version: string | null, commit: string | null, now: Date): string {
  const stamp = now.toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/[-:]/g, '');
  if (!version || !commit) return `darktable-unknown-${stamp}`;
  return `darktable-${sanitize(version)}-g${sanitize(commit).slice(0, 12)}-${stamp}`;
}

/* --------------------------------------------------------------- copy/size */

const isGenerated = (name: string): boolean =>
  name === '.DS_Store' || /-snp-\d{14}$/.test(name) || /-pre-/.test(name);

function copyTree(src: string, dst: string, skip: (p: string) => boolean): number {
  const st = fs.lstatSync(src);
  if (st.isSymbolicLink()) {
    fs.symlinkSync(fs.readlinkSync(src), dst);
    return 0;
  }
  if (st.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    fs.chmodSync(dst, st.mode & 0o777);
    let bytes = 0;
    for (const name of fs.readdirSync(src)) {
      const s = path.join(src, name);
      if (skip(s)) continue;
      bytes += copyTree(s, path.join(dst, name), skip);
    }
    fs.utimesSync(dst, st.atime, st.mtime);
    return bytes;
  }
  if (st.isFile()) {
    fs.copyFileSync(src, dst);
    fs.chmodSync(dst, st.mode & 0o777);
    fs.utimesSync(dst, st.atime, st.mtime);
    return st.size;
  }
  return 0;
}

function sizeOf(src: string, skip: (p: string) => boolean): number {
  const st = fs.lstatSync(src);
  if (st.isSymbolicLink()) return 0;
  if (st.isFile()) return st.size;
  if (!st.isDirectory()) return 0;
  let bytes = 0;
  for (const name of fs.readdirSync(src)) {
    const p = path.join(src, name);
    if (!skip(p)) bytes += sizeOf(p, skip);
  }
  return bytes;
}

/* ---------------------------------------------------------------- manifests */

function writeManifest(dir: string, manifest: Manifest): void {
  fs.writeFileSync(path.join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
}

function writeReadme(dir: string, manifest: Manifest): void {
  const lines = [
    'darktable configuration backup',
    '==============================',
    '',
    `Created: ${manifest.createdAt}`,
    `Version: ${manifest.version || 'unknown'}`,
    `Commit:  ${manifest.commit || 'unknown'}`,
    `Source:  ${manifest.sourceConfigDir}`,
    `App:     ${manifest.appPath || 'unknown'}`,
    '',
    'Restore',
    '-------',
    '1. Quit darktable.',
    `2. Copy the files in this folder into ${manifest.sourceConfigDir}.`,
    '3. Start darktable.',
    '',
    'Files',
    '-----',
    ...manifest.files.map(f => `${f.name}  ${f.bytes} bytes`),
    '',
  ];
  fs.writeFileSync(path.join(dir, 'README.txt'), `${lines.join('\n')}`, 'utf8');
}

/* ----------------------------------------------------------------- retention */

function listBackups(to: string): BackupEntry[] {
  if (!fs.existsSync(to)) return [];
  const out: BackupEntry[] = [];
  for (const name of fs.readdirSync(to)) {
    if (name.startsWith('.')) continue;
    if (!/^darktable-.+-\d{8}T\d{6}Z(?:-\d+)?$/.test(name)) continue;
    const p = path.join(to, name);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(p);
    } catch {
      continue;
    }
    if (!st.isDirectory() || st.isSymbolicLink()) continue;
    let manifest: Manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(path.join(p, 'manifest.json'), 'utf8'));
    } catch {
      continue;
    }
    if (manifest.tool !== TOOL || manifest.schema !== SCHEMA || typeof manifest.createdAt !== 'string') continue;
    out.push({
      name,
      path: p,
      createdAt: manifest.createdAt,
      version: manifest.version || null,
      commit: manifest.commit || null,
    });
  }
  return out;
}

function selectBackupsToPrune(entries: BackupEntry[], keep: number): BackupEntry[] {
  const sorted = [...entries].sort((a, b) => {
    if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? 1 : -1;
    return a.name < b.name ? 1 : -1;
  });
  return sorted.slice(keep);
}

/* ------------------------------------------------------------------- backup */

function backupConfig(options: BackupOptions): BackupResult {
  const configDir = path.resolve(options.configDir);
  const to = path.resolve(options.to);
  const now = options.now || new Date();
  const keep = options.keep;

  if (!fs.existsSync(configDir) || !fs.statSync(configDir).isDirectory()) {
    throw new Error(`configuration directory not found: ${configDir}`);
  }
  if (to === configDir || configDir.startsWith(`${to}${path.sep}`)) {
    throw new Error('the destination must not contain the configuration directory');
  }
  if (keep !== undefined && (!Number.isInteger(keep) || keep < 1)) {
    throw new Error('--keep needs a positive integer');
  }

  const base = backupName(options.version, options.commit, now);
  let final = path.join(to, base);
  for (let i = 2; fs.existsSync(final); i++) final = path.join(to, `${base}-${i}`);

  const defaultBackups = path.resolve(configDir, 'backups');
  const skip = (src: string): boolean => {
    const r = path.resolve(src);
    return r === to || r === defaultBackups || r.startsWith(`${to}${path.sep}`);
  };

  const entries: Entry[] = [];
  for (const name of fs.readdirSync(configDir)) {
    if (isGenerated(name)) continue;
    const p = path.join(configDir, name);
    if (skip(p)) continue;
    entries.push({ name, path: p, bytes: sizeOf(p, skip) });
  }
  const totalBytes = entries.reduce((n, e) => n + e.bytes, 0);

  if (options.dryRun) {
    const existing = listBackups(to);
    const simulated: BackupEntry = {
      name: path.basename(final),
      path: final,
      createdAt: now.toISOString(),
      version: options.version,
      commit: options.commit,
    };
    const all = [...existing, simulated];
    const toRemove = keep ? selectBackupsToPrune(all, keep) : [];
    return {
      path: final,
      files: entries.map(e => e.name),
      bytes: totalBytes,
      kept: keep ? Math.min(all.length, keep) : all.length,
      removed: toRemove.map(e => e.path),
      skipped: [],
      failed: [],
    };
  }

  fs.mkdirSync(to, { recursive: true });
  const tmp = path.join(to, `.${path.basename(final)}.tmp-${process.pid}`);
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });

  try {
    let copied = 0;
    for (const entry of entries) copied += copyTree(entry.path, path.join(tmp, entry.name), skip);
    const actual = sizeOf(tmp, () => false);
    if (actual !== copied) {
      throw new Error(`backup size mismatch: copied ${actual} bytes, expected ${copied}`);
    }
    const manifest: Manifest = {
      schema: SCHEMA,
      tool: TOOL,
      version: options.version,
      commit: options.commit,
      createdAt: now.toISOString(),
      sourceConfigDir: configDir,
      appPath: options.appPath || null,
      files: entries.map(e => ({ name: e.name, bytes: e.bytes })),
      totalBytes,
    };
    writeManifest(tmp, manifest);
    writeReadme(tmp, manifest);
    fs.renameSync(tmp, final);
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw e;
  }

  const removed: string[] = [];
  const failed: string[] = [];
  if (keep) {
    for (const entry of selectBackupsToPrune(listBackups(to), keep)) {
      try {
        fs.rmSync(entry.path, { recursive: true, force: false });
        removed.push(entry.path);
      } catch (e) {
        failed.push(`${entry.path}: ${(e as Error).message}`);
      }
    }
  }

  const valid = new Set(listBackups(to).map(b => path.resolve(b.path)));
  const skipped: string[] = [];
  for (const name of fs.readdirSync(to)) {
    if (name.startsWith('.')) continue;
    if (!/^darktable-.+-\d{8}T\d{6}Z(?:-\d+)?$/.test(name)) continue;
    const p = path.resolve(path.join(to, name));
    if (valid.has(p)) continue;
    let st: fs.Stats;
    try {
      st = fs.lstatSync(p);
    } catch {
      continue;
    }
    if (st.isDirectory() && !st.isSymbolicLink()) skipped.push(name);
  }

  return {
    path: final,
    files: entries.map(e => e.name),
    bytes: totalBytes,
    kept: listBackups(to).length,
    removed,
    skipped,
    failed,
  };
}

/* -------------------------------------------------------------------- detect */

function darktableRunning(): boolean {
  const r = spawnSync('pgrep', ['-x', 'darktable'], { stdio: 'ignore' });
  return r.status === 0;
}

function detectVersion(opts: Options): { version: string | null; commit: string | null } {
  if (opts.stampVersion && opts.stampCommit) {
    return { version: opts.stampVersion, commit: opts.stampCommit };
  }
  let exe = opts.exe;
  if (!exe && opts.app) exe = path.join(opts.app, 'Contents/MacOS/darktable');
  if (!exe && process.platform === 'darwin' && fs.existsSync(DEFAULT_APP)) {
    exe = path.join(DEFAULT_APP, 'Contents/MacOS/darktable');
  }
  if (!exe) exe = 'darktable';
  const r = spawnSync(exe, ['--version'], { encoding: 'utf8', timeout: 30000 });
  const detected = parseVersionOutput(`${r.stdout || ''}${r.stderr || ''}`);
  return {
    version: opts.stampVersion || detected.version,
    commit: opts.stampCommit || detected.commit,
  };
}

/* ----------------------------------------------------------------------- cli */

function parseArgs(argv: string[]): Options {
  const opts: Options = {
    to: null,
    configDir: null,
    app: null,
    exe: null,
    stampVersion: null,
    stampCommit: null,
    keep: null,
    force: false,
    dryRun: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--force') opts.force = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--help' || a === '-h' || a === 'help') opts.help = true;
    else {
      const eq = a.indexOf('=');
      const name = a.startsWith('--') ? a.slice(2, eq >= 0 ? eq : undefined) : a;
      const known = ['to', 'config-dir', 'app', 'exe', 'stamp-version', 'stamp-commit', 'keep'];
      if (!known.includes(name)) throw new Error(`unknown argument: ${a}`);
      const value = eq >= 0 ? a.slice(eq + 1) : argv[++i];
      if (value === undefined) throw new Error(`${a} needs a value`);
      if (name === 'to') opts.to = value;
      else if (name === 'config-dir') opts.configDir = value;
      else if (name === 'app') opts.app = value;
      else if (name === 'exe') opts.exe = value;
      else if (name === 'stamp-version') opts.stampVersion = value;
      else if (name === 'stamp-commit') opts.stampCommit = value;
      else if (name === 'keep') {
        const n = Number(value);
        if (!Number.isInteger(n) || n < 1) throw new Error('--keep needs a positive integer');
        opts.keep = n;
      }
    }
  }
  return opts;
}

function main(): number {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  const configDir = path.resolve(expandHome(opts.configDir || DEFAULT_CONFIG));
  if (!fs.existsSync(configDir) || !fs.statSync(configDir).isDirectory()) {
    throw new Error(`configuration directory not found: ${configDir}`);
  }
  if (darktableRunning() && !opts.force) {
    throw new Error('darktable is running; quit it first, or add --force');
  }

  const detected = detectVersion(opts);
  const version = opts.stampVersion || detected.version;
  const commit = opts.stampCommit || detected.commit;
  if (!version || !commit) {
    process.stderr.write('dt-config-backup: warning: could not read a version and commit; the backup name will say unknown\n');
  }

  const to = path.resolve(expandHome(opts.to || path.join(configDir, 'backups')));
  const appPath = opts.app || (process.platform === 'darwin' ? DEFAULT_APP : null);
  const res = backupConfig({
    configDir,
    to,
    version,
    commit,
    keep: opts.keep ?? undefined,
    dryRun: opts.dryRun,
    now: new Date(),
    appPath: fs.existsSync(appPath || '') ? appPath : null,
  });

  const head = (label: string): string => `${label.padEnd(11)} `;
  const lines = [
    `${head('config')}${configDir}`,
    `${head('to')}${to}`,
    `${head('version')}${version || 'unknown'}${commit ? ` g${commit}` : ''}`,
    `${head(opts.dryRun ? 'would create' : 'backup')}${res.path}`,
    `${head('files')}${res.files.length} entries, ${formatBytes(res.bytes)}`,
  ];
  if (opts.keep) {
    lines.push(`${head('kept')}${res.kept} backups (removed ${res.removed.length})`);
    for (const p of res.removed) lines.push(`           - ${p}`);
  }
  if (res.skipped.length) {
    lines.push(`${head('skipped')}${res.skipped.length} entries without a valid manifest`);
    for (const name of res.skipped) lines.push(`           ? ${name}`);
  }
  if (res.failed.length) {
    lines.push(`${head('failed')}${res.failed.length} removals`);
    for (const msg of res.failed) lines.push(`           ! ${msg}`);
  }
  lines.push(`${head('restore')}quit darktable, then copy the files back into ${configDir}`);
  process.stdout.write(`${lines.join('\n')}\n`);
  return res.failed.length ? 1 : 0;
}

module.exports = {
  TOOL,
  SCHEMA,
  parseVersionOutput,
  backupName,
  expandHome,
  backupConfig,
  listBackups,
  selectBackupsToPrune,
  isGenerated,
  parseArgs,
};

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (e) {
    process.stderr.write(`dt-config-backup: ${(e as Error).message}\n`);
    process.exitCode = 1;
  }
}
