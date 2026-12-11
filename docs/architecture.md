# Maax architecture

Maax is an Electron desktop client for MaaAssistantArknights (MaaCore). It is
built around one rule: **the UI and the native core never share a process**.

## Process model

```text
┌─────────────────────────────────────────────────────────────┐
│ Renderer (sandboxed, contextIsolation, no Node)             │
│ Solid 2 · one global stylesheet · dialogs, toasts, controls │
└───────────────▲─────────────────────────────────────────────┘
                │ typed IPC (ArkType, one command channel + one event channel)
┌───────────────┴─────────────────────────────────────────────┐
│ Main process (Electron)                                     │
│ Service factories · settings/workspace · core registry      │
│ download manager · device sessions · run orchestration      │
└───────────────▲─────────────────────────────────────────────┘
                │ MessagePort protocol (requests + batched callbacks)
┌───────────────┴─────────────────────────────────────────────┐
│ MaaCore utility process (one per core version)              │
│ koffi → MaaCore native library · AsstHandle · screenshots   │
└─────────────────────────────────────────────────────────────┘
```

### Why the core lives in a utility process

MaaCore installs process-wide `SIGSEGV`/`SIGABRT`/`SIGFPE`/`SIGILL` handlers
and exits the process on a native fault. Its koffi callback also runs on the
Node event-loop thread and blocks MaaCore's message thread while JavaScript is
executing. Hosting the core in the UI process would therefore freeze the app on
a callback and lose the window on a core crash.

One utility process per installed core version/resource additionally gives us:

- side-by-side core versions without SONAME / `RTLD_GLOBAL` collisions;
- clean upgrade and rollback (the loaded native library is never replaced in place);
- a supervisor that can reject pending requests and surface a typed error when
  the helper exits.

The main process never loads native code. The utility is disposable; the UI
does not know how it is implemented.

### Callback contract

- The callback validates and copies the JSON string only; it never calls a
  lifecycle API (calling `AsstDestroy` inside a callback deadlocks).
- Events are queued in the utility and flushed to the main process in batches.
- The main process parses the JSON, emits the raw event to the renderer for the
  log panel, and projects known events onto run/device state.
- All Asst calls for one session are serialized by the utility process's
  command chain.

## Core management

- `userData/config/cores.json` is the registry. Imported cores can live outside
  `userData`; downloaded cores live in `userData/cores/<version>`.
- The MaaCore archive is not bundled with the app. The user confirms the
  download from the official release API before anything is written.
- Installation is staged in `userData/cores/.install-*` and then renamed into
  place, so an interrupted download never produces a half-usable core.
- The native library and `resource/` must stay together: on Linux MaaCore
  resolves its dependencies through `$ORIGIN` RUNPATH; on Windows the host puts
  the core directory first on `PATH` so `MaaCore.dll` can find the sibling
  `opencv_world4_maa.dll`, `onnxruntime_maa.dll` and `MaaUtils.dll`. A full
  resource tree is required on both (all roguelike themes).
- Windows releases ship a `.zip`; the installer uses the same `yauzl` reader as
  resource updates. Linux keeps `.tar.gz`. `platformSuffixFor` maps
  `win32/x64` to `win-x64` and `win32/arm64` to `win-arm64`.
- The user data directory passed to `AsstSetUserDir` is writable and separate
  from the (usually read-only) core directory.

### Resource updates

MaaCore ships with a complete `resource/` tree. The GitHub MaaResource archive
carries only the JSON half of it (tasks, stages, pipeline data) plus
`version.json`; templates, OCR models and `config.json` come from that installed
tree. An update is therefore an **overlay**, never a replacement:

1. `github.com/MaaAssistantArknights/MaaResource` `Version` is read from
   `raw.githubusercontent.com/.../resource/version.json` (single small file) and
   compared with `<core>/resource/version.json`; the file on disk is the
   authority, the registry copy is only a cache for display.
2. The 14 MB branch archive is downloaded, extracted with `src/main/zip.ts`
   (yauzl, entry-type and path validation) and only
   `MaaResource-main/resource/` is used.
3. Files that differ are moved into place atomically; every replaced or added
   file is recorded in a backup under `userData/resource-backups/<core>/<stamp>`.
   The three newest backups are kept, and a rollback restores the exact previous
   bytes (added files are deleted again).
4. Nothing is written while a device holds a session: the main process refuses
   and the UI disables the actions. Any host for that core is stopped
   before the overlay is applied, because MaaCore keeps resource state in the
   process.

