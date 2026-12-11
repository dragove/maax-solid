# main-application — characterization tests

Area: `src/main/services/application.ts` (the 2081-line Application service) plus
the wiring it owns in `src/main/runtime.ts`.

Test file: `src/main/services/application.test.ts` — 36 tests, ~0.5 s, no network,
no Electron window, one `mkdtemp` directory per test.

## Harness

The real service graph is built per test, mirroring `src/main/runtime.ts`
(`ApplicationLive.pipe(...)` with the same `provideMerge` order) over a fresh
temp directory. Only these boundaries are replaced:

| Boundary | Replacement |
| --- | --- |
| `electron` | `app` (`getPath/getVersion/getName/getLocale/isPackaged`), `BrowserWindow.getFocusedWindow`, `dialog.showOpenDialog/showSaveDialog`, `Notification.isSupported → false`, `nativeImage` |
| `../core-host-client` | `FakeCoreHostClient`: records every request, answers with a per-op default (`create-session`, `connect` → emits the `Connect` callback, `append-task` → `{taskId: 1000, 1001, …}`, `start`), and lets a test `fire()` callbacks or `exit()` the host |
| `./adb` | `resolveAdbPath`, `discoverAdbDevices`, `probeAdbConnection`, `releaseAdbServer` as controllable fakes |
| `Downloader` | `Layer.succeed` stub that dies if a download is attempted (`core-installer` and `resource-updater` require the service, nothing else) |

`log-export` and every store (`settings`, `workspace`, `run-history`, `schedules`,
`copilot-setup`, `tool-data`, `core-registry`) are the real implementations over
real files, so persistence assertions read the JSON the app wrote.

A "ready core" is a temp directory containing `coreLibraryPath(root)`,
`resource/config.json` and a `MAA-v5.6.0-linux` name, which the registry accepts
without a download.

`run()` is the single Effect-aware helper; `failure()` resolves with the typed
`MaaxError` a user would see. Everything else asserts on returned values, the
collected `EventBus` events, or the files on disk.

## What the tests pin down

**bootstrap** — payload shape (runtime/app/versions/system/security, settings,
devices, plans, cores, engine, copilot, history, schedules, tools); two calls in a
row return an equal payload; a device added afterwards shows up with its default
plan and matching `activePlanId`.

**devices** — add trims name/address, defaults the name to the address, creates
the device's `Default` plan and persists both; two devices may share a name and
get distinct ids; rename trims and a blank patch keeps the old name (`updateDevice`);
remove deletes the device, its plans and its schedule and emits
`schedules-updated`/`engine-updated`.

**connect** — request order is `create-session` then `connect` (with
`touchMode`/`clientType`/`adbPath`/`address`/`config`), the badge sequence is
`offline → connecting → online`, the engine becomes `{phase:"ready", coreVersion,
sessionCount:1}`, `lastConnectedAt` is persisted, and a second connect is a no-op
that starts no second host. Failure paths assert the user-visible text and that
the badge settles on `error` with `message：detail`: no core
("还没有可用的 MaaCore…"), `resolveAdbPath`/`probeAdbConnection` throwing
("无法执行 ADB，请检查 ADB 路径"), unreachable address ("无法连接设备"),
rejected call id ("连接请求被 MaaCore 拒绝"), and a `ConnectFailed` callback
("连接失败").

**disconnect** — sends `destroy-session`, reports `offline`, releases the host
when it was the last member, and keeps a shared host alive until its last device
leaves (membership tracking); engine returns to `{phase:"idle", sessionCount:0}`.

**screenshot** — the request carries the 60 s budget and the captured resolution
lands on the device view.

**plans** — create fills the default queue (7 tasks, `CloseDown` disabled),
dedupes names ("计划" → "计划 2"), makes the newest plan active and emits
`plans-updated` + `device-updated`; duplicate copies types with fresh task ids
and the " copy"/" copy 2" names; rename trims and refuses a blank name; save and
remove update both the in-memory list and `workspace.json`; `setActivePlan`
reports the device; `exportPlan` writes `{version,name,tasks}` and a cancelled
dialog returns `null` without writing.

