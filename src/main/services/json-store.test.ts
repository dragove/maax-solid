import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AppSettingsSchema, DEFAULT_SETTINGS } from "../../shared/schemas";
import { readJson, writeJson } from "./json-store";

let root = "";
const file = (): string => join(root, "config", "settings.json");

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "maax-json-store-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("readJson", () => {
  it("returns the fallback when the file does not exist", async () => {
    await expect(readJson(file(), AppSettingsSchema, DEFAULT_SETTINGS)).resolves.toEqual(DEFAULT_SETTINGS);
  });

  it("returns the fallback when the file is not JSON", async () => {
    await mkdir(join(root, "config"), { recursive: true });
    await writeFile(file(), "{ not json", "utf8");
    await expect(readJson(file(), AppSettingsSchema, DEFAULT_SETTINGS)).resolves.toEqual(DEFAULT_SETTINGS);
  });

  it("returns the fallback when the JSON does not match the contract", async () => {
    for (const stored of [{ theme: "purple" }, [1, 2, 3], {}]) {
      await writeJson(file(), stored);
      await expect(readJson(file(), AppSettingsSchema, DEFAULT_SETTINGS)).resolves.toEqual(DEFAULT_SETTINGS);
    }
  });

  it("decodes a valid file including optional fields", async () => {
    const stored = { ...DEFAULT_SETTINGS, theme: "light", activeCoreId: "core-1" };
    await writeJson(file(), stored);

    await expect(readJson(file(), AppSettingsSchema, DEFAULT_SETTINGS)).resolves.toEqual(stored);
  });
});

describe("writeJson", () => {
  it("creates the parent directory and round-trips the value", async () => {
    const value = { ...DEFAULT_SETTINGS, adbPath: "/opt/adb" };
    await writeJson(file(), value);

    expect(JSON.parse(await readFile(file(), "utf8"))).toEqual(value);
  });

  it("leaves no temporary file behind", async () => {
    await writeJson(file(), DEFAULT_SETTINGS);

    expect((await readdir(join(root, "config"))).sort()).toEqual(["settings.json"]);
  });

  it("keeps the previous file when the value cannot be serialised", async () => {
    await writeJson(file(), DEFAULT_SETTINGS);
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    await writeJson(file(), circular);

    expect(JSON.parse(await readFile(file(), "utf8"))).toEqual(DEFAULT_SETTINGS);
  });
});
