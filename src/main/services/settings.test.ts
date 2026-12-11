import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, type AppSettings, type AppSettingsPatch } from "../../shared/schemas";
import { createEventBus } from "../events";
import { createPaths } from "./paths";
import { createSettings, type SettingsApi } from "./settings";

let root = "";

/** A fresh store over the same directory = what a reopen does. */
const open = (): Promise<SettingsApi> => createSettings({ paths: createPaths(root), bus: createEventBus() });

const settingsFile = (): string => join(root, "config", "settings.json");

const storeRaw = async (value: unknown): Promise<void> => {
  await mkdir(join(root, "config"), { recursive: true });
  await writeFile(settingsFile(), typeof value === "string" ? value : JSON.stringify(value), "utf8");
};

const readStored = async (): Promise<unknown> => JSON.parse(await readFile(settingsFile(), "utf8")) as unknown;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "maax-settings-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("loading", () => {
  it("returns the defaults when no file exists", async () => {
    expect((await open()).get()).toEqual(DEFAULT_SETTINGS);
  });

  it("returns a stored file unchanged", async () => {
    const stored: AppSettings = { ...DEFAULT_SETTINGS, theme: "light", adbPath: "/opt/adb", closeToTray: false };
    await storeRaw(stored);
    expect((await open()).get()).toEqual(stored);
  });

  it("falls back to the defaults when the file is not JSON", async () => {
    await storeRaw("{ broken");
    expect((await open()).get()).toEqual(DEFAULT_SETTINGS);
  });

  it("falls back to the defaults when a stored value is invalid", async () => {
    await storeRaw({ ...DEFAULT_SETTINGS, theme: "purple" });
    expect((await open()).get()).toEqual(DEFAULT_SETTINGS);
  });

  it("merges a partial file over the defaults instead of discarding it", async () => {
    await storeRaw({ theme: "light", adbPath: "/opt/adb" });

    expect((await open()).get()).toEqual({ ...DEFAULT_SETTINGS, theme: "light", adbPath: "/opt/adb" });
  });

  it("keeps the stored settings when the file lacks a newer setting", async () => {
    const { theme: _theme, ...withoutTheme } = DEFAULT_SETTINGS;
    await storeRaw({ ...withoutTheme, locale: "en-US" });

    const loaded = (await open()).get();

    expect(loaded.locale).toBe("en-US");
    expect(loaded.theme).toBe(DEFAULT_SETTINGS.theme);
  });
});

describe("update", () => {
  it("merges the patch, persists it and returns the result", async () => {
    const next = await (await open()).update({ theme: "light", developerMode: true });

    expect(next).toEqual({ ...DEFAULT_SETTINGS, theme: "light", developerMode: true });
    await expect(readStored()).resolves.toEqual(next);
  });

  it("keeps the fields the patch does not mention", async () => {
    await storeRaw({ ...DEFAULT_SETTINGS, locale: "en-US", adbPath: "/opt/adb" });

    const next = await (await open()).update({ touchMode: "adb" });

    expect(next.locale).toBe("en-US");
    expect(next.adbPath).toBe("/opt/adb");
    expect(next.touchMode).toBe("adb");
  });

  it("emits settings-updated once, after the file is written", async () => {
    const bus = createEventBus();
    const settings = await createSettings({ paths: createPaths(root), bus });
    const snapshots: Array<unknown> = [];
    bus.on((event) => {
      if (event._tag !== "settings-updated") return;
      // The window reloads from disk on this event, so the file must already
      // hold the new value when it fires.
      snapshots.push({ event: event.settings, disk: readFileSync(settingsFile(), "utf8") });
    });

    const result = await settings.update({ theme: "light" });

    expect(snapshots).toEqual([{ event: result, disk: JSON.stringify(result, null, 2) }]);
  });

  it("rejects an invalid patch with the user-visible message and writes nothing", async () => {
    await storeRaw(DEFAULT_SETTINGS);

    await expect((await open()).update({ theme: "purple" } as unknown as AppSettingsPatch)).rejects.toMatchObject({
      _tag: "MaaxError",
      message: "设置内容无效",
    });

    await expect(readStored()).resolves.toEqual(DEFAULT_SETTINGS);
    expect((await open()).get()).toEqual(DEFAULT_SETTINGS);
  });

  it("clears activeCoreId with an explicit null instead of storing null", async () => {
    await storeRaw({ ...DEFAULT_SETTINGS, activeCoreId: "core-1" });

    const next = await (await open()).update({ activeCoreId: null });

    expect("activeCoreId" in next).toBe(false);
    expect(await readStored()).not.toHaveProperty("activeCoreId");
  });

  it("survives a reopen from the same directory", async () => {
    await (await open()).update({ locale: "en-US", notifyOnComplete: false });

    const reopened = (await open()).get();

    expect(reopened.locale).toBe("en-US");
    expect(reopened.notifyOnComplete).toBe(false);
  });
});
