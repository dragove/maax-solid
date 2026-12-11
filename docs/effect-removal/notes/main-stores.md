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
