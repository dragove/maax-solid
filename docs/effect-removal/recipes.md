# Conversion recipes

Short, mechanical rules. Each one has a matching test expectation in
`test-conventions.md`: behavior stays, plumbing goes.

## `Effect.gen` → `async`

```ts
// before
return Effect.gen(function* () {
  const state = yield* getConnectedDevice(deviceId);
  const value = yield* Effect.tryPromise({
    try: () => host.client.request({ op: "stop" }),
    catch: (cause) => maaxError("停止任务失败", cause),
  });
  return value;
});
// after
const state = getConnectedDevice(deviceId);
const value = await requestOrThrow(host.client, { op: "stop" }, "停止任务失败");
return value;
```

Rules:

- `yield* effect` → `await promise`; `yield* maaxError("…")` → `throw maaxError("…")`.
- `Effect.gen` returning a function-valued API (the `Layer.effect` body) often
  becomes a plain function; a generator that only wraps I/O becomes an `async`
  function.
- `Effect.sync(() => x)` → `x`; `Effect.void` → `undefined`.
- Never wrap a pure expression in `Promise.resolve()` to "keep it async".
  Project rule: async only at real I/O.

## `Layer` → composition root

```ts
// before
export const SettingsLive: Layer.Layer<Settings, never, AppPaths | FileSystem | EventBus> =
  Layer.effect(Settings, Effect.gen(function* () { ... return api; }));
// after
export const createSettings = (deps: { paths: AppPaths; bus: EventBus }): SettingsApi => { ... };
```

- One composition root wires everything in dependency order
  (`paths → bus → settings → registry → installer → application`). It replaces
  `runtime.ts` and is created once in `index.ts`.
- Constructors take the dependencies they use as parameters; no module-level
  singletons, so tests can build a fresh graph per case.
- `Layer.provideMerge` duplicates disappear; a shared dependency is created once
  and passed to several constructors.

## `Ref` → closure variable

```ts
// before
const settingsRef = yield* Ref.make(loaded);
const current = yield* Ref.get(settingsRef);
yield* Ref.set(settingsRef, next);
// after
let current = loaded;
current = next;
```

- `Ref.modify` on a single-threaded store becomes read-mutate-write. The only
  invariant to preserve is **no `await` between the read and the write**; if the
  old code awaited inside a modify (it must not have), split it and note the
  ordering in `notes/`.
- `Ref.update` that returns a value → read into a local, assign, return local.

## Failures

- `Effect.mapError(f)` → wrap the call: `try { ... } catch (e) { throw f(e); }`,
  or a small `toMaax(promise, message)` helper per module.
- `Effect.orElseSucceed(() => fallback)` → `try { ... } catch { return fallback; }`.
  Twenty sites; each one is "this read is best-effort".
- `Effect.tapError(log)` → `catch (e) { log(e); throw e; }`.
- `Effect.catch` (2 sites) and `Effect.ignore` (5) → explicit `try/catch`.
- `Effect.fail(x)` inside a generator → `throw x`.
- Keep the message text: tests assert it.

## Timeouts, scopes, cleanup

- `Effect.timeoutOrElse({ duration, orElse })` → `AbortSignal.timeout(ms)` passed
  to the request, or `AbortController` + `setTimeout`, with `finally` clearing
  the timer.
- `Effect.scoped` + `Effect.ensuring(cleanup)` → `try { ... } finally { await cleanup(); }`.
- `Effect.forEach(items, f, { concurrency: 4 })` → a bounded loop
  (`for (const chunk of chunks(items, 4)) await Promise.all(chunk.map(f))`) only
  if the work is I/O; otherwise a plain sequential loop. Keep the observable
  order where the old code relied on it (results array order).

## Streams and HTTP

- `download.ts` is the only Stream: `HttpClient` + `Stream.timeoutOrElse` +
  `fs.sink`. Rewrite with `node:https` request, `response` piped to
  `createWriteStream`, an idle timer reset on `data`, a total timer, and
  `req.destroy()` on abort. **Do not use global `fetch`** in the Electron main
  process: its undici build asserts when a paused body finishes (see the comment
  in `download.ts`).
- `FileSystem` → `node:fs/promises`; keep the temp-file + rename pattern.

## Renderer

- `window.maax` access moves behind `src/renderer/src/api/desktop.ts`
  (`invoke(command, payload)`, `subscribeEvents`, `describeError`), which also
  owns ArkType decoding of the envelope and the result.
- `runtime.runPromise(command(...))` → `await invoke(command, payload)`.
- `runEffect(...)` + `<Loading>`/`<Errored>` → an async value the component
  reads; check `.agents/skills/solid2/SKILL.md` before choosing
  (`createMemo` returning a promise vs `onSettled`), and keep the error text
  going through `describeError`.
- Delete `effect/solid-effect.ts` entirely, including `RuntimeContext`,
  `createRuntime`, `useAppRuntime`.

## ManagedRuntime lifecycle

`runtime.dispose()` in `shutdown()` becomes `await app.shutdown()` plus
`await host.stop()` for each host, in the same order `index.ts` uses today.
Anything that relied on interruption (pending fibers) must be listed in
`notes/main-application.md` and handled explicitly.
