# Notes: main stores (settings, workspace, run history, schedules, copilot, tools, json store, paths, event bus)

Phase 1 characterization tests for the state stores the application layer reads and
writes. 9 files, 99 tests. Everything runs against real temp directories and real
`node:fs`; only `electron` is mocked (see below), because `paths.ts` builds its
layer at import time.

| File | Tests | What it pins down |
| --- | --- | --- |
| `src/main/services/settings.test.ts` | 12 | load (defaults / stored / corrupt / invalid value / partial merge), update merge + persistence + `settings-updated` emitted after the write, rejected patch message, `activeCoreId: null` clearing the key |
| `src/main/services/workspace.test.ts` | 17 | device add/update/remove, default plan creation, plan add/save/rename/remove, `getPlans` ordering, active-plan reassignment, `ensureActivePlan` repair cascade, reopen + corrupt file |
| `src/main/services/run-history.test.ts` | 9 | newest-first append, id dedupe, stats (counts, duration, byDay, byTask), clear, KEEP 500 / SHOWN 100, reopen, corrupt file |
| `src/main/services/schedules.test.ts` | 13 | save + normalization, rejected time, replace-per-device, trigger state preserved across a UI save, markTriggered/remove, due checks against `shared/schedule.ts`, reopen, corrupt file |
| `src/main/services/copilot-setup.test.ts` | 17 | defaults, corrupt file, legacy `isRaid` folding, per-difficulty pair merging into one row, setItems copy, patchItems, option merge + clamping, reset, reopen |
| `src/main/services/tool-data.test.ts` | 14 | OperBox/Depot apply per device, depot naming from the active core's `item_index.json`, merge without clobbering, clear, reopen, corrupt file, recruitment accessor + both error messages |
| `src/main/services/json-store.test.ts` | 7 | `readJson` fallbacks (missing / not JSON / schema mismatch), `writeJson` mkdir + round trip + no leftover `*.tmp` + pretty output |
| `src/main/services/paths.test.ts` | 5 | every path derived from `app.getPath("userData")`, read exactly once, all stores under `config/`, nothing created on disk |
| `src/main/events.test.ts` | 5 | delivery order, unsubscribe (idempotent), a throwing listener does not stop the others, `emit` helper, no replay |

## Harness notes

- `paths.ts` calls `app.getPath("userData")` while the module is imported
  (`Layer.succeed(AppPaths, (() => ...)())`). Every store test that only needs the
  `AppPaths` **tag** therefore has to `vi.mock("electron", ...)`, even though it
  never builds `AppPathsLive`. After the rewrite this should be a factory
  (`createPaths(app)`) so a test can inject a base path.
- `paths.test.ts` is the only file that needs the *value*: its `vi.mock` factory
  creates the temp directory with an async dynamic import and records the
  `getPath` calls in a `vi.hoisted` array. A `vi.fn()` created inside the factory
  is **not** the same instance the test sees through `import { app } from
  "electron"`, so assert on the hoisted array instead.
- Every mutation test drives one `Effect.gen` per `run()` call: `Effect.provide`
  builds the layer graph per call, so each `run()` is a fresh store instance.
  Two `run()` calls = "reopen from the same directory".
- `tool-data.test.ts` fakes `CoreRegistry` (`Layer.succeed`) but uses the real
  `SettingsLive` over the temp directory, so `activeCoreId` selects the core whose
  `item_index.json` is used for depot names.
- `settings`, `workspace`, `copilot-setup`, `tool-data` and `json-store` start with
  a file-level `/* oxlint-disable effecttsgo/unstable-api-usage */`, matching the
  existing test harnesses (`core-installer.test.ts`) and the `.oxlintrc.json`
  override list for the corresponding source files.

## Bugs found and fixed

1. **A partial settings file silently reset every setting.**
   Symptom: `config/settings.json` missing one required key (e.g. written before a
   newer setting existed, or truncated by an older build) loaded as
   `DEFAULT_SETTINGS`; theme, locale, `adbPath`, client type and the tray switch
   were all lost. Cause: `readJson(paths.settingsFile, AppSettingsSchema, ...)`
   strictly decodes, so a missing required key fails the whole decode and the
   fallback is returned; the `{ ...DEFAULT_SETTINGS, ...value }` merge after it
   could never see a partial object (it was dead code). Fix: read the file as
   `unknown`, merge it over `DEFAULT_SETTINGS`, then decode the merged object;
   a value that is still invalid falls back to the defaults exactly as before.
   Tests: "merges a partial file over the defaults instead of discarding it" and
   "keeps the stored settings when the file lacks a newer setting".

