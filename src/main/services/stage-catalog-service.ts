import type { StageCatalog as StageCatalogData } from "../../shared/schemas";
import { maaxError } from "../errors";
import {
  activityStageEntries,
  clientKeyFor,
  decodeStageActivity,
  permanentStageEntries,
  STAGE_ACTIVITY_URL,
  type StageActivityResult,
} from "./stage-catalog";
import type { SettingsApi } from "./settings";

/** The activity list changes on maintenance days, not per request. */
const CACHE_TTL_MS = 10 * 60_000;
const FETCH_TIMEOUT_MS = 20_000;

export interface StageCatalogApi {
  /** Permanent recommendations plus whatever activity windows are open now. */
  readonly catalog: () => Promise<StageCatalogData>;
}

interface StageCache {
  readonly key: string;
  readonly at: number;
  readonly catalog: StageCatalogData;
}

export interface StageCatalogDeps {
  readonly settings: SettingsApi;
}

/** Construction holds no cache and touches no file, so it is synchronous. */
export const createStageCatalogService = (deps: StageCatalogDeps): StageCatalogApi => {
  const { settings } = deps;
  let cache: StageCache | undefined;

  const fetchActivity = async (client: string, locale: string, now: number): Promise<StageActivityResult> => {
    let raw: unknown;
    try {
      const response = await fetch(STAGE_ACTIVITY_URL, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      raw = await response.json();
    } catch (cause) {
      throw maaxError("活动关卡获取失败", cause);
    }
    const data = decodeStageActivity(raw);
    return { entries: activityStageEntries(data, client, locale, now) };
  };

  const catalog = async (): Promise<StageCatalogData> => {
    const current = settings.get();
    const locale = current.locale;
    const client = clientKeyFor(current.clientType);
    const key = `${client}:${locale}`;
    const at = Date.now();
    if (cache !== undefined && cache.key === key && at - cache.at < CACHE_TTL_MS) return cache.catalog;

    const permanent = permanentStageEntries(locale);
    const fallback: StageActivityResult = {
      entries: [],
      warning: locale === "zh-CN" ? "已显示常驻推荐关卡。" : "Showing permanent stage recommendations only.",
    };
    // One unreachable or unreadable activity list must not hide the permanent
    // recommendations, so the fallback is part of the answer.
    const activity = await fetchActivity(client, locale, at).catch(() => fallback);
    const next: StageCatalogData = {
      entries: [permanent[0]!, ...activity.entries, ...permanent.slice(1)],
      updatedAt: Date.now(),
      ...(activity.warning === undefined ? {} : { warning: activity.warning }),
    };
    cache = { key, at: Date.now(), catalog: next };
    return next;
  };

  return { catalog };
};
