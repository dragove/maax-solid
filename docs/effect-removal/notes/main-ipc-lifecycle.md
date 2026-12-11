# main-ipc-lifecycle — phase 4b: composition root, IPC, shutdown

Area: `src/main/ipc.ts`, `src/main/ipc.test.ts`, `src/main/index.ts`, and the
deleted `src/main/runtime.ts`. This is the last main-process step of the Effect
removal: after it, no file under `src/` imports `effect` or `@effect/*`.

```
git grep -n 'from "effect\|from "@effect' src   ->  nothing
```

## Files

| File | Change |
| --- | --- |
| `src/main/runtime.ts` | **deleted** (was `ManagedRuntime` + 22 `provideMerge`) |
| `src/main/index.ts` | holds the composition root, the two Electron adapters and the new `shutdown` |
| `src/main/ipc.ts` | `registerIpcHandlers(application, getMainWindow, bus)`; no `effect` |
| `src/main/ipc.test.ts` | plain fake `ApplicationApi` + fake bus, 86 tests unchanged |

## The composition root (exact order)

`createServices()` in `src/main/index.ts` is called exactly once, inside
`app.whenReady()`, where `makeRuntime()` used to be — after `primeAdbServer()`
and the AppUserModelID switch, before `registerIpcHandlers` and `createWindow`.

```ts
const paths = createPaths(app.getPath("userData"));                     // sync
const bus = createEventBus();                                           // sync
const settings = await createSettings({ paths, bus });
const registry = await createCoreRegistry({ paths });
const downloader = createDownloader();                                  // sync
const installer = await createCoreInstaller({
  paths, registry, settings, bus, downloader, host: coreInstallerHost,
});
const workspace = await createWorkspace({ paths });
const history = await createRunHistory({ paths });
const schedules = await createScheduleStore({ paths });
const copilotSetup = await createCopilotSetup({ paths });
const toolData = await createToolData({ paths, registry, settings });
const resourceUpdater = await createResourceUpdater({ paths, downloader });
const prts = createPrtsLibrary({ paths });                              // sync
const operators = createOperatorLibrary({ settings, registry, images: operatorImages }); // sync
const stages = createStageCatalogService({ settings });                  // sync
const application = await createApplication({
  paths, bus, settings, registry, installer, workspace, history, schedules,
  copilotSetup, toolData, resourceUpdater, prts, operators, stages,
});
return { application, bus };
```

The four synchronous factories are called without `await`; the phase-3 notes
allow either, and this keeps the async-looking calls limited to the ones that
actually read a file.

Shared dependencies are built **once** and passed to every consumer: `paths`,
`bus`, `settings`, `registry`, `downloader`. The old `provideMerge` graph built
several of them twice (each memoised layer, so harmless, but the graph looked
like more services than there are); now the argument list is the truth.

### Electron adapters (module scope in `index.ts`)

```ts
const coreInstallerHost: CoreInstallerHost = {
  isPackaged: app.isPackaged,
  showMessageBox: async (options) => {
    const window = BrowserWindow.getFocusedWindow();
    return window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options);
  },
};

const operatorImages: OperatorImageSource = {
  avatar: (path) => {
    const image = nativeImage.createFromPath(path);
    return image.isEmpty() ? undefined : image.resize({ width: 40, height: 40 }).toDataURL();
  },
};
```

These are the only `electron` capabilities the services take as data; the
`LogExportDialogs` adapter lives in `services/application.ts` next to the four
other dialog call sites. `app.isPackaged` is read once at module load (it is a
constant per run and `index.ts` already reads it for `isDevelopment`).

## `ipc.ts`

```ts
export function registerIpcHandlers(
  application: ApplicationApi,
  getMainWindow: () => BrowserWindow | null,
  bus: EventBus,
): void
```

- One helper, `envelope(call)`, replaces `run(effect)`:
  `{ ok: true, value: await call() }` / `{ ok: false, error: describeError(cause) }`.
