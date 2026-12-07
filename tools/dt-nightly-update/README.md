# dt-nightly-update

Updates the darktable app on macOS to the latest nightly build from the
official [`darktable-org/darktable`](https://github.com/darktable-org/darktable/releases/tag/nightly)
`nightly` GitHub release.

The tool has two phases. First it reads the installed build, finds the latest
nightly, and lists the pull requests merged between them. Only after you accept
does it download, back up the configuration, install, and handle macOS
quarantine.

## Quickstart

From the repository root:

```sh
./tools/dt-nightly-update/dt-nightly-update.ts --check
./tools/dt-nightly-update/dt-nightly-update.ts
```

`--check` prints the PR range and changes nothing. The second command prompts
before downloading, backing up, and installing; without `--check` or `--yes` it
needs a terminal. Add `--yes` to skip the prompts.

## Requirements

- macOS 15.0 or later.
- Node 22 or later. No dependency install.
- The official app at `/Applications/darktable.app`. Use `--app` for another
  path.
- Network access to `api.github.com` and `github.com`. `GITHUB_TOKEN` or
  `GH_TOKEN` is optional but raises the GitHub rate limit.

Quit darktable before applying; the tool offers to do it for you.

## Options

| option | effect |
| --- | --- |
| `--check` | Show the PR diff. Apply nothing. |
| `--yes` | Accept and clear quarantine without prompts. |
| `--keep-quarantine` | Accept the update but leave the quarantine flag set. |
| `--from REF` | Override the installed base commit or tag. |
| `--app PATH` | App bundle. The default is `/Applications/darktable.app`. |
| `--config-dir DIR` | darktable configuration directory. The default is `~/.config/darktable`. |
| `--arch arm64\|x86_64` | Override architecture detection. |
| `--keep-backups N` | Keep only the newest N configuration backups from this update. The default keeps every backup. |
| `--keep-dmg` | Keep the downloaded disk image. |
| `help` | Show this text. The `-h` and `--help` flags do the same. |

## What the diff shows

- The installed version, commit, and app path.
- The candidate version, commit, nightly build date, and download size.
- The GitHub compare URL.
- The number of commits, pull requests, and other commits in the range.
- One line per merged PR: number, title, and author. Titles come from the
  GitHub search API; the merge commit message is the fallback.
- Other commits that could not be matched to a PR (direct pushes, or squashes
  whose subject differs from the PR title).

The installed commit is read from `darktable --version`. A build without a
commit needs `--from`.

## Apply

1. Download the architecture-matching `.dmg` and verify its SHA-256 against the
   GitHub release digest.
2. Quit darktable if it is running.
3. Back up the configuration with
   [`dt-config-backup`](../dt-config-backup/) to
   `<config-dir>/backups`, stamped with the **outgoing** version and commit.
   `--keep-backups N` prunes older backups after the new one is written.
4. Mount the disk image, copy `darktable.app` to a staging path, and ask about
   quarantine.
5. Swap the app with a rollback copy. If the new binary does not report the
   candidate commit, restore the old app and stop.
6. Delete the old bundle and temp files. With `--keep-dmg`, the downloaded
   image is kept.

The backup is a pre-update rollback copy. It is not a substitute for an
off-machine backup.

## Quarantine

The nightly is unsigned. When macOS sets `com.apple.quarantine` on the copied
app, Gatekeeper can refuse to start it.

If the flag is present the tool asks:

```
macOS quarantined this nightly. Clear the quarantine so it can start? [Y/n]
```

Accepting runs `xattr -dr com.apple.quarantine` on the staged app before the
swap. Declining leaves the app quarantined and prints the manual command:

```sh
xattr -dr com.apple.quarantine "/Applications/darktable.app"
```

`--yes` clears the flag; `--keep-quarantine` keeps it.

Clearing quarantine bypasses Gatekeeper for this unsigned build. The tool does
it only after verifying the release digest and receiving your confirmation.

## Nightly warnings

- Nightlies can change the database schema. darktable writes a `*-pre-*` copy
  when it migrates, and this tool writes a commit-stamped backup first. Keep
  the nightly away from your only library.
- Using the default configuration directory with both a stable install and a
  nightly upgrades the database for the stable build as well. The
  [darktable test-environment guide](https://docs.darktable.org/usermanual/development/en/special-topics/test-environment/)
  describes separate `--configdir` setups.

## Rate limits

Unauthenticated GitHub API calls are limited. A normal check uses a few
requests. Set `GITHUB_TOKEN` or `GH_TOKEN` to raise the limit. If only the PR
title lookup is rate-limited, the tool falls back to merge commit subjects and
continues.

## Tests

From the repository root:

```sh
node --test tools/dt-nightly-update/tests/
```

The tests cover asset selection, PR parsing and squash matching, date ranges,
version comparison, digests, and argument parsing. The install flow itself is
manual.

## License

[GPL-3.0](../../LICENSE). Part of [lab-bench](../../README.md).
