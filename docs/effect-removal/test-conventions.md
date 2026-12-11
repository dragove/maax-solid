# Test conventions for the transition

Tests written now are the safety net for the rewrite, so they must survive it.
Write them against behavior, and keep the Effect-specific part in one place per
file.

## The `run` helper

Each test file starts with exactly one helper that turns a service Effect into a
promise. After the rewrite that helper becomes an identity function, so only one
line changes per file.

```ts
// today
const run = <A, E>(effect: Effect.Effect<A, E, Application>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(TestLive)));
// after the rewrite: const run = <A>(value: Promise<A>) => value;
```

Assertions must never mention `Effect`, layers, fibers or `Exit`. If an
assertion needs one, the test is pinned to the old architecture — rewrite it as
an assertion about the returned value, the emitted events, or the files on disk.

## Harness

- Prefer building the real service graph over mocks: real temp directory
  (`mkdtemp(join(tmpdir(), "maax-"))`), real `node:fs`, real JSON files. Most
  stores are `(paths, fileSystem)` shaped, so this is cheap.
- Replace only what needs a boundary: `electron` (`vi.mock("electron")`),
  `CoreHostClient` (module mock with a controllable fake), and the downloader.
- **Electron**: mock the module, not the internals. Keep the fake small:
  `app.getVersion/getName/getLocale/isPackaged`, `dialog` resolvers that tests
  set, `BrowserWindow.getFocusedWindow` returning `undefined` unless a test asks
  for a window, `Notification.isSupported` → `false`.
- **CoreHostClient**: the fake records requests and lets the test push callbacks,
  logs and exits. Prefer a tiny state machine
  (`{ requests: [], resolveNext(): void, emitCallbacks(entries): void }`) over a
  full reimplementation.
- **Timers**: never `sleep`. Inject `now`/`setTimeout` where the code allows it;
  otherwise use `vi.useFakeTimers()`.

## Structure

- One behavior per `it`, named after the observable outcome
  ("keeps the previous value when the file is corrupt"), not the implementation.
- Cover the error path at least once per public method that can fail: assert the
  message the user would see, not the error class.
- Cover persistence: reopen the store from the same directory and assert the
  value survived. That is what catches a broken atomic write during the rewrite.
- Table-driven cases (`it.each`) for validation: what is accepted, what is
  rejected, and what the rejected message says.

## Notes

Every area keeps `docs/effect-removal/notes/<area>.md` with:

- modules covered and the test files added;
- bugs found (symptom, cause, fix, commit);
- anything the rewrite must preserve that is easy to break (ordering, atomicity,
  event emission order, error wording);
- what is still untested and why.