**runs** — `startRun` appends one core task per *enabled* plan task in plan order
(`append-task` ×N then `start`), maps each returned `taskId` back to its
`configId`, and broadcasts `preparing` then `running`; a validation failure
("没有启用的任务…", "任务「Copilot」缺少必备设置：本地作业文件",
"任务计划不存在", "设备未连接") emits **no** `run-updated` and sends no
`append-task`. Callbacks `10001/10002/10000` project onto the task list and the
device status; `queue-finished` (msg 3) records history **exactly once**
(one `history-updated` event + one `history.json` entry) and a late
`run-stopped` (msg 4) must not add a second entry. `stopRun` sends `stop`,
turns every pending/running task into `stopped`, leaves the device `online` and
records one stopped entry; `stopRun` with no run says "当前没有运行中的任务".
Host exit fails the run with the exit reason, marks unfinished tasks failed,
emits the "MaaCore 已退出" error toast, leaves the device in the retry state
(`connecting` + `lastError`) and reports `phase:"crashed"`.

**copilot** — a checked normal assignment becomes one `Copilot` task whose
`append-task` params carry `copilot_list: [{id:0, filename, is_raid:false}]`,
`formation:true`, `loop_times:1`, `support_unit_usage:0`; the run has no
`planId`. Refusals keep their exact wording: "请先添加作业", "没有选中的作业"
(+ detail), "同一批作业不能混合普通关卡、保全派驻和悖论模拟" (+ detail),
"这份作业已不在列表中", "单作业模式只支持普通关卡作业". `importCopilotFile`
copies the picked JSON into `copilot/`, never overwrites (`作业-1-7` →
`作业-1-7-2`), rejects invalid JSON with the source path as detail, and returns
`null` when the dialog is cancelled.

**shutdown** — stops every started host and calls `releaseAdbServer` once; two
calls with nothing started resolve without throwing.

## Bugs found

**The crash phase of the engine is thrown away when a run was active.**
Symptom: after MaaCore crashes during a run, the engine badge in the shell keeps
showing "空闲/idle" instead of "已中断/crashed" (`enginePhaseKey` renders
`engine.crashed` for that phase). Cause: `handleHostExit` set
`engine = { ...engine, phase: "crashed" }`, but the per-device loop calls
`finishRun` → `emitEngine()` → `engine = computeEngine()`, and with the host
already removed from `hosts` that recomputation yields `{phase:"idle"}`; the
final `bus.emit({_tag:"engine-updated", engine})` therefore broadcast `idle`.
Fix (in `src/main/services/application.ts`, ~4 lines): re-apply the crash state
right before that emit so both crash paths (with and without an active run)
report `crashed`. The same pattern was audited elsewhere: every other
`engine = {...}` assignment near an `engine-updated` emit has no
`emitEngine()` between the assignment and the emit, so no other site can clobber
a deliberate phase.

## Invariants the rewrite must not lose

1. **One task per enabled plan task, in plan order, before `start`.** The task ids
   MaaCore returns are the only key that ties a callback back to a plan task
   (`taskConfigIds`); the rewrite must keep that map or callbacks will update the
   wrong row.
2. **A failed start broadcasts a terminal run.** `preparing` is emitted before the
   appends; if any step fails, `launchTasks` must project `failed` (with the
   user-facing message) or the UI keeps offering Stop for a queue the core never
   accepted. Validation errors must stay *before* the first emit.
3. **History is written once per terminal run.** Terminal snapshots are reachable
   from several paths (queue-finished, stop, host exit, start failure); the
   `recorded` flag plus `RunHistory.add`'s id dedupe must both survive. The write
   is fire-and-forget: it must not turn a completed run into an error, and it must
   still emit `history-updated` exactly once.
4. **Every connect failure settles the badge.** No path may leave the device in
   `connecting`; the `error`/`lastError` pair is built as
   `message：detail` and the waiter/generation guard decides who owns the state.
5. **Host membership drives host lifetime.** A shared host survives until its last
   device disconnects; `releaseHostIfIdle` is fire-and-forget (`void stopHost`),
   so a rewrite must not `await` it inside an event path or the engine event order
   changes.
6. **Event order on connect**: `device-updated(connecting)` → `engine-updated(starting)`
   → `cores-updated` → `engine-updated(ready)` → `device-updated(online)`.
   Assertions rely on the last `device-updated`/ `engine-updated` of an action.
7. **Error wording** (Chinese, user-visible) is part of the contract: the strings in
   the tests above, including the `：` joiner between message and detail.
8. **Fire-and-forget boundaries are not tests' fault.** `recordRun`,
   `applyCopilotOutcome`, `toolData.apply`, `prts.like` and the reconnect timer
   run outside the current effect (`void Effect.runPromise(...)`). Replacing them
   with `await` would change ordering; replacing them with plain calls that throw
   would crash a callback.

## Not covered, and why

