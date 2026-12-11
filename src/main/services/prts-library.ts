import { copilotKindFromStageId } from "../../shared/copilot-kind";
import type {
  CopilotDetail,
  CopilotLevel,
  CopilotResolveResult,
  CopilotSearchItem,
  CopilotSearchResult,
  CopilotSetSearchResult,
} from "../../shared/schemas";
import { maaxError } from "../errors";
import {
  readCopilotDetail,
  resolveCopilot,
  searchCopilot,
  searchCopilotByIds,
  searchCopilotSets,
  type CopilotSearchParams,
  type CopilotSetSearchParams,
} from "./copilot";
import { findLevel, levelCachePath, LevelCatalogue, type LevelEntry } from "./level-catalog";
import type { AppPathInfo } from "./paths";
import { PrtsClient } from "./prts";

/**
 * Copilot browser backend: one shared, rate-limited client plus a disk-cached
 * stage catalogue. Every lookup the UI performs funnels through here, so the
 * community API sees at most one request per gap no matter how the panel is used.
 */
export interface PrtsLibraryApi {
  readonly search: (params: CopilotSearchParams) => Promise<CopilotSearchResult>;
  /** Copilot sets ("作业集"): a curated list of assignment ids. */
  readonly setSearch: (params: CopilotSetSearchParams) => Promise<CopilotSetSearchResult>;
  /** Assignment summaries behind the ids one set lists, in the set's order. */
  readonly setItems: (ids: ReadonlyArray<number>) => Promise<ReadonlyArray<CopilotSearchItem>>;
  readonly levels: (query: string) => Promise<ReadonlyArray<CopilotLevel>>;
  readonly resolve: (input: string) => Promise<CopilotResolveResult>;
  /** Read the downloaded JSON of a batch entry; `null` when it is gone or unreadable. */
  readonly detail: (filename: string) => Promise<CopilotDetail | null>;
  /** Like a PRTS assignment; a local file (id 0) is a no-op. */
  readonly like: (copilotId: number) => Promise<void>;
}

/** Construction only builds the client and the catalogue handle, so it is synchronous. */
export const createPrtsLibrary = (deps: { readonly paths: AppPathInfo }): PrtsLibraryApi => {
  const { paths } = deps;
  const client = new PrtsClient();
  const catalogue = new LevelCatalogue(client, levelCachePath(paths.cacheDir));

  const loadEntries = async (): Promise<ReadonlyArray<LevelEntry>> => {
    try {
      return await catalogue.load();
    } catch (cause) {
      throw maaxError("无法获取 PRTS 关卡数据", cause);
    }
  };

  /** Both lookups below need every stage id → display code. */
  const codesFor = (entries: ReadonlyArray<LevelEntry>): Map<string, string> =>
    new Map(entries.map((entry) => [entry.stageId, entry.code]));

  const search = async (params: CopilotSearchParams): Promise<CopilotSearchResult> => {
    const entries = await loadEntries();
    const codes = codesFor(entries);

    // A user types `1-7` or `YW-EX-3`; the API filters on `main_01-07`.
    let stage = params.stage?.trim();
    if (stage !== undefined && stage !== "") {
      const resolved = findLevel(entries, stage);
      if (resolved) stage = resolved.stageId;
    }
    try {
      return await searchCopilot(client, { ...params, ...(stage ? { stage } : { stage: undefined }) }, codes);
    } catch (cause) {
      throw maaxError("作业搜索失败", cause);
    }
  };

  const levels = async (query: string): Promise<ReadonlyArray<CopilotLevel>> => {
    try {
      return await catalogue.search(query);
    } catch (cause) {
      throw maaxError("无法获取 PRTS 关卡数据", cause);
    }
  };

  // The path comes from saved batch entries, so the folder check lives in the
  // reader itself; a missing file is a normal "no detail" answer, not an error.
  const detail = (filename: string): Promise<CopilotDetail | null> => readCopilotDetail(filename, paths.copilotDir);

  const like = async (copilotId: number): Promise<void> => {
    if (!Number.isSafeInteger(copilotId) || copilotId <= 0) return;
    try {
      await client.postJson("/copilot/rating", { id: copilotId, rating: "Like" });
    } catch (cause) {
      throw maaxError("点赞失败", cause);
    }
  };

  const setSearch = async (params: CopilotSetSearchParams): Promise<CopilotSetSearchResult> => {
    try {
      return await searchCopilotSets(client, params);
    } catch (cause) {
      throw maaxError("作业集搜索失败", cause);
    }
  };

  // A set only stores ids; expanding it fetches the summaries behind them.
  const setItems = async (ids: ReadonlyArray<number>): Promise<ReadonlyArray<CopilotSearchItem>> => {
    const codes = codesFor(await loadEntries());
    try {
      return await searchCopilotByIds(client, ids, codes);
    } catch (cause) {
      throw maaxError("读取作业集内容失败", cause);
    }
  };

  const resolve = async (input: string): Promise<CopilotResolveResult> => {
    let result: CopilotResolveResult;
    try {
      result = await resolveCopilot(input, paths.copilotDir, client);
    } catch (cause) {
      throw maaxError(cause instanceof Error ? cause.message : String(cause));
    }
    // Assignments carry the internal stage id; show the familiar code.
    const entries = await catalogue.load().catch(() => []);
    return {
      ...result,
      items: result.items.map((item) => {
        const entry = findLevel(entries, item.stage);
        // The SSS protocol marks itself; Paradox and SSS maps are recognised by
        // the catalogue's stage-id prefix. The marker wins when a brand new map
        // is not in the cached catalogue yet.
        const kind =
          item.kind === "sss" || item.kind === "paradox" ? item.kind : copilotKindFromStageId(entry?.stageId);
        return { ...item, kind, stage: entry?.code || item.stage };
      }),
    };
  };

  return { search, levels, resolve, detail, like, setSearch, setItems };
};