Files that the archive does not carry stay at their installed version, so a core
release remains the only way to update models and templates.

### Component updates

`cores.check-update` compares the active core version with the published release
(`api.maa.plus/.../version/stable.json`) and reports the new version, its publish
date and the archive size. Installing reuses the core installer: the archive is
downloaded to a staging directory, extracted with the system `tar`, and renamed
into `userData/cores/<version>`, so the running core is never touched. Tasks
stay startable against the current core while an install runs: the renderer
gates only the core buttons (`coreBusy`), never the run controls. The new
version becomes active immediately unless a device still holds a session or a
run is active; in those cases the current core stays and the user switches later
in Settings. A manual switch is refused while a run is preparing or running.
Windows uses the same installer path with the `win-x64` archive; macOS still
needs its own library suffix and archive format.

The component manager can also **repair** a managed core by downloading the
matching release again and swapping the directory through a staging copy; the
previous tree is restored if the archive or rename fails. **Move** relocates a
managed core to a user-picked parent directory and updates its registry entry
(paths and resource stamp) without touching the loaded library, so it is
refused while a device holds a session on that core. Older installed versions
stay listed and can be activated again, which is the rollback path.

A host is keyed by core + resource server and shared by every attached device;
`HostEntry.devices` tracks membership and the process is released when the
last device leaves. Two devices on the same core therefore reuse one utility
process while their sessions and runs remain independent.

## Main-process services

Every service is a `createX(deps)` factory: dependencies arrive in one object,
in-memory state lives in closure variables, and the returned API object is the
only surface. `createServices()` in `src/main/index.ts` is the composition root;
it builds the graph once, in dependency order, and there is no container and no
layer graph behind it. Reads that only touch memory (`bootstrap`,
`getDevices`, `getPlans`, `runHistory`, `operatorAvatars`) are synchronous
methods; everything that reads a file, the network or the core returns a
Promise.

| Factory | Responsibility |
| --- | --- |
| `createPaths` | All userData/config/core/log paths in one place |
| `createSettings` | ArkType-validated preferences, atomic JSON writes |
| `createWorkspace` | Devices and task plans, atomic JSON writes |
| `createCoreRegistry` | Installed/imported cores, validation, active version |
| `createCoreInstaller` | Official release metadata, confirmed download, tar extraction, in-place repair |
| `CoreHostClient` | utility process lifecycle and request/callback transport |
| `createApplication` | Device sessions, connection state machine, run projection, scheduler |
| `createRunHistory` | Terminal run records and aggregate statistics |
| `createScheduleStore` | Per-device daily schedules and their last trigger |
| `createToolData` | Recruitment/operator/depot data and per-device recognition snapshots |
| `createEventBus` | Synchronous event fan-out to every BrowserWindow |

Each external boundary is one adapter module (Node `http`/`https` in
`download.ts`, `node:fs/promises` in `json-file.ts`/`json-store.ts`, the PRTS
client, the core-host client), and every expected failure is thrown as a
`MaaxError`
(`src/main/errors.ts`). The IPC envelope carries it as a serializable
`{ tag, message, detail }`, and the renderer turns it into one sentence through
`describeError`. UI state is projected from snapshots and validated events; the
renderer never reads core state directly.

## IPC

`preload` exposes only:

```ts
window.maax.invoke(command, payload)
window.maax.subscribe(listener) // returns unsubscribe
```

`src/shared/ipc.ts` defines the command list and payload/result types,
`src/shared/schemas.ts` defines every runtime contract as an ArkType Type, and
`src/shared/ark.ts` holds the single global `configure` call
(`onUndeclaredKey: "delete"`, `exactOptionalPropertyTypes: false`). The
renderer's `api/desktop.ts` `invoke()` helper decodes the envelope and the
result, `subscribeEvents()` validates every pushed event, and both report a
failure as a `DesktopBridgeError` naming the command. Unknown commands and
invalid payloads are rejected before touching application services.

## Tools

The Tools page is backed by data that already exists on disk or arrives through
the normal callback path; there is no second native API surface.

- **Recruitment** reads `recruitment.json` and `battle_data.json` from the
  active core. Tag values stay Chinese because that is the key MaaCore and the
  game use; English labels come from the shared translation map. The calculator
  is pure renderer code in `src/shared/recruitment.ts`, so it is unit-tested
  without a core.