- **Connect timeout / waiter replacement / reconnect backoff** (`waitForConnect`
  60 s, `RECONNECT_DELAYS_MS` 1/3/8 s, generation guard). Needs fake timers around
  a promise the core never answers; the first retry transition is only observed
  indirectly (device ends as `connecting` after a crash). Worth adding once the
  scheduler is plain timers.
- **The background scheduler** (`setInterval(checkSchedules, 20_000)`,
  `setTimeout(…, 8_000)`, `runDueSchedules`): it is private and time-driven.
  `saveSchedule`/`remove` and `markTriggered` are covered by
  `schedule.test.ts`/`schedules.test.ts`; only the application-level trigger loop
  is untested.
- **`resolveCopilot` / `searchCopilot` / `readCopilotDetail` / `copilotSet*` /
  `operatorAvatars`** are direct passthroughs to `PrtsLibrary` /
  `OperatorLibrary` (covered by `prts.test.ts`, `operator-catalog.test.ts`). They
  need network or a real resource tree otherwise. The rewrite must keep the
  delegation (no second implementation).
- **Notifications** (`notifyRunFinished`): `Notification.isSupported()` is false in
  the harness; the copy is locale-dependent and has no other observable effect.
- **Copy/repair/move core, resource update/rollback, downloadCore, checkCoreUpdate,
  updateSettings, startTool, clearHistory, discoverDevices, stageCatalog,
  recruitmentData**: thin wrappers or other areas' modules
  (`core-installer.test.ts`, `resource-updater.test.ts`, `core-registry.test.ts`,
  `stage-catalog.test.ts`). `launchTasks` reuse by `startTool` is structurally the
  same path as `startRun`.
- **The copilot auto-retire on completion** (`applyCopilotOutcome` →
  `patchItems`): the callback path is covered, the persisted unchecking is not;
  it needs a 20003 `CopilotListLoadTaskFileSuccess` sequence.


---

# Phase 4a — the application service is plain TypeScript (current shape)

Status: `src/main/services/application.ts` and `src/main/services/plan-file.ts` are
plain TypeScript; no `effect` import remains in them or in their tests. The tree
does not compile end-to-end until phase 4b rewires `ipc.ts` / `index.ts` and
deletes `runtime.ts` (their imports of `Application` / `ApplicationLive` are gone
on purpose).

## Exports

| File | Export | Shape |
| --- | --- | --- |
| `services/application.ts` | `createApplication(deps)` | **async** → `Promise<ApplicationApi>`. Nothing is awaited before the API is returned: construction only mirrors settings/devices/plans and starts the scheduler timers. |
| | `ApplicationDeps` | the 14 services it drives |
| | `ApplicationApi` | the same 56 member names, now methods |
| `services/plan-file.ts` | `decodePlanFile(raw)` | **async** → `Promise<PlanFile>`, rejects with `maaxError("计划文件格式无效")` |

Removed exports (phase 4b must not import them): `Application` (the
`Context.Service` tag) and `ApplicationLive`.

`application.ts` still imports `electron` (`app`, `BrowserWindow`, `dialog`,
`Notification`) — it *is* the Electron edge — and builds the `LogExportDialogs`
adapter `log-export` needs.

## The deps object

```ts
export interface ApplicationDeps {
  readonly paths: AppPathInfo;
  readonly bus: EventBus;
  readonly settings: SettingsApi;
  readonly registry: CoreRegistryApi;
  readonly installer: CoreInstallerApi;
  readonly workspace: WorkspaceApi;
  readonly history: RunHistoryApi;
  readonly schedules: ScheduleStoreApi;
  readonly copilotSetup: CopilotSetupApi;
  readonly toolData: ToolDataApi;
  readonly resourceUpdater: ResourceUpdaterApi;
  readonly prts: PrtsLibraryApi;
  readonly operators: OperatorLibraryApi;
  readonly stages: StageCatalogApi;
}
```

Exactly the old `ApplicationLive` requirement list, so nothing new has to be
threaded through. `downloader`, `host` (installer) and `images` (operator library)
are **not** part of it: `application.ts` never calls them, and the composition
root passes them to `createCoreInstaller` / `createOperatorLibrary` where they
belong. The `log-export` pickers (`LogExportDialogs`) are not a dep either — the
application layer builds them from `dialog`, next to the four other dialog call
sites, so the focused-window rule lives in one file.

## Sync vs async API (56 members, unchanged names)

Synchronous — in-memory reads that cannot fail:
`bootstrap()`, `getDevices()`, `getPlans()`, `runHistory()`, `operatorAvatars(ids)`.

