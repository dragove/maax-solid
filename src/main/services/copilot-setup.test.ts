/* oxlint-disable effecttsgo/unstable-api-usage -- the harness builds the Node FileSystem layer, which owns that boundary. */
import { layer as NodeFileSystemLayer } from "@effect/platform-node/NodeFileSystem";
import { Effect, Layer } from "effect";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_COPILOT_OPTIONS,
  DEFAULT_COPILOT_SETUP,
  type CopilotItem,
  type CopilotOptions,
  type CopilotSetup,
} from "../../shared/schemas";
import { AppPaths, type AppPathInfo } from "./paths";
import { CopilotSetupLive, CopilotSetupStore } from "./copilot-setup";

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
  CopilotSetupLive.pipe(
    Layer.provideMerge(NodeFileSystemLayer),
    Layer.provideMerge(Layer.succeed(AppPaths, appPaths(userData))),
  );

let root = "";

const run = <A, E>(effect: Effect.Effect<A, E, CopilotSetupStore>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(testLayer(root))));

const setupFile = (): string => join(root, "config", "copilot.json");

const storeRaw = async (value: unknown): Promise<void> => {
  await mkdir(join(root, "config"), { recursive: true });
  await writeFile(setupFile(), typeof value === "string" ? value : JSON.stringify(value), "utf8");
};

const stored = async (): Promise<CopilotSetup> => JSON.parse(await readFile(setupFile(), "utf8")) as CopilotSetup;

const item = (id: string, overrides: Partial<CopilotItem> = {}): CopilotItem => ({
  id,
  copilotId: Number(id.replace(/\D/gu, "")) || 0,
  filename: id + ".json",
  stage: "main_01-07",
  title: "作业 " + id,
  modes: { normal: true, raid: false },
  ...overrides,
});

const get = (): Effect.Effect<CopilotSetup, never, CopilotSetupStore> =>
  Effect.gen(function* () {
    return yield* (yield* CopilotSetupStore).get;
  });

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "maax-copilot-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("loading", () => {
  it("returns the defaults when no file exists", async () => {
    const setup = await run(get());

    expect(setup.items).toEqual([]);
    expect(setup.options).toEqual(DEFAULT_COPILOT_OPTIONS);
  });

  it("falls back to the defaults when the file is corrupt", async () => {
    for (const raw of ["{ broken", JSON.stringify({ items: "nope" }), JSON.stringify([1, 2])]) {
      await storeRaw(raw);
      const setup = await run(get());
      expect(setup.items).toEqual([]);
      expect(setup.options).toEqual(DEFAULT_COPILOT_OPTIONS);
    }
  });

  it("keeps the stored batch and the stored options", async () => {
    await storeRaw({
      items: [item("1")],
      options: { ...DEFAULT_COPILOT_OPTIONS, loopTimes: 4, supportUnitUsage: 2 },
    });

    const setup = await run(get());

    expect(setup.items.map((entry) => entry.id)).toEqual(["1"]);
    expect(setup.options.loopTimes).toBe(4);
    expect(setup.options.supportUnitUsage).toBe(2);
  });

  it("folds a batch saved with the retired isRaid flag into the two-mode shape", async () => {
    await storeRaw({
      items: [
        { id: "a", copilotId: 11, filename: "a.json", stage: "main_01-07", title: "A", isRaid: false, enabled: true },
      ],
      options: DEFAULT_COPILOT_OPTIONS,
    });

    const [loaded] = (await run(get())).items;

    expect(loaded?.modes).toEqual({ normal: true, raid: false });
  });

  it("merges the same assignment saved once per difficulty into one row", async () => {
    await storeRaw({
      items: [
        {
          id: "a",
          copilotId: 11,
          filename: "a.json",
          stage: "main_01-07",
          title: "A",
          modes: { normal: true, raid: false },
        },
        {
          id: "b",
          copilotId: 11,
          filename: "a.json",
          stage: "main_01-07",
          title: "A",
          modes: { normal: false, raid: true },
        },
      ],
      options: DEFAULT_COPILOT_OPTIONS,
    });

    const items = (await run(get())).items;

    expect(items).toHaveLength(1);
    expect(items[0]?.modes).toEqual({ normal: true, raid: true });
  });
});

