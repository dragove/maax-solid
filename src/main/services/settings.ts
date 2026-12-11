import { type } from "arktype";
import { mkdir } from "node:fs/promises";
import { AppSettingsSchema, DEFAULT_SETTINGS, type AppSettings, type AppSettingsPatch } from "../../shared/schemas";
import type { EventBus } from "../events";
import { maaxError } from "../errors";
import type { AppPathInfo } from "./paths";
import { readJson, writeJson } from "./json-store";

export interface SettingsApi {
  readonly get: () => AppSettings;
  readonly update: (patch: AppSettingsPatch) => Promise<AppSettings>;
}

export interface SettingsDeps {
  readonly paths: AppPathInfo;
  readonly bus: EventBus;
}

/**
 * The single settings object the whole app reads.
 *
 * Construction reads the file, so the factory is async; afterwards `get` is a
 * synchronous read of the in-memory value.
 */
export const createSettings = async ({ paths, bus }: SettingsDeps): Promise<SettingsApi> => {
  await mkdir(paths.configDir, { recursive: true }).catch(() => undefined);

  // A file written before a setting existed must keep the settings it does
  // carry, so the stored object is merged onto the defaults before it is
  // validated. A file that is not a JSON object at all loads the defaults.
  const stored = await readJson<unknown>(paths.settingsFile, type("unknown"), undefined);
  const overrides = typeof stored === "object" && stored !== null && !Array.isArray(stored) ? stored : {};
  const candidate: unknown = { ...DEFAULT_SETTINGS, ...overrides };
  const decoded = AppSettingsSchema(candidate);
  let current: AppSettings = decoded instanceof type.errors ? DEFAULT_SETTINGS : decoded;

  const update = async (patch: AppSettingsPatch): Promise<AppSettings> => {
    // Read, merge and assign without an await in between: two patches cannot
    // lose each other. The write comes after the in-memory value is settled.
    const next: Record<string, unknown> = { ...current, ...patch };
    if (patch.activeCoreId === null) delete next.activeCoreId;
    const merged = AppSettingsSchema(next);
    if (merged instanceof type.errors) throw maaxError("设置内容无效", merged.summary);
    current = merged;
    // The window reloads from disk on this event, so the file must already
    // hold the new value when it fires.
    await writeJson(paths.settingsFile, merged);
    bus.emit({ _tag: "settings-updated", settings: merged });
    return merged;
  };

  return { get: () => current, update };
};