Everything else returns a `Promise` and rejects with a `MaaxError`:
`updateSettings, addCore, removeCore, refreshCores, downloadCore, checkCoreUpdate,
repairCore, moveCore, setActiveCore, discoverDevices, addDevice, updateDevice,
removeDevice, connectDevice, disconnectDevice, screenshotDevice, stageCatalog,
savePlan, removePlan, createPlan, duplicatePlan, renamePlan, importPlan, exportPlan,
setActivePlan, importCopilotFile, pickVideoFile, resolveCopilot, readCopilotDetail,
searchCopilot, copilotSetSearch, copilotSetItems, copilotLevels, copilotOperators,
roguelikeOperators, updateCopilotOptions, setCopilotItems, startCopilot, startRun,
stopRun, clearHistory, saveSchedule, recruitmentData, startTool, exportLogs,
exportDiagnostics, resourceStatus, checkResourceUpdate, updateResource,
rollbackResource, shutdown`.

`bootstrap` was an `Effect` although it only reads the stores; an async IPC handler
can simply `return app.bootstrap()`.

## Conversion

53 `Effect.gen` blocks and 215 `yield*` are gone (`grep` now reports 0 of each,
and no `Effect.` at all in the file). The mechanical pieces:

- `yield* Effect.fail(maaxError(m))` → `throw maaxError(m)` (48 sites; the
  `Effect.fail` wrapper `contracts.md` added in phase 2 went with the generator).
- `Effect.tryPromise({ try, catch: (cause) => maaxError(m, cause) })` →
  `await toMaax(promise, m)`, one 6-line helper at module scope. Three sites keep
  an explicit `try/catch` because their message or side effects depend on the
  cause: `ensureHost` (deletes and kills the half-started host, broadcasts
  `crashed`), the `connect` request (cancels the connect waiter) and one
  `append-task` (`任务「…」参数被拒绝` from `cause.message`).
- `Effect.tapError(f)` → `try { … } catch (e) { f(e); throw e; }` in
  `connectDevice` (settles the badge), `launchTasks` (projects the failed run),
  `updateResource` / `rollbackResource` (failed progress + toast) and
  `repairCore` / `moveCore` (toast, plus the move-back for `moveCore`).
- `Effect.sync`, `Effect.void`, `Effect.promise`, `Effect.tap` → the value or a
  plain `await`; `Effect.ignore` → `.catch(() => undefined)`.
- The state was already closure variables and maps; `Ref`, `Layer` and
  `Context.Service` are simply gone.
- `decodePlanFile` is awaited in `importPlan`; `plan-file.test.ts` lost its
  `Effect.runPromise` wrapper (same four tests, plus one that pins the
  `计划文件格式无效` message).

Helpers added at module scope, all pure: `toMaax`, `errorText` (`message：detail`),
`errorMessage` (message only, for the status/toast fields that never carried the
detail), `errnoCode` (the EXDEV check in `moveCore`, no cast), `openDialog` /
`saveDialog` (the focused-window rule, shared by the four pickers and
`logExportDialogs`).

## Fire-and-forget boundaries kept un-awaited

`recordRun` → `void history.add(entry).then(emit history-updated).catch(() => undefined)`,
`applyCopilotOutcome` → `void copilotSetup.patchItems(…)`, the `SubTaskExtraInfo`
`toolData.apply(…)`, `prts.like(…)`, the reconnect timer's
`connectDevice(deviceId, { retry: true })` and `checkSchedules` →
`void runDueSchedules()`. Awaiting any of them changes the event order (or makes a
native callback wait on the disk), so they stay `void` + `.catch`.

## Behavior pinned while converting

1. **`removePlan` keeps its double refresh.** `workspace.removePlan` returns the
   sorted list, and the application then runs `refreshLocalState()` and re-emits a
   `device-updated` per *previously known* device id — that order is what the tests
   read.
2. **`bootstrap` now shares `refreshLocalState`.** It used to reload settings,
   devices and plans inline and skip `setWindowBehavior`; the shared helper also
   mirrors them. `setWindowBehavior` only calls the shell sync when a value
   changed, and every value it sees here was already mirrored at construction or
   by `updateSettings`, so nothing observable changes.
3. **A throwing `resolveAdbPath` now settles the connect badge.** It used to be
   `Effect.promise`, i.e. a *defect*, which `Effect.tapError` cannot see: the
   device stayed `connecting` until the 60 s waiter timed out. With plain `async`
   the rejection lands in `connectDevice`'s `catch`, so the badge becomes `error`
   with the raw message. Invariant 4 above now holds for every failure, not only
   the typed ones.
4. **`errorText` keeps the old join.** The `message：detail` text is byte-identical
   for `MaaxError`s (all assertions in the tests); a non-`MaaxError` cause now
   settles a badge instead of escaping as a defect and contributes
   `error.message`.
