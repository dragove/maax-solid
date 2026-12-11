# Notes — renderer (phase 5: Effect runtime → plain async)

Area: `src/renderer/src/api/desktop.ts` (moved from `effect/desktop.ts`),
`src/renderer/src/api/desktop.test.ts` (moved), `App.tsx`, `shell/AppShell.tsx`,
`pages/Tools.tsx`, `components/{CopilotBrowser,OperPicker,CopilotDetail}.tsx`.

Status: **done and green for `src/renderer` + `src/shared`.** The tree as a
whole does not typecheck yet — phase 4 is still converting `src/main`, which the
renderer's IPC contract depends on. That is expected, not a regression from this
phase.

## What moved / was deleted

| Before | After |
| --- | --- |
| `src/renderer/src/effect/desktop.ts` | `src/renderer/src/api/desktop.ts` |
| `src/renderer/src/effect/desktop.test.ts` | `src/renderer/src/api/desktop.test.ts` |
| `src/renderer/src/effect/solid-effect.ts` | deleted |

`src/renderer/src/effect/` no longer exists. Nothing else in the renderer ever
imported those paths (`grep -rn 'effect/desktop\|solid-effect' src` is empty).

## The new module: exact signatures

```ts
export class DesktopBridgeError extends Error {
  readonly _tag: "DesktopBridgeError";
  readonly operation: string;
  readonly reason: string;
  constructor(operation: string, reason: string); // message = `${operation}: ${reason}`
}

export function describeError(cause: unknown): string;

export async function invoke<C extends CommandName>(
  name: C,
  payload: CommandPayloads[C],
): Promise<CommandResults[C]>;

export function subscribeEvents(listener: (event: MaaxEvent) => void): () => void;
```

Exports that are **gone** (and must not be reintroduced):

- `DesktopBridge` (`Context.Service`) and `DesktopBridgeLive` (`Layer.succeed`) —
  the bridge is now the module-private `getBridge()`.
- `command(name, payload)` returning an `Effect` — replaced by `invoke`.
- `bootstrap` — the ready-made `command(COMMANDS.bootstrap, undefined)` effect.
  Call `invoke(COMMANDS.bootstrap, undefined)` instead; a module-level promise
  would fire an IPC call on import.
- `effect/solid-effect.ts` in full: `AppRuntime`, `RuntimeContext`,
  `createRuntime`, `useAppRuntime`, `runEffect`. There is no runtime, no layer
  and no provider anywhere in the renderer.

### Failure mapping (unchanged, byte for byte)

`invoke` rejects with a `DesktopBridgeError` whose `operation`/`reason` follow the
old `command` table:

| Situation | operation | reason |
| --- | --- | --- |
| bridge throws / rejects, or `window.maax` is missing | the command name | the thrown message, `String()` for non-errors (`The secure preload bridge is unavailable.` included) |
| response does not decode as `IpcEnvelopeSchema` | `<command>/envelope` | `ArkType out.summary` |
| envelope `ok: false` | `error.tag` | `message`, or `message (detail)` when detail is truthy |
| `value` fails its result contract | `<command>/result` | the `TraversalError` message |

`describeError` still renders `"<operation>: <reason>"`, and the class still sets
`message` to that same text (the phase-1 fix), so call sites that print
`error.message` stay readable.

`resultSchemas` is untouched: the same 54-entry `{ readonly [C in CommandName]:
ResultContract<C> }` table with `type({ settings, cores })` / `type("string | null")`
inline contracts, `as const`, and no cast anywhere in the implementation.

One intentional difference in shape: the old `command()` built a *lazy* Effect,
`invoke()` performs the round trip when called. Every call site awaited or
`void`ed the value, so there is no fire-and-forget path that relied on laziness.

## Call sites converted

