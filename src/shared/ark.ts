import { type Traversal } from "arktype";
import { configure } from "arktype/config";

/**
 * Project-wide ArkType configuration.
 *
 * `configure` is global and only applies to Types created *after* it runs, so
 * this module must be imported before the first `type(...)` call. Every module
 * that defines a contract imports it first.
 *
 * Both options keep the behavior the Effect Schema contracts had:
 *
 * - undeclared keys are dropped, so the IPC boundary never passes through
 *   fields a contract did not declare;
 * - `undefined` is accepted at an optional key and a default replaces it, which
 *   is what `Schema.optional` did (tsconfig does not enable
 *   `exactOptionalPropertyTypes`).
 */
configure({
  onUndeclaredKey: "delete",
  exactOptionalPropertyTypes: false,
});

/**
 * `.narrow()` predicate for an object contract.
 *
 * ArkType matches an array against an object whose keys are all optional, and
 * against any `Record`; Effect Schema rejected one there. The narrow runs after
 * undeclared keys are deleted, so the value it sees is still the caller's
 * array, not a copy.
 */
export const objectOnly = (value: object, ctx: Traversal): boolean =>
  !Array.isArray(value) || ctx.mustBe("an object, not an array");
