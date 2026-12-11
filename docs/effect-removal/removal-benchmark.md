# Effect removal: measured impact

Old = `dev` at 0.2.2 (`9584c98`, Effect 4 + Effect Schema). New = HEAD after the
removal (ArkType 3.0.6). Both built on the same machine with the same pnpm store,
same Electron 45.3.4, and launched from `dist/linux-unpacked`.

## Method

- Sizes: `stat`/`du -sb` on the build output and the electron-builder tree.
- Startup and memory: two binaries launched alternately for 9 measured rounds
  each (2 discarded warmups), sampling the whole process tree (PSS and RSS from
  `/proc/<pid>/smaps_rollup`) 3 s after the `shell-painted` marker.
  The harness mirrors `scripts/measure-startup.mjs` (same markers, same
  sampling, same kill-by-process-group) but interleaves the two builds; it lives
  outside the repo so the benchmark tooling here stays unchanged.
- Both builds ran headless and offscreen so no window is mapped:
  `--ozone-platform=headless --in-process-gpu --disable-gpu`, each with its own
  fresh `XDG_CONFIG_HOME`. Absolute numbers therefore differ from an
  interactive Wayland session (software rendering, empty profile); the deltas
  are what this page reports.
- Headless without `--in-process-gpu` kills the 0.2.2 build once the GPU process
  fails to start, which is why that flag is part of both command lines.

## Package size

| Artifact | Old | New | Delta |
| --- | --- | --- | --- |
| `out/main/index.js` | 1,262,945 B | 1,126,869 B | −136,076 B (−10.8%) |
| `out/renderer/assets/index-*.js` | 1,084,323 B | 1,381,970 B | +297,647 B (+27.5%) |
| `out/` total | 2,541,216 B | 2,683,017 B | +141,801 B (+5.6%) |
| `resources/app.asar` | 2,600,169 B | 2,741,857 B | +141,688 B (+5.4%) |
| `dist/linux-unpacked` | 284,938,665 B | 285,080,442 B | +141,777 B (+0.05%) |
| Linux AppImage | 116,936,855 B | 116,990,243 B | +53,388 B (+0.05%) |

The main-process bundle shrank by 136 KB; the renderer bundle grew by 298 KB,
because ArkType ships a type parser and its runtime Type objects where the
tree-shaken Effect Schema code did not. Net effect on what users download is
+53 KB on a 117 MB AppImage.

## Startup (median of 9 launches, ms)

| Marker | Old | New | Delta |
| --- | --- | --- | --- |
| launch → app-ready | 116.0 | 142.0 | +26.0 |
| launch → renderer mounted | 176.5 | 232.0 | +55.5 |
| launch → shell painted | 274.0 | 332.4 | +58.4 (+21%) |
| first contentful paint | 284.2 | 341.5 | +57.3 |
| bootstrap IPC round trip | 12.7 | 13.3 | +0.6 |

Spread: shell painted 268.9–293.7 (old) and 326.6–344.5 (new), so the 58 ms
delta is well outside the run-to-run noise. Nothing in the bootstrap path
changed; the whole delta is module initialisation — both processes construct
the ~150 ArkType contracts while loading their bundle (+26 ms in main,
+55 ms in the renderer).

## Memory (median, 3 s after paint)

| Metric | Old | New | Delta |
| --- | --- | --- | --- |
| PSS, whole tree | 240.7 MB | 250.7 MB | +10.0 MB (+4.2%) |
| RSS, whole tree | 528.3 MB | 544.5 MB | +16.2 MB (+3.1%) |
| main | 105.1 MB | 108.0 MB | +2.9 MB |
| renderer | 72.8 MB | 79.8 MB | +7.0 MB |
| zygote | 36.2 MB | 36.6 MB | +0.4 MB |
| utility | 26.4 MB | 27.0 MB | +0.6 MB |
| processes | 6 | 6 | — |

## Follow-up worth doing

`@ark/aot` precompiles the contracts at build time (see
`.agents/skills/arktype/references/precompile.md`): every `type(...)` becomes a
standalone validator, so the parser and the per-Type runtime objects leave the
bundle. That is exactly the cost measured above, in both bytes and start-up, so
it is the first thing to try if the +58 ms or the +10 MB matter. The renderer
only needs the contracts it validates on the bridge, so reviewing which contract
values it actually imports is a cheaper second step.
