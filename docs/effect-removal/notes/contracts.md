# Notes — contracts (phase 2: Effect Schema → ArkType)

Area: `src/shared/schemas.ts`, `src/shared/ark.ts` (new), `src/shared/resource-version.ts`,
`src/main/errors.ts`, `src/renderer/src/effect/desktop.ts`, plus every module-local
schema and decode call site those contracts feed.

Status: **done and green.** `effect` is still installed; nothing outside this area
was migrated. Remaining `effect` imports in `src/main` are listed at the end for
phases 3-5.

## What changed, and the shape phases 3-5 will see

### Decoders are callable Types, not Effects

| Old (Effect Schema) | New (ArkType) |
| --- | --- |
| `Schema.decodeUnknownSync(X)(data)` | `X(data)` → `X.infer \| type.errors` |
| `Schema.decodeSync(X)(data)` | same |
| `Schema.decodeUnknownEffect(X)(data)` (an Effect) | `X(data)` / `X.assert(data)` (synchronous, no Effect) |
| `Schema.is(X)` | `X.allows(value)` |
| `Schema.Schema.Type<typeof X>` | `typeof X.infer` |

- `X(data)` **never throws** (it returns `type.errors`), `X.assert(data)` **throws**
  a `TraversalError` whose `message` is `out.summary`, and `X.allows(value)` is a
  type guard. No exported name changed: `XSchema` is still the decoder for
  `type X`, and every importer keeps its import.
- `out.summary` is the one-line-per-error text that goes into `MaaxError.detail`;
  `out.issues` carries `path`/`code`/`message` when a caller needs structure.
- `"some schema"` in a helper signature: use `{ assert: (data: unknown) => T }`
  (`readJson`, `ipc.ts` `decode`), or the callable form when a fallback is wanted.
  No casts, no `any`, no `@ts-ignore` anywhere in this delivery.

### The call-site patterns

Sync decode with a fallback (persisted JSON, "corrupt file means default"):

```ts
const parsed = FileSchema(raw);
return parsed instanceof type.errors ? [] : parsed;           // run-history, schedules, tool-data
```

Decode-or-throw inside Effect code that stays Effect until phase 3/4:

```ts
const decoded = AppSettingsSchema(next);
if (decoded instanceof type.errors)
  return yield* Effect.fail(maaxError("设置内容无效", decoded.summary));
```

Whole-call decode, error becomes the typed failure:

```ts
Effect.try({ try: () => PlanFileSchema.assert(raw), catch: (cause) => maaxError("计划文件格式无效", cause) })
Effect.try(() => contract.assert(parsed)).pipe(Effect.orElseSucceed(() => fallback))   // json-store
```

After phase 3 (plain TypeScript again), the same two decisions read:

```ts
const decoded = X(data);
if (decoded instanceof type.errors) throw maaxError("…", decoded.summary);
const value = X.assert(data);                                  // inside a try/catch
```

Every module that creates a Type imports `…/shared/ark` **first** (it is the
`configure()` side effect). Modules that only *use* a Type need nothing.

```ts
import { objectOnly } from "./ark";        // or "../../shared/ark"
import { type } from "arktype";
```

### `src/shared/ark.ts`

```ts
configure({ onUndeclaredKey: "delete", exactOptionalPropertyTypes: false })
```

- `onUndeclaredKey: "delete"` keeps the Effect behavior the IPC boundary relies
  on: a payload with retired keys (`minimizeToTray`) is accepted and the key is
  dropped, never rejected. `ipc.test.ts` still pins that.
- `exactOptionalPropertyTypes: false` makes `"key?": T` accept a key that is
  present with `undefined`, like `Schema.optional`.

It also exports one predicate, `objectOnly`, used as `.narrow(objectOnly)` (see
"Behavior differences" below).

### Repo-specific mapping decisions