- **Decode stays outside the envelope.** Every case does
  `const { … } = decode(SomeSchema, payload)` and *then* calls `envelope`, so a
  bad payload still rejects the IPC promise with the ArkType message instead of
  becoming an `ok: false` result (invariant 1 in `ipc-and-bridge.md`).
- `bootstrap` keeps `bootTrace("bootstrap-start"/"bootstrap-end")` around the
  `await`.
- Other than losing the `Application`/`EventBus` tag lookups, every case is the
  same expression as before: same decoded values, same argument order,
  `discoverDevices(adbPath ?? "")`, cancel-is-success for `pickAndAddCore`, the
  `UnknownCommand` default.
- Window actions, `is-maximized`, and the per-window `maax:window-state` push are
  untouched.
- The event fan-out is now a **synchronous** `bus.on(...)` at the end of
  registration (it used to be a floating `runtime.runPromise`). The forwarder
  therefore exists before `registerIpcHandlers` returns, and an event emitted
  during boot can no longer be dropped; the `.catch(console.error)` wrapper and
  the "Failed to subscribe to application events" message are gone with it.

### One signature deviation, and why

The phase-4b brief said `registerIpcHandlers(application, getMainWindow)`, but
the event fan-out needs the bus and the file's 86 tests include the forwarding
assertion ("forwards application events to every live window"). `ApplicationApi`
deliberately has no `subscribe`: its 56 members are the renderer's commands, and
adding an event source to it would put a bus in the IPC surface. So the bus is a
third parameter — one call site in `index.ts`, one subscription, forwarding
stays next to the channels it sends on. The alternative (export a separate
`forwardApplicationEvents(bus)` and call it from `index.ts`) keeps the literal
two-argument signature but splits registration into two calls that must not
diverge. Say the word and it is a two-line change.

## Shutdown and quit

`runtime.dispose()` is gone; `application.shutdown()` was already the whole
teardown (phase 4a):

```ts
async function shutdown(): Promise<void> {
  if (quitting) return;
  quitting = true;
  try {
    await services?.application.shutdown();
  } catch (error) {
    console.error("Failed to shut down cleanly", error);
  } finally {
    tray?.destroy();
    tray = null;
    app.quit();
  }
}
```

`application.shutdown()` sets `shuttingDown`, clears the schedule and reconnect
timers, stops every started core host and calls `releaseAdbServer` once. The
optional chain covers a quit before `createServices()` resolved.

Unchanged around it: `quit` from the tray, `before-quit` `preventDefault` +
`void shutdown()`, the SIGINT/SIGTERM handlers (second signal → `app.exit(1)`),
`window-all-closed` respecting tray mode, and the close-to-tray `close` handler.

**Nothing is interrupted any more.** `runtime.dispose()` used to interrupt
in-flight fibres at quit; a connect in flight during teardown now rejects through
its stopped host and runs `settleConnectFailure` on a device nobody renders, and
the fire-and-forget writes (`recordRun`, `toolData.apply`, `prts.like`,
`applyCopilotOutcome`) only `.catch`. That is the same list `main-application.md`
already recorded for phase 4a — no new gap.

## `ipc.test.ts`

The file keeps 86 tests and every assertion. What changed is the harness only:

- `makeApp()` returns plain members: `(...args) => Promise.resolve(...)` (as an
  `async` arrow) for the Promise API, `() => value` for the five synchronous
  ones (`bootstrap`, `getDevices`, `getPlans`, `runHistory`, `operatorAvatars`).
  Nine members that used to be `property(`…`)` because the old fake returned an
  `Effect` now match the new API shape: `refreshCores`, `downloadCore`,
  `checkCoreUpdate`, `stageCatalog`, `importCopilotFile`, `pickVideoFile`,
  `clearHistory`, `recruitmentData`, `shutdown` → `method`; `operatorAvatars`
  → `property`.
