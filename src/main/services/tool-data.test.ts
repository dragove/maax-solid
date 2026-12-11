/* oxlint-disable effecttsgo/unstable-api-usage -- the harness builds the Node FileSystem layer, which owns that boundary. */
import { layer as NodeFileSystemLayer } from "@effect/platform-node/NodeFileSystem";
import { Effect, Layer } from "effect";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_SETTINGS,
  type CoreInfo,
  type DepotSnapshot,
  type OperBoxSnapshot,
  type ToolSnapshot,
  type ToolsState,
} from "../../shared/schemas";
import { EventBusLive } from "../events";
import { CoreRegistry, type CoreRegistryApi } from "./core-registry";
import { AppPaths, type AppPathInfo } from "./paths";
import { SettingsLive } from "./settings";
import { ToolData, ToolDataLive } from "./tool-data";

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

const coreInfo = (id: string, root: string): CoreInfo => ({
  id,
  label: id,
  version: "v5.0.0",
  channel: "local",
  source: "import",
  root,
  libPath: join(root, "libMaaCore.so"),
  resourcePath: join(root, "resource"),
  managed: false,
  status: "ready",
});

/** The registry is a boundary here: only `list` (and the active core id) matter. */
const registryLayer = (cores: ReadonlyArray<CoreInfo>): Layer.Layer<CoreRegistry, never, never> =>
  Layer.succeed(CoreRegistry, {
    list: Effect.succeed(cores),
    get: (id: string) => Effect.succeed(cores.find((core) => core.id === id)),
    refresh: Effect.succeed(cores),
    addLocal: () => Effect.die("not used"),
    relocate: () => Effect.die("not used"),
    remove: () => Effect.succeed(cores),
    markVersion: () => Effect.void,
  } satisfies CoreRegistryApi);

const testLayer = (userData: string, cores: ReadonlyArray<CoreInfo>) =>
  ToolDataLive.pipe(
    Layer.provideMerge(SettingsLive),
    Layer.provideMerge(registryLayer(cores)),
    Layer.provideMerge(EventBusLive),
    Layer.provideMerge(NodeFileSystemLayer),
    Layer.provideMerge(Layer.succeed(AppPaths, appPaths(userData))),
  );

let root = "";
let cores: ReadonlyArray<CoreInfo> = [];

const run = <A, E>(effect: Effect.Effect<A, E, ToolData>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(testLayer(root, cores))));

const toolsFile = (): string => join(root, "config", "tools.json");

const writeJson = async (path: string, value: unknown): Promise<void> => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value), "utf8");
};

const storeRaw = async (value: unknown): Promise<void> => {
  await mkdir(join(root, "config"), { recursive: true });
  await writeFile(toolsFile(), typeof value === "string" ? value : JSON.stringify(value), "utf8");
};

const stored = async (): Promise<ToolsState> => JSON.parse(await readFile(toolsFile(), "utf8")) as ToolsState;

const setActiveCore = async (id?: string): Promise<void> => {
  await mkdir(join(root, "config"), { recursive: true });
  await writeFile(
    join(root, "config", "settings.json"),
    JSON.stringify({ ...DEFAULT_SETTINGS, ...(id === undefined ? {} : { activeCoreId: id }) }),
    "utf8",
  );
};

const operBoxDetails = (): Record<string, unknown> => ({
  done: true,
  own_opers: [
    { id: "char_1", name: "银灰", rarity: 6, elite: 2, level: 90 },
    { id: "char_2", name: "安洁莉娜", rarity: 6, elite: 1, level: 60 },
  ],
});

const state = (): Effect.Effect<ToolsState, never, ToolData> =>
  Effect.gen(function* () {
    return yield* (yield* ToolData).state;
  });

