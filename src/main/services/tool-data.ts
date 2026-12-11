import { type } from "arktype";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { CoreInfo, RecruitmentData, RecruitmentOperator, ToolSnapshot, ToolsState } from "../../shared/schemas";
import { ToolsStateSchema } from "../../shared/schemas";
import { RECRUITMENT_TAG_EN } from "../../shared/recruitment";
import { parseDepotDetails, parseOperBoxDetails, type DepotItemIndex } from "../../shared/tools";
import { maaxError } from "../errors";
import { readJsonFile, writeJsonFile } from "./json-file";
import type { AppPathInfo } from "./paths";
import type { SettingsApi } from "./settings";

const asString = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const asTags = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((tag): tag is string => typeof tag === "string") : [];
/** JSON.parse is untyped; every file read here stays `unknown` until it is checked. */
const parseJson = (text: string): unknown => JSON.parse(text);
/** One property of an untrusted JSON value, without asserting the value's shape. */
const readProperty = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
const asArray = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);
const asItemEntry = (value: unknown): { readonly name?: string; readonly classifyType?: string } => {
  const name = asString(readProperty(value, "name"));
  const classifyType = asString(readProperty(value, "classifyType"));
  return {
    ...(name === undefined ? {} : { name }),
    ...(classifyType === undefined ? {} : { classifyType }),
  };
};

/**
 * The only core-registry call this store makes: a synchronous in-memory list.
 * `createCoreRegistry` returns a `CoreRegistryApi` whose `list` is exactly this,
 * so the composition root passes its registry straight through.
 */
export interface CoreLookup {
  readonly list: () => ReadonlyArray<CoreInfo>;
}

export interface ToolDataApi {
  readonly state: () => ToolsState;
  readonly recruitment: (core: CoreInfo) => Promise<RecruitmentData>;
  /** Parse and persist one recognition callback frame for a device. */
  readonly apply: (
    deviceId: string,
    what: string,
    details: Record<string, unknown>,
  ) => Promise<ToolSnapshot | undefined>;
  readonly clear: (deviceId: string) => Promise<void>;
}

export interface ToolDataDeps {
  readonly paths: AppPathInfo;
  readonly registry: CoreLookup;
  readonly settings: SettingsApi;
}

const decodeState = (raw: unknown): ToolsState => {
  if (raw === undefined) return {};
  const parsed = ToolsStateSchema(raw);
  return parsed instanceof type.errors ? {} : parsed;
};

/**
 * The last OperBox/Depot snapshots per device plus the public recruitment data.
 *
 * Construction reads the file; `state` is a synchronous read, `recruitment`
 * and `apply` touch the disk.
 */