- **Operator box** and **Depot** start a one-off `OperBox` or `Depot` task
  through the normal run pipeline (no plan, no queue). MaaCore streams partial
  results as `SubTaskExtraInfo` callbacks with `what: "OperBoxInfo"` or
  `"DepotInfo"`; every frame replaces the previous snapshot and the final
  `done: true` frame is kept in `config/tools.json` per device. Depot's
  payload carries a JSON *string* of `itemId -> count`; item names come from
  the active core's `item_index.json`.

## Run history and schedules

Every terminal run (completed, stopped or failed) is recorded once, with the
device name and plan name snapshotted so deleting a device does not erase the
history. Statistics are derived in `src/shared/history.ts`: totals, success
rate inputs, today, total duration, a seven-day window and per-task completion.

Schedules are per device and stored in `config/schedules.json`. The main
process checks them every 20 seconds while MAAX runs. A schedule fires when its
local weekday matches, its time has passed today, it has not fired since that
time, and it is still inside a two-hour grace window. A due schedule connects
the device if necessary and starts the chosen plan (or the device's active plan
when none is pinned); a device already running is marked as skipped rather than
queued twice.

## Tray, notifications and diagnostics

Closing the window hides it to the system tray (the default; the Settings
preference can turn it off);
the close handler is skipped during application shutdown and the tray menu can
reopen or quit. A tray host is optional on Linux: if it cannot be created the
window closes normally instead of becoming unreachable. Run-completion
notifications still respect the existing preference.

The Settings page can export the current renderer log to a file, or write a
diagnostics folder containing runtime info, settings, cores, devices, plans,
schedules, history, tool snapshots, the copilot setup and the same log. The
folder is generated locally and is not uploaded anywhere.

## Renderer

- Solid 2 signals/memos own view state. Async bootstrap is loaded at the
  application boundary; one resolved `Bootstrap` snapshot is handed to the
  shell and then updated by live events.
- The whole app shell has a single source of truth for the selected device,
  plan, run and logs; pages are pure projections.
- Task forms are driven by `src/shared/tasks.ts`, a declarative catalogue of
  supported task types, defaults, localized labels and field definitions.
  `buildMaaTaskParams` maps the UI model to MaaCore's parameter JSON, and
  `firstMissingField` rejects a queue whose required field is still empty before
  anything is appended to the core; fields hidden by the selected mode are not
  required. File-backed fields declare `accept`: copilot JSON is imported,
  validated and copied into `userData/copilot`, while a VideoRecognition
  recording is only picked through `videos.pick` and keeps its path.
- A plan is a device-scoped ordered task list. Create, duplicate, rename,
  import, export and remove all run in `Workspace`; every mutation broadcasts
  `plans-updated` so the renderer never shows a stale plan list.
- Copilot assignments are plain JSON files. Importing one copies it into
  `userData/copilot` and stores the absolute path in the task parameters,
  because MaaCore reads the file itself. `copilot.resolve` accepts a PRTS id, a
  `prts.plus` link or a `prts://s/<id>` set; sets are expanded by fetching each
  member, with four downloads in flight.
- Clearing a stage with a copilot is a **one-off action**, not a daily task:
  the Copilot tab keeps its own saved setup (`config/copilot.json`: the batch
  plus run options) and `copilot.start` appends exactly one task to the
  connected session, without a plan. Runs created that way carry no `planId`.
  The queue palette therefore does not offer `Copilot`; the other copilot-based
  tasks (SSS, Paradox) remain queue entries because they are repeatable.
- A copilot task runs a **batch**: `params.copilot_list` keeps one saved row
  per downloaded file, and `buildMaaTaskParams` expands each row into one
  MaaCore entry per checked difficulty,
  `copilot_list: [{ id: <position>, filename, is_raid }]`. The core executes
  the entries in order and reports progress by that position, so the saved rows
  and the expanded list are mapped back through `copilotItemEntries`.
- The two difficulty boxes are independent: 普通 and 突袭/磨难/险地 may both be
  checked (the file runs twice), neither means the row is skipped, and a
  cleared difficulty is unchecked automatically while the other stays queued.
  H stages (H17-4) have no 突袭 variant and only offer 普通; a `tough_` map only
  offers the hard bit. The PRTS `difficulty` bitmask (1 normal, 2 raid, 3 both)
  seeds the selection when `copilot.resolve` downloads a file, and the stage
  family can only narrow it.