| Contract | ArkType | Why |
| --- | --- | --- |
| `Schema.NonEmptyString` | `"string >= 1"` | same accept/reject set |
| `Schema.Finite` | `"number"` | `"number"` already rejects `Infinity`/`NaN` |
| `Schema.Int` | `"number.integer"` | 1.5 rejected on both sides |
| `Schema.Uint8Array` | `"Uint8Array"` | class instance keyword |
| `Schema.Literal(true)` | `"true"` | |
| `Schema.Unknown` | `"unknown"` | |
| `Schema.Literals([...])` | `"'a' \| 'b'"` / `type.enumerated(...Object.values(WINDOW_ACTIONS))` | `WINDOW_ACTIONS` is a runtime `as const` object |
| `Schema.optional(T)` | `"key?": T` | with the config above |
| `Schema.Record(Schema.String, T)` | `type("Record<string, unknown>")` / `type({ "[string]": T })` | plus `objectOnly` |
| `Schema.TaggedStruct("log", {...})` | `type({ _tag: "'log'", ... })` | unions keep working: ArkType finds the `_tag` discriminant |
| `Schema.Array(T)` | `T.array().readonly()` | **readonly matters** — see below |
| `Schema.Union([...])` | `A.or(B).or(C)…` | 14 branches for `MaaxEventSchema` |

**Readonly arrays are not cosmetic.** Effect's `Schema.Array` infers
`ReadonlyArray<T>`; ArkType's `.array()` infers `T[]`. Leaving it mutable produced
~30 type errors in *files this phase does not own* (`application.ts` emitting
`cores`/`devices`/`plans` events from `ReadonlyArray`, `copilot.ts` building
`CopilotGroup`s from readonly PRTS data, `shared/tasks.test.ts`). Every array in a
contract is therefore `.array().readonly()` (or `type("…[]").readonly()`), which
restores exactly the previous inference. Keep that when adding contracts, or
consumers holding `ReadonlyArray` values stop compiling.

### `MaaxError` and `DesktopBridgeError` are plain classes

`src/main/errors.ts` and `src/renderer/src/effect/desktop.ts` no longer import
`effect`. Fields, `_tag`, and `describeError` output are unchanged
(`{ tag, message, detail }`, `undefined` detail still present as a key;
`DesktopBridgeError.message` is still `"<operation>: <reason>"`).

One consequence: an Effect `TaggedError` is *yieldable*, a plain `Error` is not —
`yield* maaxError("…")` would now throw `TypeError: yield* … is not iterable` and
turn a typed failure into a defect, which broke 20 characterization tests
(`Effect.flip`, `Effect.ignore`, the two `Effect.catch` sites). The fix in this
phase keeps the exact original semantics:

```ts
return yield* Effect.fail(maaxError("设备不存在"));       // 75 sites
```

- `src/main/services`: `application.ts` (48), `core-installer.ts` (8),
  `workspace.ts` (6), `core-registry.ts` (4), `resource-updater.ts` (4),
  `download.ts` (2 new + 1 pre-existing), `operator-library.ts` (1),
  `tool-data.ts` (1), `settings.ts` (1). `desktop.ts` (3, `bridgeError`).
- **Phase 3 owns turning these back into `throw maaxError(…)`** and deleting the
  `Effect.fail(` wrapper, exactly as `recipes.md` says. Doing it now would have
  made the error a defect again, so the wrapper stays until the `Effect.gen`
  around it goes.
- There is no `[Symbol.iterator]` hack on the error classes; do not add one.

## Files touched beyond the assigned call-site list

Required to keep the tree working; nothing here is a design change:

| File | Change | Why |
| --- | --- | --- |
| `services/workspace.ts` | `WorkspaceSchema` is ArkType | it composed `DeviceProfileSchema`/`TaskPlanSchema` into an **Effect** `Schema.Struct`; with ArkType contracts inside, `Schema.decodeEffect` threw `Cannot read properties of undefined (reading '0')` at runtime (`workspace.test.ts` caught it) |
| `services/core-registry.ts` | `CoresFileSchema = CoreInfoSchema.array()` | same, `Schema.Array(CoreInfoSchema)` |
| `services/json-store.ts` | `readJson(path, contract: { assert }, fallback)` | the only reader of every persisted contract; callers were already passing ArkType Types after the table above |
| `services/copilot-setup.ts` | no edit needed | it already passed `CopilotSetupSchema` to `readJson`, which now type-checks against `{ assert }` |
| `services/application.ts` | 48 `Effect.fail` wraps + `const bootstrap: Effect.Effect<Bootstrap>` | the annotation pins the inferred type; without it `Effect<literal>` vs `Effect<Bootstrap>` reported TS2719 |
| `services/{core-installer,download,resource-updater,operator-library}.ts` | `Effect.fail` wraps only | see above |
| `main/ipc.test.ts` | 6 message regexes | wording only |
| `renderer/src/effect/desktop.test.ts` | 2 message regexes | wording only |
| `shared/schemas.test.ts` | `decodeSync` → `.assert` | API change; the three assertions are identical |

