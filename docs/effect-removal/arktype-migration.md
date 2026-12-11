# Effect Schema to ArkType 3

ArkType 3.0 replaces Effect Schema: definitions are TypeScript type syntax, and
the package is much smaller and faster than the Effect Schema runtime it
replaces. Consult `.agents/skills/arktype/` (SKILL.md plus
`references/migrating.md`, "Effect Schema" section) for anything not covered
here.

## One config file, imported first

Effect Schema removes undeclared keys and accepts an explicit `undefined` at an
optional key. ArkType does neither by default, so the project configures it once:

```ts
// src/shared/ark.ts
import { configure } from "arktype/config";

configure({
  // Effect Schema drops undeclared keys; keep that or the IPC boundary starts
  // passing through fields the contracts never declared.
  onUndeclaredKey: "delete",
  // tsconfig does not enable exactOptionalPropertyTypes, and Effect's
  // `Schema.optional` accepts `undefined` at a present key.
  exactOptionalPropertyTypes: false,
});
```

Import `./ark` at the top of `src/shared/schemas.ts` and of every module that
creates a Type (`src/main/ipc.ts`, `src/renderer/src/api/desktop.ts`). Because
`configure()` is global and must run before the first Type is created, keep that
import first: a module that creates Types before it would throw.

## Mapping

| Effect Schema | ArkType 3 |
| --- | --- |
| `Schema.Struct({ a: T })` | `type({ a: T })` (undeclared keys handled by config) |
| `Schema.String` / `Boolean` / `Unknown` | `"string"` / `"boolean"` / `"unknown"` |
| `Schema.NonEmptyString` | `"string >= 1"` |
| `Schema.Finite` | `"number"` |
| `Schema.Int` | `"number.integer"` |
| `Schema.Uint` | `"number.integer >= 0"` |
| `T.check(Schema.isGreaterThan(0))` | `type("number > 0")` or `T.narrow(n => n > 0)` |
| `Schema.Array(T)` / `.check(isMaxLength(n))` | `"T[]"` / `.atMostLength(n)` |
| `Schema.Literals(["a","b"])` | `"'a' | 'b'"` |
| `Schema.Union([A, B])` | `A.or(B)` |
| `Schema.NullOr(T)` | `"T | null"` |
| `Schema.optional(T)` | `"key?": "T"` (with the config above) |
| default value | `"key": "T = value"` |
| `Schema.Record(Schema.String, T)` | `"Record<string, T>"` |
| `Schema.TaggedStruct("log", {...})` | `type({ _tag: "'log'", ... })` |
| `Schema.Schema.Type<typeof X>` | `typeof X.infer` |
| `Schema.is(X)` | `X.allows(value)` |
| `Schema.TaggedError<...>()` | a plain `class` with a `_tag` field |

Values inside a definition object are strings (`type({ name: "string" })`); the
top-level definition may also be a string (`type("string >= 1")`). When a string
form is ambiguous (array bounds on composite elements, nested optionals), prefer
the method form (`.atMostLength`, `.narrow`, `.and`) and keep the string simple.

## Call sites

```ts
// before: throw on invalid
Schema.decodeUnknownSync(AppSettingsPatchSchema)(payload);
// after: throws TraversalError, which describeError already turns into a message
AppSettingsPatchSchema.assert(payload);

// before: decode, map failure into a domain error
yield* Schema.decodeUnknownEffect(AppSettingsSchema)(next).pipe(
  Effect.mapError((cause) => maaxError("设置内容无效", cause)),
);
// after
const decoded = AppSettingsSchema(next);
if (decoded instanceof type.errors) throw maaxError("设置内容无效", decoded.summary);
next = decoded;

// before: renderer event guard inside try/catch
listener(Schema.decodeUnknownSync(MaaxEventSchema)(raw));
// after: same shape, different error type
const event = MaaxEventSchema(raw);
if (event instanceof type.errors) {
  console.error("Dropped invalid renderer event", event.summary);
  return;
}
listener(event);
```