- A batch uses MaaCore's multi-assignment mode, which starts on the **target
  chapter's stage map**. The tab keeps that prerequisite visible and owns a log
  stream; from the home screen or another chapter the core only swipes
  `FullStageNavigation`, hits `ExceededLimit`, and never reaches the stage.
  Command failures are also written to that log instead of existing only as a
  toast.
- Assignments are typed as `normal`, `sss` or `paradox`. Detection uses the
  SSS protocol's `type: "SSS"` marker and the level catalogue's stage-id
  prefixes (`lt_` for SSS, `mem_` for Paradox). A normal batch stays one
  `Copilot` task with `copilot_list`; SSS files become `SSSCopilot` tasks
  (one file per task, no auto formation); Paradox files become
  `ParadoxCopilot` tasks. The three families start from different screens, so
  a mixed batch is refused when adding and again when starting.

#### Talking to PRTS politely

prts.maa.plus is a community service, so every request goes through
`src/main/services/prts.ts`:

- one request in flight at a time, with a 750 ms minimum gap;
- identical GETs are served from a 60 s in-memory cache, so re-running a search,
  paging back, or expanding details costs nothing;
- the stage catalogue (`GET /arknights/level`, ≈690 KB, 3.5k entries) is cached
  on disk with its ETag and revalidated at most every 12 hours via
  `If-None-Match`; a 304 keeps the cached copy.

A detail view never fetches anything: `copilot/query` already returns the whole
document, including operator requirements. Measured for a full browse → add
session: two requests on open (catalogue + one query), zero for details,
suggestions and repeat searches, one per added assignment.

Sets have their own tab. `POST /set/query` returns each set's ordered
`copilot_ids`; expanding one asks `copilot.set-items`, which fetches the
summaries through `copilot/query?copilot_ids=…` in chunks of 50 and restores
the set's own order. Adding a whole set reuses `copilot.resolve`, so every
member is downloaded under the same rate limit as a single assignment.

Search parameters, as the site actually implements them:

| Parameter | Meaning |
| --- | --- |
| `document` | full-text keyword: stage names, operator names, uploader, description |
| `level_keyword` | substring of the **internal** stage id (`main_01-07`, `act52side`) |
| `operator` | Chinese operator name |
| `uploader_id` | numeric author id |
| `orderBy`, `desc` | `hot`/`views`/`upload_time`, true = descending |
| `page`, `limit` | paging |

The catalogue is what makes stage search usable: its `cat_three` field carries
the display code (`1-7`, `YW-EX-3`, `H9-5（标准）`) and `stage_id` the id the API
filters on, so typing `1-7` resolves to `main_01-07` locally.

Operators come from the active core's `resource/battle_data.json` instead of the
network: ~1400 entries with names in Chinese, English, Japanese, Korean and
Traditional Chinese, plus rarity, profession and the game's own sort order. The
catalogue drops `TRAP` summons, matches Chinese or English names, and is cached
per core path with the file mtime, so a core update refreshes it automatically.
PRTS filters on the **Chinese** name, which is what the picker sends.
- Styling is one hand-written global stylesheet (`styles.css`): design
  tokens, panels, task cards, the log stream and Fluent-2 motion tokens. There
  is no Tailwind and no UI component library — dialogs, toasts, segmented
  controls, collapsibles, flyouts and tooltips are local components.

## Security

- Renderer: `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`,
  CSP with no remote script; external navigation is blocked and only HTTPS
  links leave the app through `shell.openExternal`.
- IPC: per-command ArkType validation; no raw `ipcRenderer` exposure.
- Core paths come from the registry or a user-picked directory; arbitrary
  renderer-supplied paths are not loaded as native libraries.
- Downloads are confirmed by a native dialog and restricted to the official
  release metadata.

## Known limits / next steps

- Windows x64 (MuMu 12/5) and Linux x86_64/aarch64 are tested. macOS still
  needs a `libMaaCore.dylib` host, `.dmg` runtime layout and release suffix.
- Windows packages are not part of the automatic release workflow yet; build
  them locally with `pnpm dist`.
- The app updater is not wired yet; core/resource updates are independent of
  the app version.
- Scheduled runs only fire while MAAX is open; close-to-tray keeps it alive but
  does not install an OS-level autostart entry.
- The diagnostics bundle intentionally contains device addresses and local
  paths; review it before sharing.
- The operator box and depot scans require a connected device and the game
  screens they recognise; they cannot be exercised from a recorded fixture yet.
