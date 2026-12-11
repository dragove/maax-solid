# Notes — ipc and bridge

Area: `src/main/errors.ts`, `src/main/ipc.ts`, `src/renderer/src/effect/desktop.ts`.
Characterization tests added (phase 1, before the rewrite):

| Test file | Tests | Covers |
| --- | --- | --- |
| `src/main/errors.test.ts` | 11 | `maaxError`, `describeError` |
| `src/main/ipc.test.ts` | 86 | `registerIpcHandlers` against a mocked `ipcMain` |
| `src/renderer/src/effect/desktop.test.ts` | 71 | `command`, result schemas, `subscribeEvents`, `describeError` |

All three files are in the `node` Vitest project (`src/**/*.test.ts`). They run in
well under a second together and need no temp dirs, network or Electron window.

## Effect plumbing per file

- `errors.test.ts` has **no** runner: no effect is executed there. `errors.ts` only
  reaches Effect through the `Schema.TaggedError` base class of `MaaxError`, and
  every test goes through `maaxError()` / `describeError()`, whose signatures the
  rewrite keeps. Nothing in this file needs to change when Effect goes.
- `ipc.test.ts` has one Effect-aware helper, `harness(api)`: it builds
  `ManagedRuntime.make(Layer.merge(Layer.succeed(Application, api), Layer.succeed(EventBus, bus)))`,
  registers the real handlers, and waits for the bus subscription through a
  promise resolved by the fake bus's `on()` (no sleeps). After the rewrite the
  harness becomes "hand the app object to `registerIpcHandlers`".
- `desktop.test.ts` uses the standard `run` helper
  (`Effect.runPromise(effect.pipe(Effect.provide(DesktopBridgeLive)))`) and stubs
  `globalThis.window.maax` with `vi.stubGlobal`; `DesktopBridgeLive` stays the
  real bridge accessor, so the "preload bridge is unavailable" path is covered.

## What the tests pin down

### errors.ts

- `maaxError(message, cause)` detail formatting: `Error` → its message, string →
  verbatim, object → `JSON.stringify`, no cause → `undefined`.
- A circular cause or one whose `toJSON` throws never throws: the detail becomes
  `"[object Object]"`.
- `describeError`:
  - `MaaxError` → `{ tag: "MaaxError", message, detail }` (the `detail` key is
    always present, `undefined` when the cause was empty);
  - `Error` → `{ tag: error.name || "Error", message, detail: error.stack }`
    (a `TypeError` keeps `"TypeError"`; an empty `name` falls back to `"Error"`);
  - non-error → `{ tag: "Error", message: <stringified> }` **without** a `detail`
    key; `undefined` → `"未知错误"`.

### ipc.ts