2. **A corrupt `recruitment.json` threw a raw `SyntaxError` instead of the
   user-visible message and was not cacheable/reportable in Chinese.**
   Symptom: opening the public recruitment calculator with a broken core threw
   `SyntaxError: Expected property name ...` instead of
   `无法读取公开招募数据`. Cause: the read used `Effect.promise`, whose rejection
   becomes a *defect*, so the following `Effect.mapError(...)` never ran. Fix:
   `Effect.tryPromise({ try, catch: (cause) => maaxError("无法读取公开招募数据", cause) })`.
   Test: "reports an unreadable recruitment file instead of throwing".

Both are one-line-ish fixes inside files this area owns a test for; nothing else
was changed.

## Easy to break during the rewrite

**Settings**
- Order inside `update`: read → merge patch → delete `activeCoreId` on `null` →
  validate → set state → persist → `emit({ _tag: "settings-updated" })`. The event
  must come **after** the file is written: the test reads the file synchronously
  inside the listener. An emit first makes the window reload a stale file.
- `activeCoreId: null` must **delete** the key, not store `null` (the schema has no
  null branch; storing it would make the file undecodable).
- Read-modify-write must stay synchronous with no `await` between the state read
  and the state write.

**Workspace**
- `getPlans` sorts by `createdAt` ascending at read time (`sortPlans`); the stored
  array is in insertion order. `removePlan` and `removeDevice` return the **same
  sorted order**, `addPlan` returns the plan it was given (not the sorted list).
- `removePlan` reassigns the affected device's `activePlanId` to the **oldest
  remaining plan of that device**, and clears the field when none is left.
- `ensureActivePlan` cascade: return the current active plan → else adopt the
  oldest plan of the device (and persist the pointer) → else create a `Default`
  plan with `createDefaultPlanTasks()` and persist both plan and pointer.
- `updateDevice` trims `name`/`address` and keeps the previous value when the
  trimmed name is empty; missing ids fail with exactly `设备不存在` /
  `任务计划不存在` (visible text asserted by tests).
- Every mutation persists the whole workspace through `writeJson` (temp + rename).

**Run history**
- Append is newest-first and **dedupes by id**, moving the replaced entry to the
  front (`[entry, ...current.filter(id !== entry.id)].slice(0, 500)`).
- Persisted list is `KEEP = 500`; `result.entries` is `SHOWN = 100`, but
  `result.stats` always aggregates **all** stored entries.
- Writes go through one promise chain so two quick completions cannot interleave;
  a failed write only `console.warn`s and must not reject the caller.
- Entry order in the file equals the in-memory order; reopening keeps it.

**Schedules**
- `save` runs `normalizeSchedule` first (rejects with `计划时间设置无效`), then
  **replaces** the entry of that device (moving it to the end of the array) while
  keeping `lastTriggeredAt`/`lastStatus`/`lastMessage` from the stored entry — the
  renderer never owns those three fields.
- `markTriggered` only touches the matching device and writes `lastMessage`
  through (so `undefined` clears it).
- `scheduleDue` must stay consistent with `shared/schedule.ts`: a saved
  enabled 09:00 schedule is due at 09:30 and is suppressed once
  `markTriggered` recorded that moment.

