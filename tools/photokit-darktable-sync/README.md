# photokit-darktable-sync

Copies album membership and favourite status from an Apple Photos album into
the darktable XMP sidecars of the original image files.

The Photos library is only read. The source JPEG and RAW files are never
modified. Only the XMP sidecars next to them are updated.

The folder is named `photokit` for short, but the tool talks to Photos through
its AppleScript scripting interface, not the PhotoKit framework, so it needs no
PhotoKit entitlements.

## Quickstart

From the repository root, with the Photos library open:

```sh
./tools/photokit-darktable-sync/photokit-darktable-sync.ts --album "Italy 2026" --source ~/Pictures/Italy --dry-run
./tools/photokit-darktable-sync/photokit-darktable-sync.ts --album "Italy 2026" --source ~/Pictures/Italy
```

The first command prints the planned sidecar changes. The second writes them.
The album name must match exactly. Replace the album and source with your own.

## Requirements

- macOS with Apple Photos.
- Node 22 or later. The script is TypeScript run by Node directly; no
  dependency install or build step is required.
- The Photos library that holds the album must be open in Photos.
- The first run asks for permission to control Photos. Allow it in **System
  Settings > Privacy & Security > Automation**.

Quit darktable before applying changes. It rewrites its sidecars and database,
so it must not run while another tool edits those files.

## Options

| option | effect |
| --- | --- |
| `--album NAME` | Read this Photos album. |
| `--source DIR` | Search this folder for the original images and their sidecars. |
| `--recursive` | Also search subfolders of `--source`. The default reads only the top level. |
| `--dry-run` | Show the plan and the issues. Change no files. |
| `--force` | Write sidecars even while darktable runs. |
| `--touch` | Refresh the modification time of every matched sidecar, including unchanged ones. |
| `help` | Show the usage text. The `-h` and `--help` flags do the same. |

## What it writes

| Photos state | darktable |
| --- | --- |
| The image is in the album | The tag `Apple Photos\|<album>` |
| The image is a favourite | The red colour label |
| The image is not a favourite | Red is removed; other colour labels stay |

The tool writes the album tag as a leaf in `dc:subject` and as the full
`Apple Photos|<album>` path in `lr:hierarchicalSubject`. Star ratings, other
tags, other colour labels, metadata, and the edit history are left alone.

Only images currently in the album are touched. Removing an image from the
album, or renaming the album, does not remove tags that an earlier run wrote.

## Matching

- A Photos asset is matched to a source file by original filename, ignoring
  case. If no exact name matches, the same stem is tried without its extension,
  so `.JPG`/`.JPEG` variants and a lone RAW counterpart still match. Stems that
  span folders or do not form one file or one JPEG/RAW pair are reported as
  ambiguous.
- By default only the top level of `--source` is searched; add `--recursive`
  to include subfolders.
- A JPEG and a RAW file with the same stem and folder are treated as one pair,
  and both sidecars are updated.
- Duplicate filenames in different folders, more than one file with the same
  stem, and album assets that disagree on favourite status are reported and
  skipped rather than guessed.
- Photos assets with no matching source file are listed as missing. Videos and
  other non-still media are listed as ignored.
- A sidecar that does not exist yet is created with only the album tag and the
  colour label. darktable fills in the rest when it imports the image.
- A sidecar is skipped if it has a standard `xmp:Label`, more than one
  `rdf:Description`, a collection that is neither `rdf:Bag` nor `rdf:Seq`, or
  XML that cannot be read safely.

## Safety

- A dry run validates every sidecar before anything is written.
- The first time a sidecar changes, the original is copied to
  `<sidecar>.bak`. An existing backup is never overwritten.
- Each sidecar is replaced through a temporary file in the same folder, so an
  interrupted run does not truncate it.
- The tool exits with status 1 when darktable is running, when a sidecar is
  unsafe, or when a write fails. Missing source files do not fail the run.
- The album name cannot contain `|` or a control character, because `|` is
  darktable's tag hierarchy separator.

## Reloading in darktable

A sidecar edit does not update an image that is already in darktable's
database. After a run:

1. Quit darktable before running this tool.
2. Start darktable.
3. For changed sidecars, enable **preferences > storage > look for updated XMP
   files on startup** if it is off. darktable then offers to reload the
   changed sidecars on the next start.
4. For newly created sidecars, import the image as usual. darktable reads the
   sidecar during import.

An unchanged sidecar is left alone. If darktable does not offer one that is
already correct, rerun with `--touch` (or run `touch` on the file) so its
modification time is newer than darktable's last write, then start darktable
again.

See the darktable manual for [sidecar files](https://docs.darktable.org/usermanual/5.6/en/overview/sidecar-files/)
and [storage preferences](https://docs.darktable.org/usermanual/5.6/en/preferences-settings/storage/).

## Notes

- The tool reads Photos through its scripting interface. It does not open the
  Photos database and does not need `osxphotos` or ExifTool.
- iCloud-only images that are not on the Mac are still listed by Photos. If a
  source file is not present, the asset is reported as missing.
- The red colour label is darktable's label 0. If an album image is not a
  favourite, red is removed even if it was set by hand in darktable.

## Tests

From the repository root:

```sh
node --test tools/photokit-darktable-sync/tests/
```

The tests run without Photos. They cover matching, XML patching, escaping,
idempotence, backups, and refusal cases.

## License

[GPL-3.0](../../LICENSE). Part of [lab-bench](../../README.md).
