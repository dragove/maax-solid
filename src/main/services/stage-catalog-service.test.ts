// The real Node FileSystem layer over a temp directory is the test boundary; the
// platform package annotates it unstable upstream.
/* oxlint-disable effecttsgo/unstable-api-usage */
import { layer as NodeFileSystemLayer } from "@effect/platform-node/NodeFileSystem";
import { Effect, Layer } from "effect";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StageCatalog as StageCatalogData } from "../../shared/schemas";
import { EventBusLive } from "../events";
import { AppPaths, type AppPathInfo } from "./paths";
import { Settings, SettingsLive } from "./settings";
import { StageCatalog, StageCatalogLive } from "./stage-catalog-service";
import { STAGE_ACTIVITY_URL } from "./stage-catalog";

vi.mock("electron", async () => {
  const { tmpdir: systemTemp } = await import("node:os");
  return { app: { getPath: () => systemTemp(), isPackaged: false } };
});

const pathsFor = (userData: string): AppPathInfo => ({
  userData,
  configDir: join(userData, "config"),
  coresDir: join(userData, "cores"),
  coresFile: join(userData, "config", "cores.json"),
  settingsFile: join(userData, "config", "settings.json"),
  workspaceFile: join(userData, "config", "workspace.json"),
  logsDir: join(userData, "logs"),
  maaDir: join(userData, "maa"),
  cacheDir: join(userData, "cache"),
  resourceBackupsDir: join(userData, "resource-backups"),
  copilotDir: join(userData, "copilot"),
  copilotSetupFile: join(userData, "config", "copilot.json"),
  historyFile: join(userData, "config", "history.json"),
  schedulesFile: join(userData, "config", "schedules.json"),
  toolsFile: join(userData, "config", "tools.json"),
});

const OPEN_WINDOW = {
  StageName: "叙拉古人",
  UtcStartTime: "2020/01/01 04:00:00",
  UtcExpireTime: "2099/01/01 03:59:59",
  TimeZone: 8,
};

const activity = (): unknown => ({
  Official: {
    sideStoryStage: {
      "1": {
        Activity: OPEN_WINDOW,
        Stages: [
          { Display: "IS-1", Value: "act1stage01", Drop: "扭转醇" },
          { Display: "IS-2", Value: "act1stage02" },
        ],
      },
    },
  },
  txwy: {
    sideStoryStage: {
      "2": { Activity: { StageName: "繁中活動" }, Stages: [{ Display: "TW-1", Value: "act2stage01" }] },
    },
  },
});

type Deps = StageCatalog | Settings;

let directory = "";
let calls: string[] = [];
let answer: { status: number; body: unknown } = { status: 200, body: undefined };
let testLayer: Layer.Layer<Deps>;

const run = <A, E>(effect: Effect.Effect<A, E, Deps>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(testLayer)));

const catalog = (): Effect.Effect<StageCatalogData, never, Deps> =>
  Effect.gen(function* () {
    const service = yield* StageCatalog;
    return yield* service.catalog;
  });

beforeEach(async () => {
  vi.stubEnv("MAAX_DEV_CORE", "");
  directory = await mkdtemp(join(tmpdir(), "maax-"));
  calls = [];
  answer = { status: 200, body: activity() };
  vi.stubGlobal("fetch", async (url: string | URL) => {
    calls.push(String(url));
    if (answer.body instanceof Error) throw answer.body;
    return { ok: answer.status >= 200 && answer.status < 300, status: answer.status, json: async () => answer.body };
  });
  testLayer = StageCatalogLive.pipe(
    Layer.provideMerge(SettingsLive),
    Layer.provideMerge(EventBusLive),
    Layer.provide(Layer.succeed(AppPaths, pathsFor(directory))),
    Layer.provide(NodeFileSystemLayer),
  );
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(directory, { recursive: true, force: true });
});