const apply = (
  deviceId: string,
  what: string,
  details: Record<string, unknown>,
): Effect.Effect<import("../../shared/schemas").ToolSnapshot | undefined, never, ToolData> =>
  Effect.gen(function* () {
    return yield* (yield* ToolData).apply(deviceId, what, details);
  });

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "maax-tools-"));
  const coreRoot = join(root, "cores", "core-a");
  await writeJson(join(coreRoot, "resource", "item_index.json"), {
    "30011": { name: "装置", classifyType: "MATERIAL" },
    "30012": { name: "源岩", classifyType: "MATERIAL" },
  });
  cores = [coreInfo("core-a", coreRoot)];
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("snapshots", () => {
  it("starts empty", async () => {
    await expect(run(state())).resolves.toEqual({});
  });

  it("stores an OperBox snapshot per device and persists it", async () => {
    const snapshot = await run(apply("device-1", "OperBoxInfo", operBoxDetails()));

    expect(snapshot?.operbox?.entries.map((entry) => entry.name)).toEqual(["安洁莉娜", "银灰"]);
    const saved = await stored();
    expect(saved["device-1"]?.operbox?.entries).toHaveLength(2);
    await expect(run(state())).resolves.toEqual(saved);
  });

  it("drops a depot callback whose payload is not an object", async () => {
    await expect(run(apply("device-1", "DepotInfo", { data: "{ not json" }))).resolves.toBeUndefined();
    await expect(run(state())).resolves.toEqual({});
  });

  it("names depot items from the active core's item index", async () => {
    const snapshot = await run(
      apply("device-1", "DepotInfo", { done: true, data: JSON.stringify({ "30011": 4, "99999": 2 }) }),
    );

    const depot = (snapshot as ToolSnapshot).depot as DepotSnapshot;
    expect(depot.items).toEqual([
      { itemId: "30011", name: "装置", count: 4, group: "MATERIAL" },
      { itemId: "99999", name: "#99999", count: 2, group: "UNKNOWN" },
    ]);
  });

  it("prefers the core named in the settings over the first ready one", async () => {
    const other = join(root, "cores", "core-b");
    await writeJson(join(other, "resource", "item_index.json"), {
      "30011": { name: "装置 B", classifyType: "MATERIAL" },
    });
    cores = [coreInfo("core-a", join(root, "cores", "core-a")), coreInfo("core-b", other)];
    await setActiveCore("core-b");

    const snapshot = await run(apply("device-1", "DepotInfo", { done: true, data: JSON.stringify({ "30011": 1 }) }));

    expect(((snapshot as ToolSnapshot).depot as DepotSnapshot).items[0]?.name).toBe("装置 B");
  });

  it("merges both tool kinds for one device and keeps devices apart", async () => {
    const result = await run(
      Effect.gen(function* () {
        const tools = yield* ToolData;
        yield* tools.apply("device-1", "OperBoxInfo", operBoxDetails());
        const merged = yield* tools.apply("device-1", "DepotInfo", {
          done: true,
          data: JSON.stringify({ "30011": 1 }),
        });
        yield* tools.apply("device-2", "OperBoxInfo", { done: true, own_opers: [] });
        return { merged, all: yield* tools.state };
      }),
    );

    expect(result.merged?.operbox).toBeDefined();
    expect(result.merged?.depot).toBeDefined();
    expect(Object.keys(result.all).sort()).toEqual(["device-1", "device-2"]);
    expect(result.all["device-1"]?.operbox).toBeDefined();
    expect(result.all["device-2"]?.depot).toBeUndefined();
  });

  it("ignores a callback that is not a tool payload", async () => {
    await expect(run(apply("device-1", "SomethingElse", {}))).resolves.toBeUndefined();
    await expect(run(state())).resolves.toEqual({});
  });

  it("clears one device and leaves the other one alone", async () => {
    const result = await run(
      Effect.gen(function* () {
        const tools = yield* ToolData;
        yield* tools.apply("device-1", "OperBoxInfo", operBoxDetails());
        yield* tools.apply("device-2", "OperBoxInfo", operBoxDetails());
        yield* tools.clear("device-1");
        yield* tools.clear("device-9");
        return yield* tools.state;
      }),
    );

    expect(Object.keys(result)).toEqual(["device-2"]);
    await expect(stored()).resolves.toEqual(result);
  });

  it("survives a reopen from the same directory", async () => {
    await run(apply("device-1", "OperBoxInfo", operBoxDetails()));

    const reopened = await run(state());

    expect(reopened["device-1"]?.operbox?.entries.map((entry) => entry.id)).toEqual(["char_2", "char_1"]);
  });

  it("starts empty when the stored file is corrupt or not a record of snapshots", async () => {
    for (const raw of ["{ broken", JSON.stringify({ "device-1": { operbox: 5 } }), JSON.stringify(["device-1"])]) {
      await storeRaw(raw);
      await expect(run(state())).resolves.toEqual({});
    }
  });

  it("keeps the parsed entries sorted by rarity then name", async () => {
    const snapshot = (await run(apply("device-1", "OperBoxInfo", operBoxDetails()))) as ToolSnapshot;
    const operbox = snapshot.operbox as OperBoxSnapshot;

    expect(operbox.done).toBe(true);
    expect(operbox.entries[0]).toMatchObject({ id: "char_2", own: true, elite: 1, level: 60 });
  });
});

describe("recruitment", () => {
  const seedRecruitment = async (coreRoot: string): Promise<void> => {
    await writeJson(join(coreRoot, "resource", "recruitment.json"), {
      operators: [
        { id: "char_1", name: "银灰", rarity: 6, tags: ["近卫干员", "输出"] },
        { id: "char_2", name: "安洁莉娜", rarity: 6.4, tags: ["辅助干员", "自定义"] },
        { id: "char_bad" },
      ],
      tags: { 输出: {}, 近卫干员: {}, 自定义: {} },
    });
    await writeJson(join(coreRoot, "resource", "battle_data.json"), {
      chars: { char_1: { name_en: "SilverAsh" } },
    });
  };

  it("reads the tags and the operators of a core", async () => {
    const core = cores[0]!;
    await seedRecruitment(core.root);

    const data = await run(
      Effect.gen(function* () {
        return yield* (yield* ToolData).recruitment(core);
      }),
    );

    expect(data.coreId).toBe("core-a");
    expect(data.tags).toEqual([
      { name: "输出", nameEn: "DPS" },
      { name: "近卫干员", nameEn: "Guard" },
      { name: "自定义", nameEn: "自定义" },
    ]);
    expect(data.operators).toEqual([
      { id: "char_1", name: "银灰", nameEn: "SilverAsh", rarity: 6, tags: ["近卫干员", "输出"] },
      { id: "char_2", name: "安洁莉娜", nameEn: "安洁莉娜", rarity: 6, tags: ["辅助干员", "自定义"] },
    ]);
  });

  it("reports a core without recruitment data with the user-visible message", async () => {
    await expect(
      run(
        Effect.gen(function* () {
          return yield* (yield* ToolData).recruitment(cores[0]!);
        }),
      ),
    ).rejects.toMatchObject({ _tag: "MaaxError", message: "当前核心缺少 recruitment.json，无法计算公开招募" });
  });

  it("reports an unreadable recruitment file instead of throwing", async () => {
    const core = cores[0]!;
    await mkdir(join(core.root, "resource"), { recursive: true });
    await writeFile(join(core.root, "resource", "recruitment.json"), "{ broken", "utf8");

    await expect(
      run(
        Effect.gen(function* () {
          return yield* (yield* ToolData).recruitment(core);
        }),
      ),
    ).rejects.toMatchObject({ _tag: "MaaxError", message: "无法读取公开招募数据" });
  });
});
