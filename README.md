# lab-bench

A small collection of command-line tools for a photographic lab bench. Each
tool lives in its own folder under `tools/`, runs directly with Node 22 or
later, and needs no dependency install or build step.

## Tools

| tool | what it does |
| --- | --- |
| [dt-spektrafilm-sync](tools/dt-spektrafilm-sync/) | Downloads and installs Spektrafilm film-stock packs for darktable. |
| [photokit-darktable-sync](tools/photokit-darktable-sync/) | Copies album and favourite state from Apple Photos into darktable XMP sidecars. |

## Layout

```
tools/<tool>/            the tool and its README
tools/<tool>/tests/      its tests and fixtures
```

Each tool README lists its own requirements, usage, and options.

## Tests

From the repository root:

```sh
node --test tools/dt-spektrafilm-sync/tests/ tools/photokit-darktable-sync/tests/
```

## License

[GPL-3.0](LICENSE).
