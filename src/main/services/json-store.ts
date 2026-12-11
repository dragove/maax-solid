import { Effect } from "effect";
import { FileSystem } from "effect/FileSystem";
import { dirname } from "node:path";

/**
 * Read JSON with a contract; corrupt or missing files fall back gracefully.
 *
 * `contract` is an ArkType Type: `assert` throws a `TraversalError` for a
 * corrupt file, which becomes the fallback instead of an error.
 */
export const readJson = <A>(
  path: string,
  contract: { readonly assert: (data: unknown) => A },
  fallback: A,
): Effect.Effect<A, never, FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem;
    const exists = yield* fs.exists(path).pipe(Effect.orElseSucceed(() => false));
    if (!exists) return fallback;

    const text = yield* fs.readFileString(path).pipe(Effect.orElseSucceed(() => undefined));
    if (text === undefined) return fallback;

    const parsed = yield* Effect.try(() => JSON.parse(text) as unknown).pipe(Effect.orElseSucceed(() => undefined));
    if (parsed === undefined) return fallback;

    return yield* Effect.try(() => contract.assert(parsed)).pipe(Effect.orElseSucceed(() => fallback));
  });

/** Write JSON through a temporary sibling file, then rename atomically. */
export const writeJson = <A>(path: string, value: A): Effect.Effect<void, never, FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem;
    const directory = dirname(path);
    yield* fs.makeDirectory(directory, { recursive: true }).pipe(Effect.orElseSucceed(() => undefined));
    const text = JSON.stringify(value, null, 2);
    const temp = `${path}.${process.pid}.tmp`;
    yield* fs.writeFileString(temp, text).pipe(Effect.orElseSucceed(() => undefined));
    yield* fs.rename(temp, path).pipe(Effect.orElseSucceed(() => undefined));
  });
