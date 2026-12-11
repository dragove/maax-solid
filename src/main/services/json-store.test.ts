/* oxlint-disable effecttsgo/unstable-api-usage -- the harness builds the Node FileSystem layer, which owns that boundary. */
import { layer as NodeFileSystemLayer } from "@effect/platform-node/NodeFileSystem";
import { Effect } from "effect";
import type { FileSystem } from "effect/FileSystem";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AppSettingsSchema, DEFAULT_SETTINGS } from "../../shared/schemas";
import { readJson, writeJson } from "./json-store";

const run = <A>(effect: Effect.Effect<A, never, FileSystem>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(NodeFileSystemLayer)));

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
    await expect(run(readJson(file(), AppSettingsSchema, DEFAULT_SETTINGS))).resolves.toEqual(DEFAULT_SETTINGS);
  });

  it("returns the fallback when the file is not JSON", async () => {
    await mkdir(join(root, "config"), { recursive: true });
    await writeFile(file(), "{ not json", "utf8");
    await expect(run(readJson(file(), AppSettingsSchema, DEFAULT_SETTINGS))).resolves.toEqual(DEFAULT_SETTINGS);
  });

  it("returns the fallback when the JSON does not match the schema", async () => {
    for (const stored of [{ theme: "purple" }, [1, 2, 3], {}]) {
      await run(writeJson(file(), stored));
      await expect(run(readJson(file(), AppSettingsSchema, DEFAULT_SETTINGS))).resolves.toEqual(DEFAULT_SETTINGS);
    }
  });

  it("decodes a valid file including optional fields", async () => {
    const stored = { ...DEFAULT_SETTINGS, theme: "light", activeCoreId: "core-1" };
    await run(writeJson(file(), stored));

    await expect(run(readJson(file(), AppSettingsSchema, DEFAULT_SETTINGS))).resolves.toEqual(stored);
  });
});

describe("writeJson", () => {
  it("creates the parent directory and round-trips the value", async () => {
    const value = { ...DEFAULT_SETTINGS, adbPath: "/opt/adb" };
    await run(writeJson(file(), value));

    expect(JSON.parse(await readFile(file(), "utf8"))).toEqual(value);
  });

  it("replaces the previous contents and leaves no temporary file behind", async () => {
    await run(writeJson(file(), { step: 1 }));
    await run(writeJson(file(), { step: 2 }));

    expect(JSON.parse(await readFile(file(), "utf8"))).toEqual({ step: 2 });
    expect(await readdir(join(root, "config"))).toEqual(["settings.json"]);
  });

  it("writes pretty JSON so a human can read the file", async () => {
    await run(writeJson(file(), { a: 1, b: [2] }));
    const text = await readFile(file(), "utf8");
    expect(text).toBe(JSON.stringify({ a: 1, b: [2] }, null, 2));
  });
});
