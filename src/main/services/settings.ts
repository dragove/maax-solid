import { Context, Effect, Layer, Ref, Schema } from "effect";
import { FileSystem } from "effect/FileSystem";
import { AppSettingsSchema, DEFAULT_SETTINGS, type AppSettings, type AppSettingsPatch } from "../../shared/schemas";
import { EventBus } from "../events";
import { maaxError } from "../errors";
import { AppPaths } from "./paths";
import { readJson, writeJson } from "./json-store";

export interface SettingsApi {
  readonly get: Effect.Effect<AppSettings>;
  readonly update: (patch: AppSettingsPatch) => Effect.Effect<AppSettings, import("../errors").MaaxError>;
}

export class Settings extends Context.Service<Settings, SettingsApi>()("maax/Settings") {}

export const SettingsLive: Layer.Layer<Settings, never, AppPaths | FileSystem | EventBus> = Layer.effect(
  Settings,
  Effect.gen(function* () {
    const paths = yield* AppPaths;
    const fs = yield* FileSystem;
    yield* fs.makeDirectory(paths.configDir, { recursive: true }).pipe(Effect.orElseSucceed(() => undefined));

    const bus = yield* EventBus;
    // A file written before a setting existed must keep the settings it does
    // carry, so the stored object is merged onto the defaults before it is
    // validated. A file that is not a JSON object at all loads the defaults.
    const stored = yield* readJson<unknown>(paths.settingsFile, Schema.Unknown, undefined);
    const overrides = typeof stored === "object" && stored !== null && !Array.isArray(stored) ? stored : {};
    const candidate: unknown = { ...DEFAULT_SETTINGS, ...overrides };
    const loaded = yield* Schema.decodeUnknownEffect(AppSettingsSchema)(candidate).pipe(
      Effect.orElseSucceed(() => DEFAULT_SETTINGS),
    );
    const settingsRef = yield* Ref.make<AppSettings>(loaded);

    const persist = (value: AppSettings) =>
      writeJson(paths.settingsFile, value).pipe(Effect.asVoid, Effect.provideService(FileSystem, fs));

    const update = (patch: AppSettingsPatch) =>
      Effect.gen(function* () {
        const current = yield* Ref.get(settingsRef);
        const next: Record<string, unknown> = { ...current, ...patch };
        if (patch.activeCoreId === null) delete next.activeCoreId;
        const decoded = yield* Schema.decodeUnknownEffect(AppSettingsSchema)(next).pipe(
          Effect.mapError((cause) => maaxError("设置内容无效", cause)),
        );
        yield* Ref.set(settingsRef, decoded);
        yield* persist(decoded);
        bus.emit({ _tag: "settings-updated", settings: decoded });
        return decoded;
      });

    const api: SettingsApi = {
      get: Ref.get(settingsRef),
      update,
    };
    return api;
  }),
);
