import { type } from "arktype";
import { summarizeRuns } from "../../shared/history";
import { RunHistoryEntrySchema, type RunHistory as RunHistoryData, type RunHistoryEntry } from "../../shared/schemas";
import { readJsonFile, writeJsonFile } from "./json-file";
import type { AppPathInfo } from "./paths";

const KEEP = 500;
const SHOWN = 100;

export interface RunHistoryApi {
  readonly result: () => RunHistoryData;
  readonly add: (entry: RunHistoryEntry) => Promise<RunHistoryData>;
  readonly clear: () => Promise<RunHistoryData>;
}

export interface RunHistoryDeps {
  readonly paths: AppPathInfo;
}

/**
 * The run log: newest first on disk, the newest 100 shown and all of them
 * summarised. Construction reads the file; `result` is a synchronous read.
 */
export const createRunHistory = async ({ paths }: RunHistoryDeps): Promise<RunHistoryApi> => {
  const decode = (raw: unknown): ReadonlyArray<RunHistoryEntry> => {
    if (raw === undefined) return [];
    const parsed = RunHistoryEntrySchema.array()(raw);
    return parsed instanceof type.errors ? [] : parsed;
  };

  const loaded = decode(await readJsonFile(paths.historyFile));
  let entries: ReadonlyArray<RunHistoryEntry> = loaded;
  // Every write is serialized so two quick completions cannot interleave.
  let chain: Promise<void> = Promise.resolve();

  const persist = (value: ReadonlyArray<RunHistoryEntry>): Promise<void> => {
    chain = chain
      .then(() => writeJsonFile(paths.historyFile, [...value]))
      .catch((error: unknown) => console.warn("Failed to persist run history", error));
    return chain;
  };

  const result = (): RunHistoryData => ({
    entries: entries.slice(0, SHOWN),
    stats: summarizeRuns(entries),
  });

  const add = async (entry: RunHistoryEntry): Promise<RunHistoryData> => {
    // Read, replace and assign without an await in between: two devices can
    // finish at the same time and neither entry may overwrite the other.
    entries = [entry, ...entries.filter((item) => item.id !== entry.id)].slice(0, KEEP);
    await persist(entries);
    return result();
  };

  const clear = async (): Promise<RunHistoryData> => {
    entries = [];
    await persist([]);
    return result();
  };

  return { result, add, clear };
};