`core-release.ts` was **not** touched: its `CoreReleaseSchema` is a self-contained
Effect schema (only `Schema.String`/`Schema.Finite`/`Schema.Array`) with no shared
contract inside, so it still works and belongs to phase 3.

## Parity evidence

A temporary harness (`src/shared/schemas.parity.test.ts` + `schemas.effect.ts`, a
copy of the pre-conversion `schemas.ts`) compared
`Schema.decodeUnknownSync(Old.X)` with `New.X(data)` and was deleted with the
conversion, per `arktype-migration.md`:

- **94** exported contracts — a coverage test asserted the table equals every
  `*Schema` export, so no contract was skipped.
- ~**200** valid fixtures (every contract at least one, plus every
  `MaaxEventSchema` member and each member with a wrong `_tag`), compared for
  acceptance **and** for the decoded value (JSON-normalized so the
  `undefined`-key shape does not count as a difference).
- **19** generic probes per contract (~1780 comparisons): `undefined`, `null`,
  `true`, `false`, `0`, `1`, `-1`, `±Infinity`, `NaN`, `1.5`, `""`, `"0"`,
  `"x"`, `[]`, `[1]`, `["x"]`, `{}`, `{ a: 1 }`.
- ~**36** targeted invalid fixtures (boundary numbers, wrong literals, missing
  required keys, empty non-empty strings, 1001 ids, wrong `_tag`).
- The three module-local contracts (`PlanFileSchema`, `StageActivityResponseSchema`,
  `ResourceVersionSchema`) were compared the same way against inline copies of
  their Effect definitions.

Result: identical acceptance on every case, and identical decoded JSON, after the
three behavior notes below.

### Behavior differences found (all intentional, all recorded)

1. **An array is not an object.** ArkType matches an array against an object whose
   keys are all optional, and against any `Record`; Effect rejected it. Fixed by
   `.narrow(objectOnly)` on the affected contracts, so acceptance matches again:
   `AppSettingsPatchSchema`, `DeviceUpdateSchema.patch` (`DevicePatchSchema`),
   `ToolSnapshotSchema`, `ToolsStateSchema`, `ResourceVersionSchema.activity` and
   `.gacha`, `WorkspaceSchema`, and in `stage-catalog.ts` `ActivityInfoSchema`,
   `ActivityStageSchema`, `SideStorySchema`, the `{ sideStoryStage? }` wrapper and
   `StageActivityResponseSchema`. Without it a corrupt `tools.json` value of `[]`
   would decode as an empty snapshot instead of falling back, and a corrupt
   activity response would lose the "已显示常驻推荐关卡" warning.
2. **Optional key present as `undefined` is *kept*, not removed.** Measured, not
   assumed: with `exactOptionalPropertyTypes: false`, `X({ a, b: undefined })`
   returns a key `b` whose value is `undefined` — the same shape Effect produced.
   `arktype-migration.md` warned the key might be dropped; it is not. No test
   deep-equals a decoded object that contains such a key, so this stays a note
   rather than a guarantee.
3. **A typed array where an object is expected throws instead of rejecting.**
   `X(new Uint8Array([1]))` on an object contract makes ArkType try to `delete`
   the element keys and throw `TypeError: Cannot delete property '0'`; Effect
   dropped them and accepted. Unreachable in this app — no IPC payload, persisted
   JSON or `JSON.parse` result carries a `Uint8Array` where a contract expects an
   object — so it is left as-is. If a future contract needs it, validate with
   `.assert` inside a `try` (both `readJson` and `ipc.ts` do).

### Message wording changed (acceptance did not)

ArkType wordings are shorter and put the path before the text; `describeError`
still surfaces them through `MaaxError.detail` / the envelope. Tests were updated
for wording only:

