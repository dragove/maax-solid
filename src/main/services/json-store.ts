import { readJsonFile, writeJsonFile } from "./json-file";

/**
 * Read JSON through a contract; a missing, corrupt or non-conforming file is
 * not an error, it means "use the fallback".
 *
 * `contract` is an ArkType Type: `assert` throws a `TraversalError` for a
 * corrupt file, which becomes the fallback instead of an error.
 */
export const readJson = async <A>(
  path: string,
  contract: { assert: (data: unknown) => A },
  fallback: A,
): Promise<A> => {
  const parsed = await readJsonFile(path);
  if (parsed === undefined) return fallback;

  try {
    return contract.assert(parsed);
  } catch {
    return fallback;
  }
};

/**
 * Write JSON through a temporary sibling file, then rename atomically.
 *
 * Failures stay silent: a store that cannot persist keeps its in-memory value
 * and the app stays usable. Callers that must know about a failed write need an
 * explicit API.
 */
export const writeJson = async <A>(path: string, value: A): Promise<void> => {
  try {
    await writeJsonFile(path, value);
  } catch (error) {
    console.error("Failed to persist JSON file", path, error);
  }
};