5. **`toMaax` reuses `describeCause`.** For an `Error` cause the `detail` is
   identical to the old `cause.message`; for a non-Error cause `describeCause`
   prefers `JSON.stringify` where the old code interpolated `String(cause)`. Only
   `detail` text on paths no test reaches differs.
6. **`getConnectedDevice` returns `{ host, sessionId }`** instead of the old
   `{ profile, state, host }` plus `state.sessionId!`: the two call sites only
   needed the session id, and the non-null assertions are gone.
7. **Nothing is interrupted at shutdown.** The old `runtime.dispose()` interrupted
   in-flight fibres; `shutdown()` only sets `shuttingDown`, clears the scheduler and
   reconnect timers, stops every host and releases the ADB server. A connect in
   flight at teardown rejects through its stopped host and runs
   `settleConnectFailure` on a device nobody is rendering; the fire-and-forget
   writes above still only `.catch`.

## What phase 4b has to do

1. **Delete `src/main/runtime.ts`** and build the graph in `index.ts` in this
   order (everything is awaited except the three sync factories):
   `createPaths(app.getPath("userData"))` → `createEventBus()` →
   `await createSettings({ paths, bus })` → `await createCoreRegistry({ paths })` →
   `createDownloader()` →
   `await createCoreInstaller({ paths, registry, settings, bus, downloader, host })` →
   `await createWorkspace` → `await createRunHistory` →
   `await createScheduleStore` → `await createCopilotSetup` →
   `await createToolData({ paths, registry, settings })` →
   `await createResourceUpdater({ paths, downloader })` →
   `createPrtsLibrary({ paths })` → `createOperatorLibrary({ settings, registry, images })` →
   `createStageCatalogService({ settings })` →
   `await createApplication({ …the 14 services })`.
   `logExportDialogs` is built inside `application.ts`; the other two Electron
   adapters (`coreInstallerHost`, `operatorImages`) are in
   `notes/main-catalogs.md`.
2. **`ipc.ts`**: the `run(effect)` helper and every Effect type are gone. Each
   handler becomes `const value = await app.<method>(…)` (or a bare
   `return app.bootstrap()`) with the same `try/catch → describeError` envelope.
   Nothing may import the removed `Application` tag.
3. **`index.ts`**: `Application` → `await createApplication(…)`, registered after
   the window exists (the scheduler starts when the app object is built);
   `runtime.dispose()` in the quit path becomes `await app.shutdown()` in the same
   place the old dispose ran.
4. **`ipc.test.ts`**: `makeApp()` still returns `Effect`s for every method; it must
   return the new shapes (`async () => …` for the Promise methods, `() => …` for the
   five sync ones) and its `EventBus` tag import becomes `createEventBus`.
5. Nothing else imports `application.ts`; `plan-file.ts` has no other consumer.

## Verification (this phase)

```
pnpm exec vitest run src/main/services/application.test.ts src/main/services/plan-file.test.ts
  → 2 files, 40 tests green (36 application, 4 plan-file)
pnpm exec oxlint src/main/services/application.ts src/main/services/application.test.ts \
  src/main/services/plan-file.ts src/main/services/plan-file.test.ts
  → no finding in those four files
pnpm exec oxfmt --check <the same four files> → clean
```

`oxlint` (type-aware) still reports errors in `ipc.ts`, `ipc.test.ts`, `index.ts`
and `runtime.ts`: they are phase 4b's, and the tree is expected to be red there
until it lands. `pnpm typecheck` / `pnpm build` were not run (phase rule).

Test harness after the conversion: no `ManagedRuntime`, no `Layer`, no `run()`
helper. `beforeEach` builds the real services over one `mkdtemp` directory and
awaits `createApplication`; `failure(promise)` is the `MaaxError`-or-throw helper
(the same shape the phase-3 tests use); `electron`, `../core-host-client` and
`./adb` are still mocked, `nativeImage` no longer is. Test count and expectations
are unchanged: 36 tests.

## UI-facing notes for phase 4b's shell work

- `connectDevice` returns the settled `DeviceView`; every failure leaves the badge
  in `error`/`lastError` and the promise rejects with the same text.
- The engine phase after a core-host exit is still `crashed` (the phase-1 bug fix is
  the assignment after the per-device loop in `handleHostExit`; do not move it).
- History is written once per terminal run; `history-updated` is emitted from the
  fire-and-forget write, so a renderer that awaits `startRun`/`stopRun` sees it
  after the `run-updated` event, exactly as before.
