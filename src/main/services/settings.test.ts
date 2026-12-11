/* oxlint-disable effecttsgo/unstable-api-usage -- the harness builds the Node FileSystem layer, which owns that boundary. */
import { layer as NodeFileSystemLayer } from "@effect/platform-node/NodeFileSystem";
import { Effect, Layer } from "effect";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, type AppSettings, type AppSettingsPatch } from "../../shared/schemas";
import { EventBus, EventBusLive } from "../events";
import type { MaaxError } from "../errors";
import { AppPaths, type AppPathInfo } from "./paths";
import { Settings, SettingsLive } from "./settings";

// `paths.ts` builds `AppPathsLive` while it is imported; that layer is not used here.
vi.mock("electron", () => ({ app: { getPath: () => "/maax-test-user-data" } }));

const appPaths = (userData: string): AppPathInfo => {
  const configDir = join(userData, "config");
  return {
    userData,
    configDir,
    coresDir: join(userData, "cores"),
    coresFile: join(configDir, "cores.json"),
    settingsFile: join(configDir, "settings.json"),
    workspaceFile: join(configDir, "workspace.json"),
    logsDir: join(userData, "logs"),
    maaDir: join(userData, "maa"),
    cacheDir: join(userData, "cache"),
    resourceBackupsDir: join(userData, "resource-backups"),
    copilotDir: join(userData, "copilot"),
    copilotSetupFile: join(configDir, "copilot.json"),
    historyFile: join(configDir, "history.json"),
    schedulesFile: join(configDir, "schedules.json"),
    toolsFile: join(configDir, "tools.json"),
  };
};

const testLayer = (userData: string) =>
  SettingsLive.pipe(
    Layer.provideMerge(EventBusLive),
    Layer.provideMerge(NodeFileSystemLayer),
    Layer.provideMerge(Layer.succeed(AppPaths, appPaths(userData))),
  );

let root = "";

const run = <A, E>(effect: Effect.Effect<A, E, Settings | EventBus>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(testLayer(root))));

const settingsFile = (): string => join(root, "config", "settings.json");

const storeRaw = async (value: unknown): Promise<void> => {
  await mkdir(join(root, "config"), { recursive: true });
  await writeFile(settingsFile(), typeof value === "string" ? value : JSON.stringify(value), "utf8");
};

const readStored = async (): Promise<unknown> => JSON.parse(await readFile(settingsFile(), "utf8"));

const get = (): Effect.Effect<AppSettings, never, Settings> =>
  Effect.gen(function* () {
    return yield* (yield* Settings).get;
  });

const update = (patch: AppSettingsPatch): Effect.Effect<AppSettings, MaaxError, Settings> =>
  Effect.gen(function* () {
    return yield* (yield* Settings).update(patch);
  });

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "maax-settings-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("loading", () => {
  it("returns the defaults when no file exists", async () => {
    await expect(run(get())).resolves.toEqual(DEFAULT_SETTINGS);
  });

  it("returns a stored file unchanged", async () => {
    const stored: AppSettings = { ...DEFAULT_SETTINGS, theme: "light", adbPath: "/opt/adb", closeToTray: false };
    await storeRaw(stored);
    await expect(run(get())).resolves.toEqual(stored);
  });

  it("falls back to the defaults when the file is not JSON", async () => {
    await storeRaw("{ broken");
    await expect(run(get())).resolves.toEqual(DEFAULT_SETTINGS);
  });

  it("falls back to the defaults when a stored value is invalid", async () => {
    await storeRaw({ ...DEFAULT_SETTINGS, theme: "purple" });
    await expect(run(get())).resolves.toEqual(DEFAULT_SETTINGS);
  });

  it("merges a partial file over the defaults instead of discarding it", async () => {
    await storeRaw({ theme: "light", adbPath: "/opt/adb" });

    await expect(run(get())).resolves.toEqual({ ...DEFAULT_SETTINGS, theme: "light", adbPath: "/opt/adb" });
  });

  it("keeps the stored settings when the file lacks a newer setting", async () => {
    const { theme: _theme, ...withoutTheme } = DEFAULT_SETTINGS;
    await storeRaw({ ...withoutTheme, locale: "en-US" });

    const loaded = await run(get());

    expect(loaded.locale).toBe("en-US");
    expect(loaded.theme).toBe(DEFAULT_SETTINGS.theme);
  });
});

describe("update", () => {
  it("merges the patch, persists it and returns the result", async () => {
    const next = await run(update({ theme: "light", developerMode: true }));

    expect(next).toEqual({ ...DEFAULT_SETTINGS, theme: "light", developerMode: true });
    await expect(readStored()).resolves.toEqual(next);
  });

  it("keeps the fields the patch does not mention", async () => {
    await storeRaw({ ...DEFAULT_SETTINGS, locale: "en-US", adbPath: "/opt/adb" });

    const next = await run(update({ touchMode: "adb" }));

    expect(next.locale).toBe("en-US");
    expect(next.adbPath).toBe("/opt/adb");
    expect(next.touchMode).toBe("adb");
  });

  it("emits settings-updated once, after the file is written", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const api = yield* Settings;
        const bus = yield* EventBus;
        const snapshots: Array<unknown> = [];
        bus.on((event) => {
          if (event._tag !== "settings-updated") return;
          // The window reloads from disk on this event, so the file must already
          // hold the new value when it fires.
          snapshots.push({ event: event.settings, disk: readFileSync(settingsFile(), "utf8") });
        });
        const result = yield* api.update({ theme: "light" });
        return { snapshots, result };
      }),
    );

    expect(observed.snapshots).toEqual([{ event: observed.result, disk: JSON.stringify(observed.result, null, 2) }]);
  });

  it("rejects an invalid patch with the user-visible message and writes nothing", async () => {
    await storeRaw(DEFAULT_SETTINGS);

    await expect(run(update({ theme: "purple" } as unknown as AppSettingsPatch))).rejects.toMatchObject({
      _tag: "MaaxError",
      message: "设置内容无效",
    });

    await expect(readStored()).resolves.toEqual(DEFAULT_SETTINGS);
    await expect(run(get())).resolves.toEqual(DEFAULT_SETTINGS);
  });

  it("clears activeCoreId with an explicit null instead of storing null", async () => {
    await storeRaw({ ...DEFAULT_SETTINGS, activeCoreId: "core-1" });

    const next = await run(update({ activeCoreId: null }));

    expect("activeCoreId" in next).toBe(false);
    expect(await readStored()).not.toHaveProperty("activeCoreId");
  });

  it("survives a reopen from the same directory", async () => {
    await run(update({ locale: "en-US", notifyOnComplete: false }));

    const reopened = await run(get());

    expect(reopened.locale).toBe("en-US");
    expect(reopened.notifyOnComplete).toBe(false);
  });
});