describe("items", () => {
  it("saves the batch and returns it", async () => {
    const setup = await run(
      Effect.gen(function* () {
        const store = yield* CopilotSetupStore;
        return yield* store.setItems([item("1"), item("2")]);
      }),
    );

    expect(setup.items.map((entry) => entry.id)).toEqual(["1", "2"]);
    await expect(stored()).resolves.toMatchObject({ items: [{ id: "1" }, { id: "2" }] });
  });

  it("keeps its own copy of the array it was given", async () => {
    const items = await run(
      Effect.gen(function* () {
        const store = yield* CopilotSetupStore;
        const draft = [item("1")];
        yield* store.setItems(draft);
        draft.push(item("2"));
        return (yield* store.get).items;
      }),
    );

    expect(items.map((entry) => entry.id)).toEqual(["1"]);
  });

  it("rewrites the batch atomically through patchItems", async () => {
    const setup = await run(
      Effect.gen(function* () {
        const store = yield* CopilotSetupStore;
        yield* store.setItems([item("1"), item("2")]);
        return yield* store.patchItems((items) => items.filter((entry) => entry.id !== "1"));
      }),
    );

    expect(setup.items.map((entry) => entry.id)).toEqual(["2"]);
    await expect(stored()).resolves.toMatchObject({ items: [{ id: "2" }] });
  });
});

describe("options", () => {
  it("merges a partial patch and keeps the other options", async () => {
    const setup = await run(
      Effect.gen(function* () {
        const store = yield* CopilotSetupStore;
        return yield* store.updateOptions({ formation: false, loopTimes: 3 });
      }),
    );

    expect(setup.options).toEqual({ ...DEFAULT_COPILOT_OPTIONS, formation: false, loopTimes: 3 });
    await expect(stored()).resolves.toMatchObject({ options: { formation: false, loopTimes: 3 } });
  });

  it.each([
    ["loopTimes", 0],
    ["loopTimes", -5],
    ["formationIndex", -1],
    ["supportUnitUsage", 9],
    ["supportUnitUsage", -1],
  ] as Array<[keyof CopilotOptions, number]>)("clamps an out-of-range %s like %d", async (key, value) => {
    const setup = await run(
      Effect.gen(function* () {
        const store = yield* CopilotSetupStore;
        return yield* store.updateOptions({ [key]: value } as Partial<CopilotOptions>);
      }),
    );

    const fallback = key === "loopTimes" ? 1 : 0;
    expect(setup.options[key]).toBe(fallback);
  });

  it("rejects a non-finite number by falling back to the default", async () => {
    const setup = await run(
      Effect.gen(function* () {
        const store = yield* CopilotSetupStore;
        return yield* store.updateOptions({ loopTimes: Number.NaN, formationIndex: Number.POSITIVE_INFINITY });
      }),
    );

    expect(setup.options.loopTimes).toBe(1);
    expect(setup.options.formationIndex).toBe(0);
  });
});

describe("reset", () => {
  it("clears the batch and restores the default options", async () => {
    const setup = await run(
      Effect.gen(function* () {
        const store = yield* CopilotSetupStore;
        yield* store.setItems([item("1")]);
        yield* store.updateOptions({ formation: false, loopTimes: 5 });
        return yield* store.reset;
      }),
    );

    expect(setup).toEqual(DEFAULT_COPILOT_SETUP);
    expect(setup.options).not.toBe(DEFAULT_COPILOT_OPTIONS);
    await expect(stored()).resolves.toEqual(DEFAULT_COPILOT_SETUP);
  });
});

describe("persistence", () => {
  it("survives a reopen from the same directory", async () => {
    await run(
      Effect.gen(function* () {
        const store = yield* CopilotSetupStore;
        yield* store.setItems([item("1")]);
        yield* store.updateOptions({ addTrust: true });
      }),
    );

    const reopened = await run(get());

    expect(reopened.items.map((entry) => entry.id)).toEqual(["1"]);
    expect(reopened.options.addTrust).toBe(true);
  });
});
