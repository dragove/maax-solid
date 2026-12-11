import { join } from "node:path";
import type { OperatorAvatar, OperatorEntry, RoguelikeOperator } from "../../shared/schemas";
import { maaxError } from "../errors";
import type { CoreRegistryApi } from "./core-registry";
import { OperatorCatalogue } from "./operator-catalog";
import {
  AVATAR_LIMIT,
  avatarPath,
  isAvatarId,
  mergeRoguelikeOperators,
  readStartingOperators,
} from "./roguelike-catalog";
import type { SettingsApi } from "./settings";

/**
 * Operator data for the pickers, read from the active core's resource tree.
 *
 * Everything here is best-effort: a missing core, a missing file or malformed
 * JSON must leave the form usable, so searches throw while the suggestion lists
 * degrade to empty.
 */
export interface OperatorLibraryApi {
  readonly search: (query: string) => Promise<ReadonlyArray<OperatorEntry>>;
  readonly roguelike: (theme: string) => Promise<ReadonlyArray<RoguelikeOperator>>;
  /** Synchronous: the avatars are decoded from local files and cached in memory. */
  readonly avatars: (ids: ReadonlyArray<string>) => ReadonlyArray<OperatorAvatar>;
  /**
   * Names the active core knows, used only to decide whether a downloaded
   * assignment needs the elite-requirement repair: MaaCore skips its check for
   * operators missing from the core's own battle data.
   */
  readonly knownNames: () => Promise<Set<string> | undefined>;
}

/**
 * Decodes `resource/template/avatar/<id>.png` into a small data URL. The
 * implementation lives at the application layer (`nativeImage`), because
 * services do not import `electron`.
 */
export interface OperatorImageSource {
  readonly avatar: (path: string) => string | undefined;
}

export interface OperatorLibraryDeps {
  readonly settings: SettingsApi;
  readonly registry: CoreRegistryApi;
  readonly images: OperatorImageSource;
}

export const createOperatorLibrary = (deps: OperatorLibraryDeps): OperatorLibraryApi => {
  const { settings, registry, images } = deps;
  const catalogue = new OperatorCatalogue();
  const avatarCache = new Map<string, string>();

  /**
   * Operators come from the active core's `resource/battle_data.json`, so the
   * list always matches the installed game data and costs no request.
   */
  const activeResourceRoot = (): string | undefined => {
    const current = settings.get();
    const ready = registry.list().filter((core) => core.status === "ready");
    const active = current.activeCoreId ? ready.find((core) => core.id === current.activeCoreId) : ready[0];
    return active === undefined ? undefined : join(active.root, "resource");
  };

  const search = async (query: string): Promise<ReadonlyArray<OperatorEntry>> => {
    const root = activeResourceRoot();
    if (root === undefined) throw maaxError("没有可用的核心，无法读取干员数据");
    try {
      return await catalogue.search(root, query);
    } catch (cause) {
      throw maaxError("无法读取干员数据", cause);
    }
  };

  const roguelike = async (theme: string): Promise<ReadonlyArray<RoguelikeOperator>> => {
    const root = activeResourceRoot();
    if (root === undefined) return [];
    const data = await catalogue.load(root).catch(() => undefined);
    if (data === undefined) return [];
    const recommended = await readStartingOperators(root, theme).catch(() => []);
    return mergeRoguelikeOperators(data, recommended);
  };

  /**
   * Downscaled avatars for the picker. `resource/template/avatar/<id>.png`
   * ships with the resource tree but only covers part of the catalogue, and a
   * hand-written custom name has no id at all, so the caller must render a
   * fallback badge for anything missing from the answer.
   */
  const avatars = (ids: ReadonlyArray<string>): ReadonlyArray<OperatorAvatar> => {
    const root = activeResourceRoot();
    if (root === undefined) return [];
    const unique = [...new Set(ids.filter(isAvatarId))].slice(0, AVATAR_LIMIT);
    return unique.flatMap((id) => {
      const key = `${root}|${id}`;
      const cached = avatarCache.get(key);
      if (cached !== undefined) return [{ id, dataUrl: cached }];
      const dataUrl = images.avatar(avatarPath(root, id));
      if (dataUrl === undefined) return [];
      avatarCache.set(key, dataUrl);
      return [{ id, dataUrl }];
    });
  };

  const knownNames = async (): Promise<Set<string> | undefined> => {
    const root = activeResourceRoot();
    if (root === undefined) return undefined;
    const data = await catalogue.load(root).catch(() => undefined);
    if (data === undefined) return undefined;
    const names = new Set<string>();
    for (const entry of data.entries) {
      names.add(entry.name);
      if (entry.nameEn !== "") names.add(entry.nameEn);
    }
    return names;
  };

  return { search, roguelike, avatars, knownNames };
};