export const createToolData = async ({ paths, registry, settings }: ToolDataDeps): Promise<ToolDataApi> => {
  let current: ToolsState = decodeState(await readJsonFile(paths.toolsFile));
  let chain: Promise<void> = Promise.resolve();
  let itemIndexCache: { readonly root: string; readonly mtimeMs: number; readonly index: DepotItemIndex } | undefined;
  let recruitmentCache: { readonly root: string; readonly stamp: string; readonly data: RecruitmentData } | undefined;

  const persist = (state: ToolsState): Promise<void> => {
    chain = chain
      .then(() => writeJsonFile(paths.toolsFile, state))
      .catch((error: unknown) => console.warn("Failed to persist tool snapshots", error));
    return chain;
  };

  const activeCore = (): CoreInfo | undefined => {
    const config = settings.get();
    const ready = registry.list().filter((core) => core.status === "ready");
    return config.activeCoreId ? ready.find((core) => core.id === config.activeCoreId) : ready[0];
  };

  const readItemIndex = async (root: string): Promise<DepotItemIndex> => {
    const path = join(root, "resource", "item_index.json");
    const info = await stat(path).catch(() => undefined);
    if (!info) return {};
    if (itemIndexCache?.root === root && itemIndexCache.mtimeMs === info.mtimeMs) return itemIndexCache.index;
    const raw = await readFile(path, "utf8")
      .then((text) => parseJson(text))
      .catch(() => undefined);
    const index: DepotItemIndex = {};
    if (typeof raw === "object" && raw !== null) {
      for (const itemId of Object.keys(raw)) {
        const value = readProperty(raw, itemId);
        if (typeof value !== "object" || value === null) continue;
        index[itemId] = asItemEntry(value);
      }
    }
    itemIndexCache = { root, mtimeMs: info.mtimeMs, index };
    return index;
  };

  const recruitment = async (core: CoreInfo): Promise<RecruitmentData> => {
    const recruitmentPath = join(core.resourcePath, "recruitment.json");
    const battlePath = join(core.resourcePath, "battle_data.json");
    const [recruitmentInfo, battleInfo] = await Promise.all([
      stat(recruitmentPath).catch(() => undefined),
      stat(battlePath).catch(() => undefined),
    ]);
    if (!recruitmentInfo) throw maaxError("当前核心缺少 recruitment.json，无法计算公开招募");
    const stamp = `${recruitmentInfo.mtimeMs}:${battleInfo?.mtimeMs ?? 0}`;
    if (recruitmentCache?.root === core.root && recruitmentCache.stamp === stamp) return recruitmentCache.data;

    // A rejected read must become the user-visible message, not a raw
    // SyntaxError, so both reads happen together inside one try.
    let recruitmentRaw: unknown;
    let battleRaw: unknown;
    try {
      [recruitmentRaw, battleRaw] = await Promise.all([
        readFile(recruitmentPath, "utf8").then(parseJson),
        battleInfo ? readFile(battlePath, "utf8").then(parseJson) : Promise.resolve(undefined),
      ]);
    } catch (cause) {
      throw maaxError("无法读取公开招募数据", cause);
    }

    const chars = readProperty(battleRaw, "chars");
    const operators: RecruitmentOperator[] = [];
    for (const entry of asArray(readProperty(recruitmentRaw, "operators"))) {
      const id = asString(readProperty(entry, "id"));
      const name = asString(readProperty(entry, "name"));
      if (!id || !name) continue;
      const rarity = Number(readProperty(entry, "rarity"));
      operators.push({
        id,
        name,
        nameEn: asString(readProperty(readProperty(chars, id), "name_en")) ?? name,
        rarity: Number.isFinite(rarity) ? Math.max(1, Math.round(rarity)) : 1,
        tags: asTags(readProperty(entry, "tags")),
      });
    }
    // The file's tag map is the authoritative tag list; derive from
    // operators only if an older core omits it.
    const tagSource = readProperty(recruitmentRaw, "tags");
    const tagMap = typeof tagSource === "object" && tagSource !== null ? tagSource : undefined;
    const tagNames =
      tagMap && Object.keys(tagMap).length > 0
        ? Object.keys(tagMap)
        : [...new Set(operators.flatMap((operator) => operator.tags))];
    const data: RecruitmentData = {
      coreId: core.id,
      tags: tagNames.map((name) => ({ name, nameEn: RECRUITMENT_TAG_EN[name] ?? name })),
      operators,
      updatedAt: Date.now(),
    };
    recruitmentCache = { root: core.root, stamp, data };
    return data;
  };

  /**
   * Merge one kind into a device's snapshot and persist it. There is no await
   * between reading the state and writing it back, so two callbacks from
   * different devices cannot overwrite each other.
   */
  const merge = async (deviceId: string, kind: ToolSnapshot): Promise<ToolSnapshot> => {
    const merged: ToolSnapshot = { ...current[deviceId], ...kind };
    current = { ...current, [deviceId]: merged };
    await persist(current);
    return merged;
  };

  const apply = async (
    deviceId: string,
    what: string,
    details: Record<string, unknown>,
  ): Promise<ToolSnapshot | undefined> => {
    if (what === "OperBoxInfo") {
      const operbox = parseOperBoxDetails(details);
      return operbox ? merge(deviceId, { operbox }) : undefined;
    }
    if (what !== "DepotInfo") return undefined;
    const core = activeCore();
    const index = core ? await readItemIndex(core.root) : {};
    const depot = parseDepotDetails(details, index);
    return depot ? merge(deviceId, { depot }) : undefined;
  };

  const clear = async (deviceId: string): Promise<void> => {
    if (current[deviceId] === undefined) return;
    const next = { ...current };
    delete next[deviceId];
    current = next;
    await persist(next);
  };

  return { state: () => current, recruitment, apply, clear };
};