Envelope (the renderer's only input):

- success → `{ ok: true, value }` (exact object, own keys only);
- `MaaxError` → `{ ok: false, error: { tag: "MaaxError", message, detail } }`;
- a thrown defect → the same shape via `describeError` (tag `"Error"`, stack in
  `detail`);
- unknown command → `{ ok: false, error: { tag: "UnknownCommand", message: "Unknown command: <name>" } }`
  (no `detail` key).

Routing:

- The 54 `COMMANDS` entries are routed by an explicit `switch`; the test table has
  one row per command (name, payload, expected `ApplicationApi` member) and a
  coverage test asserts the table equals `Object.values(COMMANDS)`. `it.each` then
  proves each command reaches its own service member and returns `ok: true`.
- `pickAndAddCore` opens `dialog.showOpenDialog` with `{ title: "选择 MaaCore 目录",
  buttonLabel: "导入", properties: ["openDirectory"] }`, passes the main window as
  parent when one exists, and returns `{ ok: true, value: null }` when cancelled
  (cancel is a success, not a failure).
- `discoverDevices` without `adbPath` calls the service with `""`.
- Decoded payloads are handed to the service: unknown payload keys are **dropped**
  (`{ theme, minimizeToTray }` reaches `updateSettings({ theme })`), not rejected.

Validation before the application:

- Invalid payloads never reach the service: the handler rejects (it does not
  return an envelope) with the Schema message and JSON path, e.g.
  `Expected a value with a length of at least 1\n  at ["root"]`,
  `Missing key\n  at ["planId"]`, `Expected object` for a missing payload,
  `Expected "dark" | "light" | "system"\n  at ["theme"]`.
- `copilot.set-items` rejects more than 1000 ids (`at ["ids"]`).

Window / event surface:

- `ipcMain.on("maax:window")`: `minimize`, `toggle-maximize` (maximize ↔ unmaximize
  based on `isMaximized()`), `close`; unknown actions and a missing window are
  ignored silently.
- `ipcMain.handle("maax:window")`: only `is-maximized` returns the state; any
  other action returns `false` (not an envelope); no window → `false`.
- `app.on("browser-window-created")` pushes `maax:window-state` with the current
  maximized flag on `maximize`/`unmaximize`, and skips destroyed windows.
- Application events are forwarded verbatim to every live window's
  `webContents.send("maax:event", event)`; destroyed windows get nothing.
  Registration waits for the bus subscription, so the forwarder exists before a
  test emits.

### renderer desktop.ts

- `command(name, payload)` forwards both to `window.maax.invoke` untouched (the
  renderer does **no** payload validation).
- Success envelope → the decoded value (`{ ok: true, value }` wrapper removed).
- Failure envelope → rejection whose `operation` is `error.tag` and whose
  `reason` is `message` or `message (detail)`; `describeError` renders
  `"<operation>: <reason>"`.
- Transport rejection → `operation` is the command name
  (`"cores.add: IPC 通道断开"`); a non-`Error` rejection is `String()`-ified.
- Envelope decode failure → `operation` is `"<command>/envelope"`.
- Result decode failure → `operation` is `"<command>/result"` and the reason keeps
  the Schema message and path (`Expected string\n  at ["version"]`).
- Missing `window.maax`: a command rejects with
  `"<command>: The secure preload bridge is unavailable."`; `subscribeEvents`
  throws synchronously with `"The secure preload bridge is unavailable."`.
- Every command's result schema is exercised with a fixture (`Record<CommandName,
  unknown>`, 54 entries, `toStrictEqual` after decoding). The map is not exported,
  so a missing entry surfaces as a `"<command>/result"` rejection.
- `bootstrap` is exported as a ready-made effect and resolves to the bootstrap
  fixture.
- `subscribeEvents`: valid events are decoded and delivered; invalid events are
  dropped with `console.error("Dropped invalid renderer event", …)` and never
  throw; the returned function is the bridge's own unsubscribe.
- `describeError`: bridge error → `"operation: reason"`, plain error → message,
  other values → `String(value)` (`undefined` → `"undefined"`).

## Bug found and fixed

**`DesktopBridgeError` lost its message text.**

- Symptom: any renderer call site that prints `cause.message` instead of calling
  `describeError` showed an **empty** error text for a failed command.
  `src/renderer/src/components/CopilotBrowser.tsx` does exactly that at lines 191
  (copilot search), 214 (set search) and 374 (set items), so a failing PRTS request
  produced a blank error banner. `String(error)` was also just
  `"DesktopBridgeError"`.
- Cause: the class is a `Schema.TaggedError` with fields `operation` and `reason`
  only. Effect sets `Error.message` from a field named `message` if present;
  without one the message stays `""` (`maaxError` — which has a `message` field —
  was fine, which is why the omission went unnoticed).
- Fix (`src/renderer/src/effect/desktop.ts`, ~12 lines): added a
  `message: Schema.String` field and a single `bridgeError(operation, reason)`
  factory that sets `message` to `${operation}: ${reason}`; the four
  construction sites in `command()` now use the factory. `describeError` output is
  unchanged; the observable change is that `error.message` is now the same
  user-visible text. Pinned by "carries the visible text on Error.message …" in
  `desktop.test.ts`.
- Not changed (other owner): `CopilotBrowser.tsx` should still switch those three
  catches to `describeError` for consistency with `AppShell.tsx` (line 440) and
  `Tools.tsx` (line 448).

## Invariants the rewrite must preserve

1. **Decode stays outside the error envelope.** `ipc.ts` decodes the payload
   *before* `run()`, so an invalid payload rejects the IPC promise; the renderer
   then reports `"<command>: <Schema message>"`. Moving decode inside the
   try/catch would turn it into an `ok: false` envelope and change the text to
   `"<tag>: …"`.
2. **Envelope key names and optionality**: `ok`, `value`, `error.tag`,
   `error.message`, `error.detail` (optional). The renderer appends
   `" (detail)"` only when detail is truthy, so an empty-string detail must render
   without parentheses. Success objects must not gain a `detail` key, and a plain
   thrown value must not gain one either (tests use `toStrictEqual`).
3. **Error wording**, byte for byte: `Unknown command: <name>`, the Chinese
   placeholder `未知错误`, `The secure preload bridge is unavailable.`,
   `Dropped invalid renderer event`, and the `"<command>"` / `"<command>/envelope"`
   / `"<command>/result"` operation prefixes.
4. **`describeError` mapping** (`maaxError` detail rules included) — the IPC
   envelope and the renderer's user text both derive from it.
5. **Extra payload keys are ignored**, never rejected. ArkType must be configured
   to delete/ignore undeclared keys, not to error on them.
6. **Cancel is success**: `pickAndAddCore` cancelled → `{ ok: true, value: null }`.
7. **Window protocol**: fire-and-forget frame actions go through `ipcMain.on`;
   `is-maximized` goes through `ipcMain.handle` and returns a bare boolean
   (`false` for any other action); unknown actions are ignored, not thrown;
   `maax:window-state` is pushed per window on maximize/unmaximize, destroyed
   windows skipped.
8. **Event fan-out order**: one bus subscription, one `send` per live window, the
   payload is the already-decoded event object.
9. **Every command keeps a result schema** and the renderer decodes it; a missing
   entry must stay loud (`"<command>/result"`), not silently pass through.
10. **The renderer does not validate payloads** and forwards them by reference;
    `command()` returns the decoded result, not the envelope.
11. **`subscribeEvents` never throws on bad data** (logs and drops) and returns the
    bridge's unsubscribe function unchanged.

## Not covered, and why

- `bootTrace("bootstrap-start"/"bootstrap-end")`: only fires when
  `MAAX_BOOT_TRACE` is set at module load; asserting it would need a file and an
  env var, and it is startup instrumentation, not behavior.
- Real Electron `ipcMain`/`dialog`/`BrowserWindow` plumbing: no Electron window in
  unit tests, the module is mocked (per `test-conventions.md`).
- The bus-subscription failure path (`console.error("Failed to subscribe to
  application events")`): needs a broken runtime; nothing user-visible depends on
  it.
- Multiple harness instances sharing one `ipcMain`: handlers are stored in a map,
  so a second `registerIpcHandlers` replaces the first — not asserted, and
  `index.ts` registers once.
- Renderer `windowFrame` (`preload/index.ts`): outside `desktop.ts`.
- ArkType/rewrite behavior itself: these tests characterize the Effect
  implementation only. `tsconfig.web` has no Node types, so `desktop.test.ts` must
  stay free of `node:` imports — the current file only stubs `window`.

## Verification used

```
pnpm exec vitest run src/main/errors.test.ts src/main/ipc.test.ts src/renderer/src/effect/desktop.test.ts
pnpm exec oxlint src/main/errors.test.ts src/main/ipc.test.ts src/renderer/src/effect/desktop.test.ts src/renderer/src/effect/desktop.ts
pnpm exec oxfmt --check <same files>
```

168 tests total. No existing test or expectation was modified. The rest of the
suite was not run because other areas were mid-edit; none of these files are
imported by another test.
