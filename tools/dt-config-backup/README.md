# dt-config-backup

Copies a darktable configuration directory to a backup folder. Use it for a
pre-update snapshot, an off-machine copy, or a periodic backup.

## Quickstart

From the repository root, with darktable closed:

```sh
./tools/dt-config-backup/dt-config-backup.ts --dry-run
./tools/dt-config-backup/dt-config-backup.ts
```

The first command lists the files and destination without writing. The second
writes the backup to `<config-dir>/backups`. Add `--to DIR` for another
destination and `--keep N` to retain N backups.

## Requirements

- Node 22 or later. No dependency install.
- A darktable configuration directory. The default is
  `~/.config/darktable` on macOS and Linux.

Quit darktable before taking a backup. The tool refuses while darktable runs
unless `--force` is given: copying live SQLite files can produce an inconsistent
backup.

## Usage

For another destination and retention:

```sh
./tools/dt-config-backup/dt-config-backup.ts --to /Volumes/XYZ/darktable-backups --keep 5
```

The default destination is `<config-dir>/backups`, next to the configuration.
`--to` writes anywhere, such as an external disk or a synced folder.

## Options

| option | effect |
| --- | --- |
| `--to DIR` | Backup destination. The default is `<config-dir>/backups`. |
| `--config-dir DIR` | darktable configuration directory. The default is `~/.config/darktable`. |
| `--app PATH` | App bundle used to read the installed version. The default on macOS is `/Applications/darktable.app`. |
| `--exe PATH` | darktable binary when there is no app bundle. |
| `--stamp-version V` | Override the detected version. |
| `--stamp-commit C` | Override the detected commit. |
| `--keep N` | After the new backup, keep only the newest N backups in the destination. |
| `--force` | Copy even while darktable runs. |
| `--dry-run` | Show the plan and what would be removed. Change no files. |
| `help` | Show this text. The `-h` and `--help` flags do the same. |

## What is copied

Every top-level entry in the configuration directory except:

- the destination itself, so a target inside the configuration directory cannot
  recurse;
- `<config-dir>/backups`;
- darktable's own `*-snp-*` and `*-pre-*` copies, which already live in the
  configuration directory;
- `.DS_Store`.

That includes `library.db`, `data.db`, `darktablerc`, `darktablerc-common`,
`shortcutsrc`, `user.css`, `styles/`, `lua/`, `luarc`, `keyboardrc`, WAL/SHM
files when present, and any other user files.

The copy is not compressed. It is inspectable and can be restored with Finder.
Expect roughly the size of `library.db` plus `data.db` per backup.

## Naming and stamping

```
<config-dir>/backups/darktable-5.7.0+2536-gc466293533-20261207T032000Z/
```

- The version and commit come from the installed darktable binary. Use
  `--stamp-version` and `--stamp-commit` when the binary is not available.
- The timestamp is UTC.
- `manifest.json` records the tool, schema, version, commit, source
  configuration directory, app path, file sizes, and total bytes.
- `README.txt` records the same stamps and the restore steps.

## Retention

`--keep N` runs after the new backup is complete. `N` includes the new backup,
so `--keep 3` leaves the new one plus the two newest older ones.

- Only directories with a valid `manifest.json` from this tool and a supported
  schema are pruned. Foreign folders, symlinks, and backups with a missing or
  corrupt manifest are left alone and reported.
- Every `dt-config-backup` backup in the destination counts, including backups
  made from another configuration directory. Use a dedicated folder if the
  destination is shared.
- Removal is oldest-first by the manifest timestamp. The just-created backup is
  never removed.
- If a removal fails, the new backup stays and the command exits 1.
- `--dry-run --keep N` reports what would be removed and writes nothing.

There is no prune-only mode; retention happens when a backup is created.

## Restore

1. Quit darktable.
2. Copy the files from the backup folder back into the configuration directory.
3. Start darktable.

## Tests

From the repository root:

```sh
node --test tools/dt-config-backup/tests/
```

The tests use temporary configuration directories and cover copying, filters,
stamping, retention, dry runs, and failure cases.

## License

[GPL-3.0](../../LICENSE). Part of [lab-bench](../../README.md).
