# photokit-darktable-sync

Copies album membership and favourite status from an Apple Photos album into
the darktable XMP sidecars of the original image files.

The Photos library is only read. The source JPEG and RAW files are never
modified. Only the XMP sidecars next to them are updated.

The folder is named `photokit` for short, but the tool talks to Photos through
its AppleScript scripting interface, not the PhotoKit framework, so it needs no
PhotoKit entitlements.

## Requirements

- macOS with Apple Photos.
- Node 22 or later. The script is TypeScript run by Node directly. No
  dependency install or build step is required.
- The Photos library that holds the album must be open in Photos.
- The first run asks for permission to control Photos. Allow it in **System
  Settings > Privacy & Security > Automation**.

Quit darktable before you apply changes. darktable rewrites its sidecars and
its database, so it must not be running while another tool edits the same
files.

## Usage

From the repository root:

```sh
./tools/photokit-darktable-sync/photokit-darktable-sync.ts --album "Italy 2026" --source ~/Pictures/Italy --dry-run
./tools/photokit-darktable-sync/photokit-darktable-sync.ts --album "Italy 2026" --source ~/Pictures/Italy
```

The album name must match exactly. A dry run prints the planned changes and
writes nothing.

## Options

| option | effect |
| --- | --- |
| `--album NAME` | Read this Photos album. |
| `--source DIR` | Search this folder, including subfolders, for the original images and their sidecars. |
| `--dry-run` | Show the plan and the issues. Change no files. |
| `--force` | Write sidecars even while darktable runs. |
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
  case. The folder is searched recursively.
- A JPEG and a RAW file with the same name and folder are treated as one pair,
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

1. Quit darktable first, before running this tool.
2. Start darktable.
3. For changed sidecars, enable **preferences > storage > look for updated XMP
   files on startup** if it is off. darktable then offers to reload the
   changed sidecars on the next start.
4. For newly created sidecars, import the image as usual. darktable reads the
   sidecar during import.

See the darktable manual for [sidecar files](https://docs.darktable.org/usermanual/5.6/en/overview/sidecar-files/)
and [storage preferences](https://docs.darktable.org/usermanual/5.6/en/preferences-settings/storage/).

## Notes

- The tool reads Photos through its scripting interface. It does not open the
  Photos database, and it does not need `osxphotos` or ExifTool.
- iCloud-only images that are not on the Mac are still listed by Photos. If a
  source file is not present, the asset is reported as missing.
- Album tags use the album's current name. Renaming the album leaves the old
  tag in place, because source images outside the current album are not
  processed.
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