| File | Site | Before | After |
| --- | --- | --- | --- |
| `App.tsx` | `Workbench`, `load()` | `runtime.runPromise(bootstrapEffect)` | `invoke(COMMANDS.bootstrap, undefined)` |
| `App.tsx` | `App` | `createRuntime(DesktopBridgeLive)` + `<RuntimeContext value={runtime}>` | plain `<Toaster /><Workbench />` |
| `shell/AppShell.tsx` | `send()` | `await runtime.runPromise(command(name, payload))` | `await invoke(name, payload)` |
| `shell/AppShell.tsx` | `reload()` | `await runtime.runPromise(loadBootstrap)` | `await invoke(COMMANDS.bootstrap, undefined)` |
| `shell/AppShell.tsx` | `onSettled` stage catalog | `void runtime.runPromise(command(COMMANDS.stageCatalog, …))` | `void invoke(COMMANDS.stageCatalog, undefined)` |
| `shell/AppShell.tsx` | `persistPlan()` | `await runtime.runPromise(command(COMMANDS.savePlan, …))` | `await invoke(COMMANDS.savePlan, …)` |
| `shell/AppShell.tsx` | `loadResourceStatus()` | `await runtime.runPromise(command(COMMANDS.resourceStatus, …))` | `await invoke(COMMANDS.resourceStatus, …)` |
| `shell/AppShell.tsx` | `loadCoreRelease()` | `setCoreRelease(await runtime.runPromise(command(COMMANDS.checkCoreUpdate, …)))` | `setCoreRelease(await invoke(COMMANDS.checkCoreUpdate, undefined))` |
| `pages/Tools.tsx` | `Tools` | `createMemo(() => runEffect(command(COMMANDS.recruitmentData, undefined)))` | `createMemo<RecruitmentData>(() => invoke(COMMANDS.recruitmentData, undefined))` |
| `components/CopilotBrowser.tsx` | `search()` | `await runtime.runPromise(command(COMMANDS.searchCopilot, …))` | `await invoke(COMMANDS.searchCopilot, …)` |
| `components/CopilotBrowser.tsx` | `searchSets()` | `… searchCopilotSets …` | `await invoke(COMMANDS.searchCopilotSets, …)` |
| `components/CopilotBrowser.tsx` | `updateStage()` debounce | `void runtime.runPromise(command(COMMANDS.searchCopilotLevels, …))` | `void invoke(COMMANDS.searchCopilotLevels, …)` |
| `components/CopilotBrowser.tsx` | `updateOperatorQuery()` debounce | `void runtime.runPromise(command(COMMANDS.searchOperators, …))` | `void invoke(COMMANDS.searchOperators, …)` |
| `components/CopilotBrowser.tsx` | `loadSet()` | `await runtime.runPromise(command(COMMANDS.copilotSetItems, …))` | `await invoke(COMMANDS.copilotSetItems, …)` |
| `components/OperPicker.tsx` | theme effect | `void runtime.runPromise(command(COMMANDS.roguelikeOperators, …))` | `void invoke(COMMANDS.roguelikeOperators, …)` |
| `components/OperPicker.tsx` | avatar effect | `void runtime.runPromise(command(COMMANDS.operatorAvatars, …))` | `void invoke(COMMANDS.operatorAvatars, …)` |
| `components/CopilotDetail.tsx` | `createCopilotDetails` effect | `void runtime.runPromise(command(COMMANDS.readCopilotDetail, …))` | `void invoke(COMMANDS.readCopilotDetail, …)` |
| all six files | component body | `const runtime = useAppRuntime();` | removed (no runtime exists) |

`AppShell.fail()` still narrows `DesktopBridgeError` (`error.reason`) — the class
kept its fields, so the toast/log text is unchanged.

## How the async loading/error UI works now

**Tools.tsx (recruitment tab).** `createMemo` with a Promise-returning compute is
Solid 2's native async computation: the first read is "not ready", so the
existing `<Loading fallback={…spinner…}>` shows while the command is in flight,
and the memo settles to a plain `RecruitmentData`. A rejected command lands in
the existing `<Errored fallback={(error) => … <span class="mono-line">{describeError(error())}</span>}>`
— the fallback still receives the *error accessor*, so `error()` stays as is.
The markup, class names and both fallbacks are byte-identical to before; only the
source of the value changed (`runEffect(effect)` → `invoke(...)`). No
`<Suspense>`, no `createResource`, no extra loading/error signals.

**App.tsx (boot).** The explicit signal pair is kept (`initial` / `error`) rather
than an async memo under `<Loading>`, because the boot screen must stay *blank*
while the request is in flight (the window is still covered by the app
background — a fallback would flash) and `FatalScreen` needs an `onRetry` that
re-runs the same call. `load()` now calls `invoke(COMMANDS.bootstrap, undefined)`;
`onSettled` setup, the `cancelled` flag and the cleanup are unchanged, and
`FatalScreen` still renders `describeError(props.error)`.
`traceRendererBoot("bootstrap-request" / "bootstrap-resolved")` is preserved.

**Everywhere else** the shape is unchanged: `await invoke(...)` inside the
existing `try/catch` (or `.then/.catch` chains that already ignored failures),
with `fail()`, `console.warn`, or a local signal taking the error exactly as
before.

## CopilotBrowser blank-banner bug (the phase-1 note)

The three places that printed `cause.message` for a failed request now go
through `describeError`: copilot search (`setError`), set search
(`applySetFailure`) and set items (`applySetFailure`). With the bridge error
carrying its own message, both paths render the same text — `describeError` also
covers non-`Error` rejections, which used to stringify to `"undefined"`.
`Tools` `<Errored>` already used `describeError` and is untouched.

`AppShell.fail()` was left on its own narrowing (`error instanceof DesktopBridgeError ?
error.reason : error instanceof Error ? error.message : String(error)`). It is
deliberately *not* `describeError`: the toast/log shows the reason without the
"operation: " prefix, so switching it would change user-visible text. Its
defaults match `describeError` for a plain `Error` and for non-error values.

## Behavior differences (both deliberate, neither user-visible)

