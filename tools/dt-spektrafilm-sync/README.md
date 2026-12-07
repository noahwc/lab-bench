# dt-spektrafilm-sync

Automates the film stock catalogue download and install from
[Spektrafilm Pack Creator](https://piratenpanda.github.io/spektrafilm-stock-repo/#install).

## Quickstart

From the repository root:

```sh
./tools/dt-spektrafilm-sync/dt-spektrafilm-sync.ts --dry-run
./tools/dt-spektrafilm-sync/dt-spektrafilm-sync.ts
```

The first command prints the pack hash and paths without changing files. The
second installs the full catalogue; restart darktable afterwards.

## Usage

For a subset:

```sh
./tools/dt-spektrafilm-sync/dt-spektrafilm-sync.ts --stocks kodak_portra_400,cinestill_800t
```

Restart darktable after the run. A second run makes one request and prints
`up to date`.

The script is TypeScript run by Node directly. No dependency install or build
step is required; Node 22 or later is enough.

## Options

| option | effect |
| --- | --- |
| `--stocks a,b,c` | Install only the named stocks and the papers their films print on. |
| `--dry-run` | Show the pack hash and the paths. Change no files. |
| `--force` | Edit `darktablerc` even while darktable runs. |
| `--packs DIR` | Set the pack folder. The default is `~/.local/share/darktable/spektrafilm/packs`. |
| `--rc FILE` | Set the config file. The default is `~/.config/darktable/darktablerc`. |
| `--base URL` | Set the site root. The default is `https://piratenpanda.github.io/spektrafilm-stock-repo`. |
| `help` | Show this text. The `-h` and `--help` flags do the same. |

## What it does

1. Fetch `data/catalog.json` from the site.
2. Calculate the pack identity with the FNV-1a recipe that the page uses. The
   folder name must match the `pack_hash` value that darktable reads from
   `pack.json`.
3. Download `pack/pack.json`, both spectral upsampling tables, and each
   selected profile. Check each file against the catalogue sha256. Patch
   `pack.json` the same way as the page's Download pack button: declared tables
   and own `pack_hash`.
4. Write the files to `packs/.dt-spektrafilm-sync-*` first. Then rename the
   folder to `packs/<hash>/`. A run that stops early does not leave a partial
   pack.
5. Write `plugins/darkroom/spektrafilm/default_pack=<hash>` to `darktablerc`.
   All other lines stay the same. The tool does not write while darktable
   runs. The `--force` option overrides this. When darktable exits, it writes
   `darktablerc` again and would drop the line.
6. Report the stocks that are new, changed, or dropped. The comparison pack is
   the one named in `darktablerc`, or the newest other pack folder.

## Notes

- darktable uses one pack for new edits. A pack from this tool replaces the
  built-in stocks for those edits; it does not add to them. An edit that already
  records a pack keeps that pack.
- The tool does not delete old pack folders. Delete them by hand after you are
  sure that no edit uses them.
- Pack format 3 and the `default_pack` line need darktable 5.7, or a mainline
  build with PR #23236. An older build still uses the new pack, because it
  takes the newest folder in `packs/`. It also ignores the `default_pack` line
  until you upgrade.
- An update check in darktable can download a published pack with a newer
  folder. darktable uses that pack.

## Tests

From the repository root:

```sh
node --test tools/dt-spektrafilm-sync/tests/
```

The tests run against a saved catalogue in `tests/fixtures/`. The hash test
checks that the recipe still produces the pack that the site offers.

## License

[GPL-3.0](../../LICENSE). Part of [lab-bench](../../README.md).
