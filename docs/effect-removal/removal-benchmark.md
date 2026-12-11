# Effect removal: measured impact

Three builds of the same app on the same machine, same pnpm store, same Electron
45.3.4, launched from `dist/linux-unpacked` copies:

| Column | Source |
| --- | --- |
| **Effect** | `dev` at 0.2.2 (`9584c98`): Effect 4 + Effect Schema |
| **ArkType runtime** | HEAD after the Effect removal: ArkType 3.0.6, Types built at load |
| **ArkType AOT** | the same source with `@ark/aot` precompiling every `type(...)` at build time |

## Method

- Sizes: `stat`/`du -sb` on the build output and the electron-builder tree.
- Startup and memory: the three binaries launched alternately for 9 measured
  rounds each (2 discarded warmups, round order rotated), sampling the whole
  process tree (PSS and RSS from `/proc/<pid>/smaps_rollup`) 3 s after the
  `shell-painted` marker. The harness mirrors `scripts/measure-startup.mjs`
  (same markers, same sampling, same kill-by-process-group) but interleaves
  several binaries; it lives outside the repo so the benchmark tooling here
  stays unchanged.
- Every build ran headless and offscreen so no window is mapped:
  `--ozone-platform=headless --in-process-gpu --disable-gpu`, each with its own
  fresh `XDG_CONFIG_HOME`. Absolute numbers therefore differ from an interactive
  Wayland session (software rendering, empty profile); the deltas are what this
  page reports. Headless without `--in-process-gpu` kills the 0.2.2 build once
  its GPU process fails to start, which is why that flag is on all three command
  lines.

## Package size

| Artifact | Effect | ArkType runtime | ArkType AOT |
| --- | --- | --- | --- |
| `out/main/index.js` | 1,262,945 B | 1,126,869 B | **602,223 B** |
| `out/renderer/assets/index-*.js` | 1,084,323 B | 1,381,970 B | **911,692 B** |
| `out/` total | 2,541,216 B | 2,683,017 B | **1,688,093 B** |
| `resources/app.asar` | 2,600,169 B | 2,741,857 B | **1,746,929 B** |
| `dist/linux-unpacked` | 284,938,665 B | 285,080,442 B | **284,085,514 B** |
| Linux AppImage | 116,936,855 B | 116,990,243 B | **116,703,102 B** |

The runtime build paid 298 KB of renderer bundle for ArkType's parser and Type
objects. Precompiling removes all of it: both bundles are now smaller than the
Effect build (main −52%, renderer −16%), `app.asar` is 33% smaller than the
Effect one, and even the AppImage is 234 KB smaller than before the migration.

## Startup (median of 9 launches, ms)

| Marker | Effect | ArkType runtime | ArkType AOT |
| --- | --- | --- | --- |
| launch → app-ready | 116.0 | 143.0 | **103.0** |
| launch → renderer mounted | 175.4 | 233.6 | **152.8** |
| launch → shell painted | 278.7 | 334.1 | **258.6** |
| first contentful paint | 287.6 | 344.1 | **266.9** |
| bootstrap IPC round trip | 11.5 | 12.9 | 11.8 |
| shell painted, min–max | 265.2–294.7 | 328.6–353.9 | 245.6–276.6 |

The runtime build's +55 ms came entirely from module initialisation: both
processes built the ~150 contracts while loading. With precompiled validators the
build is 40 ms faster than the runtime build at app-ready and 81 ms faster at
renderer mount, i.e. `+20 ms faster than the Effect build` overall (−7%).
The bootstrap path is unchanged in all three (≈12 ms), as expected.

## Memory (median, 3 s after paint)

| Metric | Effect | ArkType runtime | ArkType AOT |
| --- | --- | --- | --- |
| PSS, whole tree | 240.6 MB | 248.5 MB | **234.9 MB** |
| RSS, whole tree | 528.5 MB | 538.4 MB | **521.8 MB** |
| main | 105.4 MB | 107.8 MB | **101.9 MB** |
| renderer | 73.7 MB | 79.1 MB | **70.8 MB** |
| zygote | 35.9 MB | 36.0 MB | 36.1 MB |
| utility | 26.5 MB | 26.8 MB | 26.5 MB |
| processes | 6 | 6 | 6 |

The runtime build's Type objects cost ~8 MB of PSS. Precompiling removes them and
lands 5.7 MB below the Effect build (−2.4%).

## What AOT costs in the repo

- `@ark/aot` as a devDependency, `ark.json` pointing at `src/shared/ark.ts`
  (the `configure()` module), and `precompile.vite()` in all three electron-vite
  targets plus both Vitest projects — so tests validate through the same
  standalone validators the app ships.
- `pnpm ark:check` (`ark check src`) is part of `pnpm check`: all 157 definition
  sites are accepted today. It rejects definitions built from runtime values, so
  the gate is what keeps the build from silently falling back to the parser.
- 16 source files needed annotations only — a declared `{ message }`/`{ label }`
  shape, or an explicit props/item type for `ark check` to read. No definition
  was restructured, no `@ark-runtime` opt-out is used, and `arktype` stays a
  devDependency (`arktype/runtime` is bundled, the parser is not).
- Runtime evidence, not just unit tests: all 9 measured AOT launches stayed alive
  through the memory sample and completed the bootstrap IPC round trip
  (10.5–13.9 ms), so the precompiled validators handle the real contract set.
