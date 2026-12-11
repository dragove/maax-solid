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