1. **`invoke` is eager, `command` returned a lazy Effect.** The old call built an
   Effect value and only performed the IPC round trip when the runtime executed
   it; `invoke(...)` starts immediately. Every call site awaited or `void`ed its
   value at the same point, so no request moved in time — except the two debounced
   suggestion requests and the boot call, which were already fire-and-forget.
2. **The recruitment request runs once per `Tools` mount.** The memo caches the
   settled `RecruitmentData`, so switching between tools tabs and back keeps the
   data. The old accessor returned an AsyncIterable whose iterator started a fresh
   fiber on each consumption, so a remount of the `<Loading>` branch could issue a
   second request. The visible data is the same: the command reads the *active*
   core's `recruitment.json`, and changing the active core happens on the settings
   page, which remounts `Tools` on the way back. Nothing else about the panel
   changed.

## What phase 6 (toolchain + docs) must know

1. **No renderer file imports Effect any more.**
   `grep -rn 'from "effect\|from "@effect' src/renderer` is empty, and so is
   `grep -rn 'runEffect\|useAppRuntime\|createRuntime\|RuntimeContext' src/renderer`.
   The renderer test does not import `effect` either (the old file did, for the
   `run` helper, which is deleted).
2. **The renderer test moved** to `src/renderer/src/api/desktop.test.ts`
   (71 tests, same count as before, same fixtures and expectations except the
   three that named the runtime: the `describe` block is `invoke`, the helper is
   `invoke`, and "exposes the initial bootstrap as a ready-made effect" became
   "resolves the initial bootstrap through the same helper"). It is still in the
   `node` Vitest project and must stay free of `node:` imports
   (`tsconfig.web` has no Node types; it only stubs `window`).
3. **`bootstrap` is not exported any more.** Any doc or snippet that says
   "run the exported bootstrap effect" must say
   `invoke(COMMANDS.bootstrap, undefined)`.
4. **Nothing renderer-side needs an `.oxlintrc.json` override.** The only
   `effecttsgo/unstable-api-usage` overrides are main-process files; when phase 6
   drops the preset, the renderer is unaffected.
5. **`window.maax.windowFrame` is still read directly** — `components/WindowControls.tsx`
   (5 call sites) and one `window.maax.windowFrame.enabled` guard in
   `shell/AppShell.tsx`. That surface never went through the effect bridge, so it
   was out of scope here. If phase 6 wants `window.maax` touched in exactly one
   module, those are the remaining direct reads (and `api/desktop.ts` already owns
   `getBridge()`).
6. **Documentation that still describes the old renderer plumbing:**
   `AGENTS.md` ("Effect boundary" — `src/renderer/src/effect/desktop.ts`,
   `solid-effect.ts`, `runEffect` + `<Loading>`/`<Errored>`) and
   `docs/effect-removal/recipes.md` ("Renderer" section). The replacement
   recipe is: `await invoke(COMMANDS.x, payload)` in handlers, and
   `createMemo<T>(() => invoke(...))` under `<Loading>`/`<Errored>` for a
   read-only async value.
7. **`docs/effect-removal/README.md` status table** was left for the phase
   owner; this phase only changes the status of row 5.
8. **Renderer strings that still say "Effect" or "runtime"** (left alone here —
   changing copy is a product decision, not part of removing the runtime):
   `i18n/i18n.ts` `settings.aboutText` ("… 使用 Solid 与 Effect 构建" / "built with
   Solid and Effect"), and the settings runtime row `pages/Settings.tsx:548`
   (`<dt>Effect</dt>` fed by `__MAAX_BUILD__.effect`, declared in
   `src/renderer/src/env.d.ts`). The `FatalScreen` copy ("Runtime failure" /
   "Retry runtime") is also unchanged on purpose.
9. `components/ui/Modal.browser.test.tsx` is the only browser test in the
   renderer; it never touched the bridge and was not run here (phase rule).

## Verification

```
pnpm exec vitest run --project node src/renderer src/shared   # 12 files, 209 tests
pnpm exec vitest run --project node src/renderer/src/api/desktop.test.ts   # 1 file, 71 tests
pnpm exec oxlint src/renderer/src/api/desktop.ts src/renderer/src/api/desktop.test.ts \
  src/renderer/src/App.tsx src/renderer/src/shell/AppShell.tsx src/renderer/src/pages/Tools.tsx \
  src/renderer/src/components/{CopilotBrowser,OperPicker,CopilotDetail}.tsx        # clean
pnpm exec oxfmt --check <same list>                                               # clean
```

`oxlint` here runs with the repo config (`typeAware` + `typeCheck`), so it also
type-checked those eight files and their importers across the renderer: no type
errors in the renderer came out of this conversion.

Not run, per the phase rules: `pnpm typecheck`, `pnpm build`, `pnpm check`, and
the Playwright/browser project (`pnpm exec vitest run src/renderer` alone tries to
launch Chromium). The GUI was not started (project rule #28), so the recruitment
tab and the boot screen were verified through the unchanged
`<Loading>`/`<Errored>` structure, the types, and the unit tests rather than by
hand.
