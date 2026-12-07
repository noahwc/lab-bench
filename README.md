# lab-bench

A small collection of command-line tools for a photographic lab bench. Each
tool lives in its own folder under `tools/`, runs directly with Node 22 or
later, and needs no dependency install or build step.

## Tools

| tool | what it does |
| --- | --- |
| [dt-spektrafilm-sync](tools/dt-spektrafilm-sync/) | Downloads and installs Spektrafilm film-stock packs for darktable. |
| [photokit-darktable-sync](tools/photokit-darktable-sync/) | Copies album and favourite state from Apple Photos into darktable XMP sidecars. |
| [dt-config-backup](tools/dt-config-backup/) | Backs up a darktable configuration directory, with optional retention. |
| [dt-nightly-update](tools/dt-nightly-update/) | Updates a macOS darktable install to the latest nightly after showing the merged PRs; backs up first. macOS only. |

## Quickstart

From the repository root:

```sh
./lab-bench list

./lab-bench run dt-config-backup --dry-run
./lab-bench run dt-nightly-update --check
./lab-bench run dt-spektrafilm-sync --dry-run
./lab-bench run photokit-darktable-sync --album "Italy 2026" --source ~/Pictures/Italy --dry-run
```

Each tool command is a preview; the tool READMEs show the real run and options.
Replace the album and source for the Photos tool.

## Dispatcher

`./lab-bench list` lists the tools. `./lab-bench run <tool> [args...]` runs one
with its arguments. `./lab-bench help` shows the usage.

## Layout

```
lab-bench                the dispatcher
tools/<tool>/            the tool and its README
tools/<tool>/tests/      its tests and fixtures
```

## Adding a tool

1. Create `tools/<name>/<name>.ts` with a Node shebang.
2. Put tests and fixtures in `tools/<name>/tests/`.
3. Add `tools/<name>/README.md` with requirements, usage, options, and tests.
4. Add the tool to the table above and to the `test` script in `package.json`.
5. Run `npm test`.

A tool may reuse another tool's exported functions with a relative `require`
(for example, the nightly updater uses the configuration backup); keep one
implementation instead of copying it.

## Development

```sh
npm test          # run every tool's tests
npm run knip      # check for dead code
npm run dup       # check for duplicated code
```

The tools themselves have no dependencies. `npm install` is only needed for
the development checks.

## License

[GPL-3.0](LICENSE).