describe("stage catalogue", () => {
  it("puts the permanent recommendations around the open activity stages", async () => {
    const result = await run(catalog());

    expect(calls).toEqual([STAGE_ACTIVITY_URL]);
    expect(result.entries.slice(0, 4).map((entry) => entry.value)).toEqual(["", "act1stage01", "act1stage02", "1-7"]);
    expect(result.entries[1]).toEqual({
      value: "act1stage01",
      label: "IS-1",
      group: "activity",
      groupLabel: "活动 · 叙拉古人",
      tip: "掉落: 扭转醇",
    });
    expect(result.entries[0]).toMatchObject({ label: "当前 / 上次关卡", groupLabel: "推荐" });
    expect(result.updatedAt).toBeGreaterThan(0);
    expect("warning" in result).toBe(false);
  });

  it("serves a repeated call from the cache without another request", async () => {
    const { first, second } = await run(
      Effect.gen(function* () {
        const service = yield* StageCatalog;
        const first = yield* service.catalog;
        const second = yield* service.catalog;
        return { first, second };
      }),
    );

    expect(second).toBe(first);
    expect(calls).toHaveLength(1);
  });

  it("uses English labels and no warning for the en-US locale", async () => {
    const result = await run(
      Effect.gen(function* () {
        const settings = yield* Settings;
        const service = yield* StageCatalog;
        yield* settings.update({ locale: "en-US" });
        return yield* service.catalog;
      }),
    );

    expect(result.entries[0]).toMatchObject({ label: "Current / last stage", groupLabel: "Recommended" });
    expect(result.entries[3]?.label).toBe("1-7");
    expect("warning" in result).toBe(false);
  });

  it("refetches when the client changes, sharing the cache between Official and Bilibili", async () => {
    const { official, bilibili, txwy } = await run(
      Effect.gen(function* () {
        const settings = yield* Settings;
        const service = yield* StageCatalog;
        const official = yield* service.catalog;
        yield* settings.update({ clientType: "Bilibili" });
        const bilibili = yield* service.catalog;
        yield* settings.update({ clientType: "txwy" });
        const txwy = yield* service.catalog;
        return { official, bilibili, txwy };
      }),
    );

    // Bilibili runs the official client, so it shares the official cache entry.
    expect(calls).toHaveLength(2);
    expect(bilibili).toBe(official);
    expect(bilibili.entries.map((entry) => entry.value)).toContain("act1stage01");
    expect(txwy.entries.map((entry) => entry.value)).toContain("act2stage01");
    expect(txwy.entries.map((entry) => entry.value)).not.toContain("act1stage01");
    expect(official.entries.map((entry) => entry.value)).toContain("act1stage01");
  });

  it("falls back to the permanent list when the endpoint fails", async () => {
    answer = { status: 500, body: {} };

    const result = await run(catalog());

    expect(result.entries.map((entry) => entry.value)).toEqual([
      "",
      "1-7",
      "R8-11",
      "12-17-HARD",
      "CE-6",
      "LS-6",
      "CA-5",
      "AP-5",
      "SK-5",
      "PR-A-1",
      "PR-A-2",
      "PR-B-1",
      "PR-B-2",
      "PR-C-1",
      "PR-C-2",
      "PR-D-1",
      "PR-D-2",
      "Annihilation",
      "Chernobog@Annihilation",
      "LungmenOutskirts@Annihilation",
      "LungmenDowntown@Annihilation",
    ]);
    expect(result.warning).toBe("已显示常驻推荐关卡。");
  });

  it("falls back with the English warning for the en-US locale", async () => {
    answer = { status: 503, body: {} };

    const result = await run(
      Effect.gen(function* () {
        const settings = yield* Settings;
        const service = yield* StageCatalog;
        yield* settings.update({ locale: "en-US" });
        return yield* service.catalog;
      }),
    );

    expect(result.warning).toBe("Showing permanent stage recommendations only.");
  });

  it("falls back when the activity payload does not decode", async () => {
    answer = { status: 200, body: { Official: { sideStoryStage: "not a record" } } };

    const result = await run(catalog());

    expect(result.warning).toBe("已显示常驻推荐关卡。");
    expect(result.entries.map((entry) => entry.value)).not.toContain("act1stage01");
  });

  it("shows only the activity windows that are open now", async () => {
    answer = {
      status: 200,
      body: {
        Official: {
          sideStoryStage: {
            closed: {
              Activity: { StageName: "旧活动", UtcExpireTime: "2020/01/01 00:00:00", TimeZone: 8 },
              Stages: [{ Value: "closed-stage" }],
            },
            future: {
              Activity: { StageName: "未开始", UtcStartTime: "2098/01/01 00:00:00", TimeZone: 8 },
              Stages: [{ Value: "future-stage" }],
            },
            open: {
              Activity: { StageName: "进行中" },
              Stages: [{ Value: "open-stage" }],
            },
          },
        },
      },
    };

    const result = await run(catalog());

    expect(result.entries.map((entry) => entry.value)).toContain("open-stage");
    expect(result.entries.map((entry) => entry.value)).not.toContain("closed-stage");
    expect(result.entries.map((entry) => entry.value)).not.toContain("future-stage");
    expect("warning" in result).toBe(false);
  });

  it("keeps the permanent list without a warning when there is no activity", async () => {
    answer = { status: 200, body: {} };

    const result = await run(catalog());

    expect(result.entries).toHaveLength(21);
    expect("warning" in result).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it("keeps a stage entry usable when its drop description is missing", async () => {
    answer = {
      status: 200,
      body: { Official: { sideStoryStage: { "1": { Activity: OPEN_WINDOW, Stages: [{ Value: "act1stage02" }] } } } },
    };

    const result = await run(catalog());
    const entry = result.entries.find((item) => item.value === "act1stage02");

    expect(entry).toEqual({
      value: "act1stage02",
      label: "act1stage02",
      group: "activity",
      groupLabel: "活动 · 叙拉古人",
    });
    expect("tip" in (entry ?? {})).toBe(false);
  });
});