Rules:

- `X(data)` returns the parsed value or `type.errors`; it never throws.
  `X.assert(data)` throws `TraversalError`.
- `out.summary` is the one-line-per-error text for logs and `MaaxError.detail`;
  `out.issues` when a caller needs paths.
- No casts, no `any`, no `as unknown`. A signature that needs "some schema" takes
  `type.Any` or `{ assert: (data: unknown) => T }`.

## Parity check before deleting Effect Schema

`schemas.test.ts` is the safety net, but it does not cover every definition.

1. Convert one module's definitions at a time, keeping `effect` installed.
2. Add a temporary parity test that feeds the same literals through the old
   Schema and the new Type and asserts both agree on accept/reject and on the
   decoded value. Cover defaults, optional keys present as `undefined`,
   undeclared keys, boundary numbers (0, 1, -1, `Infinity`, `NaN`, 1.5), empty
   strings and arrays, and every member of `MaaxEventSchema`.
3. Delete the parity test together with the schemas it compared.
4. Do not change what a surviving test expects. If one has to change, the new
   behavior differs — record it in `notes/contracts.md`.

## Traps specific to this repo

- `src/main/services/json-store.ts` decodes persisted JSON and falls back to a
  default on failure. With ArkType that is `const out = X(parsed); out instanceof
  type.errors ? fallback : out` — the fallback must stay, corrupt files are
  expected.
- `IpcEnvelopeSchema` wraps `value: Schema.Unknown`; the envelope decode must
  keep confirming `ok: true | false` and the `error` shape.
- `activeCoreId` is optional and the settings patch accepts `null` to clear it;
  that `null` handling lives in code, not in the schema.
- Losing "extra keys are dropped" silently changes what the renderer sees after a
  round trip; the config above is what keeps it.

## Verified differences (measured 2026-12, arktype 3.0.6 vs effect 4.1.4)

Checked directly, not assumed:

| Case | Effect Schema | ArkType 3 | Action |
| --- | --- | --- | --- |
| undeclared keys in a struct | dropped | dropped (with `onUndeclaredKey: "delete"`) | none |
| optional key present as `undefined` | **kept** as `b: undefined` | **key removed** | accept; JSON and structured-clone consumers see no difference, but do not write a test that deep-equals the old output |
| array passed where a `Record` is expected | **rejected** ("Expected object") | **accepted** (arrays are objects) | add `.narrow((value) => !Array.isArray(value))`; both `Schema.Record` sites need it (`TaskConfig.params`, `ToolsState`) |
| `Schema.Finite` with `Infinity` | rejected | rejected | none |
| `Schema.Number` with `NaN` | accepted | rejected by `"number"` | not used in this repo |
| `TaggedStruct` with an extra key | dropped | dropped | none |
| `Schema.Int` with 1.5 | rejected | rejected by `"number.integer"` | none |
| `Schema.NonEmptyString` with `""` | rejected | rejected by `"string >= 1"` | none |
| `Schema.optional` default `"key": "T = x"` | applied when absent **and** when `undefined` | applied in both cases | none |

Other confirmed API facts: `type.errors` is the `ArkErrors` class (`x instanceof type.errors`);
`Type.assert()` throws `TraversalError` whose `message` is the same text as `out.summary`;
`.allows(value)` returns a boolean; `"number > 0"`, `"string[] <= 2"`, `"number[] >= 1"`
parse as expected; recursive Types need `scope()`; `.narrow(fn)` reports
"must be valid according to an anonymous predicate", so pass a message where the
user sees it.

Message wording changes are expected (`must be "log"`, `must be non-empty`,
`must be at most 2 items`). `describeError` surfaces `message`/`summary`; tests
that assert error text must be updated together with the conversion, and each
such test belongs in the same delivery as the schema it covers.