**Copilot setup**
- Every mutation runs under a single-permit semaphore ("an auto-retire can race a
  user toggle"). The rewrite needs an explicit queue or an equivalent
  read-modify-write that cannot interleave.
- `updateOptions` clamps: `loopTimes < 1` or non-finite → 1,
  `formationIndex < 0` or non-finite → 0, `supportUnitUsage` outside `[0,1,2,3]`
  → 0.
- Load path: `DEFAULT_COPILOT_SETUP.options` merged under the stored options, and
  `mergeCopilotItems([], loaded.items)` folds the retired `isRaid`/`enabled` pair
  and merges one assignment saved once per difficulty into a single row.
- `setItems` copies the incoming array (a later `push` on the caller's array must
  not reach the store). `get` returns the internal objects by reference — do not
  "fix" that into a deep clone; the IPC boundary already clones.

**Tool data**
- `apply` **merges inside the store update** (`previous` spread + the kind being
  replaced) so callbacks from two devices cannot clobber each other, then persists
  the whole state and returns the merged per-device snapshot.
- Unknown callback names and unparseable payloads return `undefined` *without*
  writing (an empty `OperBoxInfo` details object does produce an empty snapshot —
  pinned by the parser, not by this store).
- Depot names come from the **active core** (`settings.activeCoreId`, else the first
  ready core) `resource/item_index.json`; unknown ids render as `#<id>` with group
  `UNKNOWN`.
- Recruitment: tag list from the `tags` map keys (falling back to the union of the
  operators' tags), `nameEn` from `battle_data.json` else the Chinese name, rarity
  clamped to `>= 1`, entries without id+name dropped. Errors are
  `当前核心缺少 recruitment.json，无法计算公开招募` and, for an unreadable file,
  `无法读取公开招募数据`.

**JSON store**
- `readJson` never fails: missing file, unreadable file, invalid JSON and schema
  mismatch all return the fallback.
- `writeJson` creates the parent directory, writes `<path>.<pid>.tmp` and renames
  it, so no temp file may survive. Output is `JSON.stringify(value, null, 2)`.
- Both failures are swallowed (`Effect.orElseSucceed`); tests do not pin that, but
  the rewrite should keep "persistence errors do not break the UI".

**Paths / events**
- `AppPaths` reads `app.getPath("userData")` **once** and derives every path from
  it; it creates no directory (the stores do).
- `EventBus.emit` delivers synchronously to every listener in subscription order,
  catches a throwing listener with `console.error`, and has no replay;
  `on` returns an idempotent unsubscribe.

## Known rough edges, left alone

- `workspace.addDevice` falls back to the **untrimmed** `draft.address` when the
  name is blank, so an address with stray spaces becomes the device name. Cosmetic;
  the address field itself is trimmed.
- `copilot-setup` `get` hands out the live `items` array; only `setItems` copies.
  Harmless over IPC, pinned only for the input side.
- `workspace`/`settings`/`copilot-setup` swallow persistence errors
  (`orElseSucceed`), so a full disk leaves memory ahead of the file with no log.

## Not covered, and why

- **Concurrency**: the copilot semaphore and `Ref.modify` atomicity are asserted
  only sequentially. Forcing an interleave needs fake timers inside the store or
  injected I/O; the rewrite's job is to keep read-modify-write synchronous.
- **Persistence failure paths** (`console.warn` on a failed history/schedule write,
  silent failures elsewhere): needs an fs failure injection point that does not
  exist yet.
- **Caches**: the recruitment cache (keyed by root + mtimes) and the depot item
  index cache are not asserted; each test builds a fresh graph, so they are only
  observable inside a single graph and their effect is timing, not output.
- **`KEEP` boundary details** beyond "600 in → 500 out"; the exact 500/501 edge is
  not asserted.
- **`RunHistory` ordering under concurrent `add` calls**: only the serialized
  chain is exercised.
---

# Phase 3: converted to plain TypeScript (current shape)

Status: **done for this area.** All six modules are plain factories now; no
`effect` import remains in them or their tests. The tree does not compile
end-to-end until phase 4 rewires `application.ts` / `runtime.ts` / `ipc.ts`
(the Layer/Context.Service exports listed below are gone on purpose).

## Exports per module

Every factory takes one `deps` object. `readJson` / `readJsonFile` load a file
during construction, so **all six factories are `async`** and return a Promise of
the API object. Reads of in-memory state are synchronous methods; anything that
touches the disk (or a core file) returns a Promise and throws `MaaxError` on a
typed failure.

| Module | Factory | Sync methods | Async (persist / I/O) |
| --- | --- | --- | --- |
| `settings.ts` | `createSettings({ paths, bus }): Promise<SettingsApi>` | `get()` | `update(patch)` (throws `设置内容无效`) |
| `workspace.ts` | `createWorkspace({ paths }): Promise<WorkspaceApi>` | `getDevices()`, `getPlans()`, `getPlan(id)` | `addDevice`, `updateDevice`, `removeDevice`, `addPlan`, `savePlan`, `removePlan`, `setActivePlan`, `markConnected`, `ensureActivePlan` |
| `run-history.ts` | `createRunHistory({ paths }): Promise<RunHistoryApi>` | `result()` | `add(entry)`, `clear()` |
| `schedules.ts` | `createScheduleStore({ paths }): Promise<ScheduleStoreApi>` | `list()` | `save(schedule)` (throws `计划时间设置无效`), `markTriggered`, `remove` |
| `copilot-setup.ts` | `createCopilotSetup({ paths }): Promise<CopilotSetupApi>` | `get()` | `updateOptions`, `setItems`, `patchItems`, `reset` |
| `tool-data.ts` | `createToolData({ paths, registry, settings }): Promise<ToolDataApi>` | `state()` | `recruitment(core)`, `apply(deviceId, what, details)`, `clear(deviceId)` |

- `paths` is the `AppPathInfo` from `services/paths.ts` (`createPaths(userData)`).
- `bus` is the `EventBus` from `main/events.ts` (`createEventBus()`).
- `settings` is a `SettingsApi` (tool data reads `get()`, which is now sync).
- `registry` is a **structural** `CoreLookup = { list(): ReadonlyArray<CoreInfo> }`,
  the only method `tool-data` uses. It is declared in `tool-data.ts` rather than
  imported from `core-registry.ts` so this module does not depend on the
  catalogs area's not-yet-converted `CoreRegistryApi`; the converted registry
  (sync `list`/`get`) satisfies it as-is.
- `Ref` state became closure variables (`current` / `entries` / `schedules`);
  no read-modify-write has an `await` between reading and assigning.
- Removed exports (phase 4 must not import them): `Settings`, `SettingsLive`,
  `Workspace`, `WorkspaceLive`, `RunHistory`, `RunHistoryLive`,
  `ScheduleStore`, `ScheduleStoreLive`, `CopilotSetupStore`,
  `CopilotSetupLive`, `ToolData`, `ToolDataLive`.
- `copilot-setup`'s methods used to declare `MaaxError` in their error channel
  although they could not fail; they now have no error type. The clamping and
  the reset copy behave the same.
- `settings`, `workspace` and `copilot-setup` keep the old best-effort
  `mkdir(configDir)` at construction (the stores used to do it while the layer
  was built). It is a `.catch(() => undefined)`; nothing reads `configDir`
  itself, and `writeJson` creates parents anyway.

## Invariants preserved (each one is pinned by the phase-1 tests, unchanged)

**Settings** - `update` read -> merge patch -> delete `activeCoreId` on an
explicit null -> validate -> assign -> `await` the write ->
`bus.emit({ _tag: "settings-updated" })`. The event is still emitted *after* the
file is written (a test reads the file synchronously inside the listener),
`null` is still deleted rather than stored, and a partial file is still merged
over `DEFAULT_SETTINGS` before validation.

**Workspace** - `getPlans()` sorts by `createdAt` at read time; `removePlan`
repoints the device's `activePlanId` to the oldest remaining plan of that device
(`undefined` when none is left) and returns the same sorted order; `addPlan`
returns the plan it was given; `ensureActivePlan` keeps its three-step cascade
(active -> adopt oldest and persist the pointer -> create `Default`); missing ids
still throw exactly `设备不存在` / `任务计划不存在`; `updateDevice` still trims and
keeps the previous name when the trimmed name is empty. The old
`[...createDefaultPlanTasks()] as TaskConfig[]` cast is gone -- `TaskPlan.tasks`
is a readonly array, so the spread assigns.

**Run history** - append is newest-first and dedupes by id to the front;
`KEEP = 500` on write, `SHOWN = 100` in `result().entries`, stats always over
every stored entry; `add`/`clear` return `result()` *after* the write settles
(as the old code re-read the `Ref` after persisting); writes stay on one promise
chain and a failed write only `console.warn`s.

**Schedules** - `save` normalizes first (throwing `计划时间设置无效` with the same
detail), replaces the device's entry at the end of the array, and keeps
`lastTriggeredAt`/`lastStatus`/`lastMessage` from the stored entry.
`markTriggered` still writes `lastMessage` through, so `undefined` clears it.

**Copilot setup** - the single-permit semaphore is a FIFO promise chain
(`exclusive`): each mutation waits for the previous one to settle and a rejected
one cannot poison the queue. Clamping (`loopTimes` >= 1, `formationIndex` >= 0,
`supportUnitUsage` in 0..3), the load-time `mergeCopilotItems` / defaults merge,
`setItems` copying its input, `get()` returning the internal objects by
reference, and `reset()` handing out a fresh `{ ...DEFAULT_COPILOT_SETUP.options }`
are unchanged.

**Tool data** - `apply` merges inside one read-modify-write (spread the previous
snapshot, replace the kind) after any awaited I/O, so two devices cannot clobber
each other; unknown callback names and unparseable payloads return `undefined`
without writing; depot names still come from the active core's
`resource/item_index.json` (`settings.activeCoreId` first, else the first ready
core), unknown ids render as `#<id>`/`UNKNOWN`; the recruitment messages are
still `当前核心缺少 recruitment.json，无法计算公开招募` and
`无法读取公开招募数据` (the second now comes from `try/catch` around the reads,
which keeps a `SyntaxError` from surfacing); both caches (item index by
root+mtime, recruitment by root+stamp) are unchanged.

**Every store** - a missing, unreadable or non-conforming file still falls back
(workspace/schedules/history/copilot/tools) instead of throwing, and every write
still goes through `writeJson` / `writeJsonFile` (temp + rename, no leftover
`*.tmp`). Persistence failures stay non-fatal: `writeJson` logs
`console.error`, the three chained stores log `console.warn` and resolve.

## Reading untrusted JSON without casts

`tool-data.ts` reads four JSON files whose shape is only known at runtime
(`item_index.json`, `recruitment.json`, `battle_data.json`, `tools.json`). The
Effect version asserted shapes with `as Record<string, unknown>` and
`as RecruitmentFile` / `as BattleFile` casts; those are gone. The module now uses
the same reading pattern as `shared/tools.ts`, but without the assertion:

- `parseJson(text): unknown` wraps `JSON.parse` (whose value is `any`) so a parsed
  file enters the module as `unknown`.
- `readProperty(value, key): unknown` returns one property of an object, or
  `undefined` (`Reflect.get` after an `object`/`null` check) -- no index signature
  and no cast.
- `asArray`, `asString`, `asTags` and `asItemEntry` narrow one level at a time.

Two consequences worth knowing:

1. `apply` is now two branches plus a small `merge(deviceId, kind)` helper
   instead of one union variable, which is what removed the
   `parsed as OperBoxSnapshot` / `as DepotSnapshot` narrowings. `merge` is the
   only place that writes `current`, and it has no `await` between the read and
   the write, so the "two devices must not clobber each other" invariant moved
   into it rather than sitting inside a `Ref.modify`.
2. A non-object `tags` value in `recruitment.json` used to be indexed with
   `Object.keys` (a string produced tag names "0", "1", ...); it is now treated
   as absent and the tag list is derived from the operators. Only a corrupt file
   can reach that branch and the new result is the intended one -- the only
   behavior difference in this delivery.

The unused `RecruitmentFile` / `BattleFile` interfaces went with the casts.
`workspace.ts` also lost its pre-existing
`[...createDefaultPlanTasks()] as TaskConfig[]`: `TaskPlan.tasks` is readonly, so
the spread assigns directly. No `any`, no `@ts-ignore` and no cast remains in the
six modules or their tests (grep: ` as [A-Za-z]` and `\bany\b` are both empty).

## Test harness change (assertions untouched)

The `run(effect)` + `Layer.provide(...)` helper in each test file became a local
`open()` that calls the factory with `createPaths(root)`:

    const open = (): Promise<SettingsApi> => createSettings({ paths: createPaths(root), bus: createEventBus() });

- A second `open()` over the same temp directory is still "reopen from disk";
  each `it` keeps the number of opens the old code had (one per former `run()`).
- `vi.mock("electron", ...)` and the local `appPaths(userData)` builder are gone
  from all six files -- `createPaths` takes the temp directory directly, which is
  what the phase-1 notes asked for.
- The `oxlint-disable effecttsgo/unstable-api-usage` header is gone with the
  Node FileSystem layer.
- `tool-data.test.ts` replaces `Layer.succeed(CoreRegistry, {...})` with
  `{ list: () => cores }` (closure over the module-level `cores` so the
  "prefers the configured core" case can swap the list) and the real
  `createSettings` over the temp directory, so `activeCoreId` still selects the
  core whose `item_index.json` names the depot items.
- No assertion was changed or dropped: 82 tests in the six files, the same
  count and the same expectations as phase 1.

## What phase 4 must know

1. `runHistory.result`, `schedules.list`, `toolData.state` and `copilotSetup.get`
   are **methods** now (`history.result()`, `schedules.list()`, ...): call them
   synchronously and drop the `yield*` where the value is only read.
2. `settings.update`, `workspace.savePlan`/`setActivePlan`/`updateDevice`/
   `markConnected`/`ensureActivePlan`, `schedules.save` and
   `toolData.recruitment` **throw `MaaxError`**; there is no `Effect.fail` left to
   `yield*`. The IPC layer must `catch` and pass the error to `describeError`.
3. Construction order in the composition root:
   `createPaths(app.getPath("userData"))` -> `createEventBus()` ->
   `await createSettings(...)` -> core registry ->
   `await createWorkspace/createRunHistory/createScheduleStore/createCopilotSetup`
   -> `await createToolData({ paths, registry, settings })`. `tool-data` needs the
   registry to expose a **synchronous** `list()`.
4. `createSettings` requires `bus` (it is the only store that emits). `bus.emit`
   is synchronous, so the event still reaches listeners before `update` resolves.
5. Nothing here serializes `settings`/`workspace` writes (the copilot queue was
   already there, and the history/schedule/tool chains were); that matches the
   pre-migration behavior. Two concurrent `update` calls still race on the same
   temp file name -- unchanged, and out of scope for this phase.