- `harness(api)` is **synchronous** and builds a plain `EventBus` (`createEventBus`
  is not used: the harness needs `emit`); `registerIpcHandlers(api, () => window, bus)`.
  The `subscribed` promise and the `ManagedRuntime`/`Layer`/`afterEach dispose`
  plumbing are gone — forwarding is subscribed synchronously.
- The two failure overrides became plain throws:
  `addCore: () => { throw maaxError(…) }`, `bootstrap: () => { throw new Error(…) }`.
  They still prove the envelope catches both a `MaaxError` and a raw throw.
- Five tests lost their only `await` and are now plain `it("…", () => …)`
  ("routes frame actions", "ignores unknown frame actions", "ignores frame
  actions without a window", "pushes the maximized state", "forwards application
  events"). No `await` of a non-promise was left anywhere (`typescript/await-thenable`
  is a warning in this repo's oxlint config).

## Verification

```
pnpm exec vitest run src/main         -> 34 files, 468 tests, green
pnpm exec vitest run src/main/ipc.test.ts -> 1 file, 86 tests, green
pnpm exec oxlint src/main/ipc.ts src/main/ipc.test.ts src/main/index.ts -> clean
pnpm exec oxlint src/main src/shared src/preload                          -> clean
pnpm exec oxfmt --check <the three files>                                 -> clean
```

`pnpm typecheck` / `pnpm build` were **not** run (phase rule); oxlint runs with
`typeAware`+`typeCheck`, and a deliberately broken line in `index.ts` was used
once to confirm the type checker really covers that file.

## What a human must smoke-test (`index.ts` is not unit-tested)

`index.ts` stays thin on purpose: no service logic, only the graph, the window,
the tray and the quit path. These are the lines no test reaches:

1. **Boot** — `app.whenReady()` → `createServices()` resolves (no throw in the
   console) → `services-created` / `ipc-registered` in the boot trace →
   window loads and `bootstrap` returns a payload (the shell renders).
2. **Window creation** — framing/icon/security options and the dev DevTools
   shortcut, unchanged code but on the new call path.
3. **Tray** — close-to-tray hide + hint notification, tray menu "show"/"quit",
   `syncTray` on a settings change.
4. **Quit** — tray "退出 MAAX", Cmd/Ctrl-Q / window close in non-tray mode, and
   Ctrl+C in dev: the process must exit, no orphan `adb` daemon, no core host
   left running (`application.shutdown()` ran, not a hang in `before-quit`).
5. **Event fan-out** — any action that emits (e.g. connect a device) updates the
   renderer; that proves the one `bus.on` forwarder was registered.

## What phase 6 must remove or update

- `AGENTS.md` line 15 still points at `src/main/runtime.ts` ("主进程 Effect IPC
  逻辑") — the file is gone; it should describe `src/main/index.ts` as the
  composition root (or drop the row).
- `.agents/skills/maax-maintenance/SKILL.md` (~line 484) tells agents not to
  swap in `FetchHttpClient`/`fetch` "in `runtime.ts`"; the layer graph no longer
  exists (`download.ts` is `node:https`, the rule now belongs to that module).
- `.oxlintrc.json` still lists `src/main/runtime.ts` in the
  `effecttsgo/unstable-api-usage` override; prune the entry together with the
  rest of the Effect config.
- `docs/effect-removal/README.md` status log is stale for phases 2, 3 and 4 (it
  still reads "in progress"/"pending"); my area is done: composition root + IPC +
  lifecycle landed, `runtime.ts` deleted.
- `docs/effect-removal/inventory.md` rows for `main/ipc.ts`, `main/index.ts` and
  `main/runtime.ts` can move to "done" with the target shapes they now have.
- `docs/effect-removal/notes/ipc-and-bridge.md` says the harness "waits for the
  bus subscription" and describes the `ManagedRuntime` harness; both are
  superseded by this file (its invariant list is still accurate).