| Value | Effect | ArkType |
| --- | --- | --- |
| `{ root: "" }` | `Expected a value with a length of at least 1\n  at ["root"]` | `root must be non-empty` |
| `{}` (required `root`) | `Missing key\n  at ["root"]` | `root must be a string (was missing)` |
| `undefined` payload | `Expected object` | `must be an object` |
| `theme: "sepia"` | `Expected "dark" \| "light" \| "system"\n  at ["theme"]` | `theme must be "dark", "light", "system" or undefined` |
| 1001 ids | `at ["ids"]` | `ids must be at most 1000 items` |
| renderer result | `cores.add/result: Expected string\n  at ["version"]` | `cores.add/result: version must be a string` |

User-facing Chinese text is untouched: `设置内容无效`, `计划文件格式无效`,
`活动关卡数据格式无效`, `无法读取公开招募数据`, `未知错误`,
`The secure preload bridge is unavailable.`, `Dropped invalid renderer event`,
`Unknown command: <name>`, and the `"<command>/envelope"` / `"<command>/result"`
operation prefixes all keep their exact strings. `describeError` still renders
`"<operation>: <reason>"`, so a failed command reads the same to the user.

## What phases 3-5 must know

1. **`effect` is still installed and still used** in `src/main`; this phase changed
   contracts only. Remaining `Schema` from `effect` after this delivery:
   `src/main/services/core-release.ts` (self-contained) and `src/main/ipc.ts`'s
   `Effect`/`describeError` plumbing (no `Schema` left in `ipc.ts`).
   `grep -rn 'from "effect"' src/main/services` is the list phase 3 works through.
2. **`readJson(path, contract, fallback)`** takes `{ assert: (data: unknown) => A }`
   and swallows every failure into `fallback`. Do not "fix" it into throwing:
   corrupt files are expected.
3. **`decodePlanFile` still returns an `Effect`** (`Effect.try` + `maaxError`),
   because `application.ts` consumes it with `yield*`. Phase 3 should make it a
   plain `PlanFile`-or-throw function; `plan-file.test.ts` then drops its
   `Effect.runPromise` wrapper (test unchanged otherwise).
4. **`decodeStageActivity`** has the same shape for the same reason.
5. **Every contract decoder is synchronous.** `Effect.tryPromise`/`Effect.try`
   around a decode is only there to convert a throw into a typed failure; when the
   surrounding `Effect.gen` becomes `async`, that becomes `try/catch` + `throw`.
6. **Renderer**: `desktop.ts`'s `resultSchemas` is typed
   `{ [C in CommandName]: { assert: (data) => CommandResults[C] } }`, so the table
   is compile-checked against `CommandResults` and `command()` needs no cast.
   Phase 5 keeps that table when it moves the file to `api/desktop.ts`.
7. **`ipc.ts` decodes before `run()`** (unchanged invariant): an invalid payload
   rejects the IPC promise with the `TraversalError` message instead of returning
   an `ok: false` envelope. `ipc.test.ts` pins it.
8. **Do not re-add `[Symbol.iterator]` to the error classes** and do not remove a
   `Effect.fail(` wrapper before the `Effect.gen` around it is gone — either half
   alone turns typed failures into defects.

## Verification

```
pnpm exec vitest run src/shared src/main/errors.test.ts src/main/ipc.test.ts \
  src/main/services src/renderer/src/effect/desktop.test.ts      # 41 files, 632 tests
pnpm exec vitest run --project node                              # 46 files, 670 tests (phase-1 baseline)
pnpm exec oxlint src/shared src/main src/renderer/src            # clean
pnpm exec oxfmt --check .                                        # clean
```

`pnpm typecheck` / `pnpm build` were not run (phase rule): `oxlint` here is
type-aware, so it type-checked every file above plus their importers.

No test was deleted except the temporary parity harness, and no expectation was
weakened except the wording rows in the table above.

DoD greps for this phase: `grep -rn 'from "effect"' src/shared/schemas.ts
src/shared/resource-version.ts src/main/errors.ts` is empty, and no Effect
Schema API call (`Schema.Struct`, `Schema.String`, `Schema.decode*`, `Schema.is`,
…) remains in them. A plain `grep "Schema\."` still matches
`typeof XSchema.infer` and `XSchema.array()`, which are ArkType, not Effect.
