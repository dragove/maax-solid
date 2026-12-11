// The real Node FileSystem layer over a temp directory is the test boundary; the
// platform package annotates it unstable upstream.
/* oxlint-disable effecttsgo/unstable-api-usage */
import { layer as NodeFileSystemLayer } from "@effect/platform-node/NodeFileSystem";
import { Effect, Layer } from "effect";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MaaxError } from "../errors";
import { AppPaths, type AppPathInfo } from "./paths";
import { PrtsLibrary, PrtsLibraryLive, type PrtsLibraryApi } from "./prts-library";

vi.mock("electron", async () => {
  const { tmpdir: systemTemp } = await import("node:os");
  return { app: { getPath: () => systemTemp(), isPackaged: false } };
});

const API_BASE = "http://prts.test";
const STAGE_ID = "main_01-07";
const STAGE_CODE = "1-7";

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

const levelsBody = (): unknown => ({
  data: [{ stage_id: STAGE_ID, cat_three: STAGE_CODE, name: "暴君", cat_one: "main" }],
});

const levelEntries = (): ReadonlyArray<Record<string, string>> => [
  { stageId: STAGE_ID, code: STAGE_CODE, name: "暴君", category: "main" },
];

interface Call {
  readonly url: string;
  readonly init?: RequestInit;
}

type Handler = (url: string) => { readonly body: unknown; readonly etag?: string };

let directory = "";
let calls: Call[] = [];
let handler: Handler;
let testLayer: Layer.Layer<PrtsLibrary>;

const run = <A, E>(effect: Effect.Effect<A, E, PrtsLibrary>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(testLayer)));

const failure = <A>(effect: Effect.Effect<A, MaaxError, PrtsLibrary>): Promise<MaaxError> => run(Effect.flip(effect));

const library = <A, E>(use: (api: PrtsLibraryApi) => Effect.Effect<A, E>): Effect.Effect<A, E, PrtsLibrary> =>
  Effect.gen(function* () {
    const api = yield* PrtsLibrary;
    return yield* use(api);
  });

const cacheFile = (): string => join(directory, "cache", "prts-levels.json");

const writeCache = async (fetchedAt: number, entries: unknown = levelEntries()): Promise<void> => {
  await mkdir(join(directory, "cache"), { recursive: true });
  await writeFile(cacheFile(), JSON.stringify({ fetchedAt, entries }));
};

const readCache = async (): Promise<{ fetchedAt: number; entries: ReadonlyArray<{ code: string }> }> =>
  JSON.parse(await readFile(cacheFile(), "utf8")) as { fetchedAt: number; entries: ReadonlyArray<{ code: string }> };

const copilotFile = (): string => join(directory, "copilot", "prts-1.json");

const saveCopilot = async (content: Record<string, unknown>): Promise<string> => {
  await mkdir(join(directory, "copilot"), { recursive: true });
  await writeFile(copilotFile(), JSON.stringify(content));
  return copilotFile();
};

beforeEach(async () => {
  vi.stubEnv("MAAX_PRTS_API_BASE", API_BASE);
  directory = await mkdtemp(join(tmpdir(), "maax-"));
  calls = [];
  handler = () => ({ body: levelsBody() });
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    const answer = handler(String(input));
    return {
      ok: true,
      status: 200,
      json: async () => answer.body,
      headers: new Headers(answer.etag === undefined ? {} : { etag: answer.etag }),
    };
  });
  testLayer = PrtsLibraryLive.pipe(
    Layer.provide(Layer.succeed(AppPaths, pathsFor(directory))),
    Layer.provide(NodeFileSystemLayer),
  );
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(directory, { recursive: true, force: true });
});

describe("prts level catalogue", () => {
  it("serves levels from the cache file without a request, and keeps them in memory", async () => {
    await writeCache(Date.now());

    const { first, second } = await run(
      library((api) =>
        Effect.gen(function* () {
          const first = yield* api.levels("1-7");
          // A changed file on disk must not be re-read by the same instance.
          yield* Effect.promise(() => writeCache(Date.now(), [{ stageId: "main_02-01", code: "2-1" }]));
          const second = yield* api.levels("2-1");
          return { first, second };
        }),
      ),
    );

    expect(first).toEqual([{ stageId: STAGE_ID, code: STAGE_CODE, name: "暴君", category: "main" }]);
    expect(second).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("falls back to the network when the cache file is not JSON, then rewrites the cache", async () => {
    await mkdir(join(directory, "cache"), { recursive: true });
    await writeFile(cacheFile(), "{not json");
    handler = () => ({ body: levelsBody(), etag: "v1" });

    const levels = await run(library((api) => api.levels("1-7")));

    expect(levels).toEqual([{ stageId: STAGE_ID, code: STAGE_CODE, name: "暴君", category: "main" }]);
    expect(calls.map((call) => call.url)).toEqual([`${API_BASE}/arknights/level`]);
    expect((await readCache()).entries).toEqual(levelEntries());
  });

  it("falls back to the network when the cache holds no entries", async () => {
    await writeCache(Date.now(), []);

    const levels = await run(library((api) => api.levels(STAGE_CODE)));

    expect(levels).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });

  it("revalidates a stale cache in the background and keeps serving the cached copy", async () => {
    await writeCache(0);
    handler = () => ({ body: levelsBody(), etag: "v2" });

    const levels = await run(library((api) => api.levels("1-7")));

    expect(levels).toEqual([{ stageId: STAGE_ID, code: STAGE_CODE, name: "暴君", category: "main" }]);
    await vi.waitFor(async () => {
      expect((await readCache()).fetchedAt).toBeGreaterThan(0);
    });
    expect(calls).toHaveLength(1);
  });

  it("reports an unreachable level service", async () => {
    await mkdir(join(directory, "cache"), { recursive: true });
    await writeFile(cacheFile(), "{not json");
    vi.stubGlobal("fetch", async () => {
      throw new Error("connect ECONNREFUSED");
    });

    const error = await failure(library((api) => api.levels("1-7")));

    expect(error.message).toBe("无法获取 PRTS 关卡数据");
    expect(error.detail).toBe("connect ECONNREFUSED");
  });

  it("matches by stage name and survives an unknown query", async () => {
    await writeCache(Date.now());

    const { byName, byNothing } = await run(
      library((api) =>
        Effect.gen(function* () {
          return { byName: yield* api.levels("暴君"), byNothing: yield* api.levels("not-a-stage") };
        }),
      ),
    );

    expect(byName.map((level) => level.code)).toEqual([STAGE_CODE]);
    expect(byNothing).toEqual([]);
    expect(calls).toEqual([]);
  });
});

describe("prts copilot detail", () => {
  it("maps a saved assignment file into the detail shown by the browser", async () => {
    const filename = await saveCopilot({
      doc: { details: "攻略" },
      minimum_required: "银灰精二",
      opers: [
        { name: "银灰", role: "近卫", skill: 3, requirements: { elite: 2, level: 90, module: 3, potentiality: 1 } },
      ],
      groups: [{ name: "替换", opers: [{ name: "傀影", role: "特种", skill: 1 }] }],
    });

    const detail = await run(library((api) => api.detail(filename)));

    expect(detail).toEqual({
      details: "攻略",
      minimumRequired: "银灰精二",
      operators: [{ name: "银灰", role: "近卫", skill: 3, elite: 2, level: 90, module: 3, potential: 1 }],
      groups: [{ name: "替换", operators: [{ name: "傀影", role: "特种", skill: 1 }] }],
    });
    expect(calls).toEqual([]);
  });

  it("returns null for a missing file", async () => {
    expect(await run(library((api) => api.detail(join(directory, "copilot", "absent.json"))))).toBeNull();
  });

  it("returns null for a file that is not JSON", async () => {
    await mkdir(join(directory, "copilot"), { recursive: true });
    await writeFile(copilotFile(), "{not json");

    expect(await run(library((api) => api.detail(copilotFile())))).toBeNull();
  });

  it("returns null for a file outside the copilot folder", async () => {
    const outside = join(directory, "outside.json");
    await writeFile(outside, JSON.stringify({ details: "leak" }));

    expect(await run(library((api) => api.detail(outside)))).toBeNull();
  });
});

describe("prts resolve", () => {
  it("downloads an assignment, saves it and maps the stage id to the display code", async () => {
    await writeCache(Date.now());
    handler = (url) => {
      expect(url).toBe(`${API_BASE}/copilot/get/1`);
      return {
        body: {
          status_code: 200,
          data: {
            content: JSON.stringify({
              stage_name: STAGE_ID,
              doc: { title: "终局" },
              difficulty: 1,
              opers: [{ name: "银灰", role: "近卫", skill: 3 }],
            }),
          },
        },
      };
    };

    const result = await run(library((api) => api.resolve("1")));

    expect(result.kind).toBe("single");
    expect(result.title).toBe("终局");
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      copilotId: 1,
      stage: STAGE_CODE,
      title: "终局",
      kind: "normal",
      // difficulty 1: normal only.
      modes: { normal: true, raid: false },
    });
    expect(JSON.parse(await readFile(copilotFile(), "utf8"))).toMatchObject({ stage_name: STAGE_ID });
  });

  it("reports an input that is not a copilot reference", async () => {
    const error = await failure(library((api) => api.resolve("hello")));

    expect(error.message).toBe("请输入作业编号、PRTS 链接，或 prts://s/<作业集编号>");
    expect(calls).toEqual([]);
  });

  it("reports an assignment the server does not know", async () => {
    handler = () => ({ body: { status_code: 404, message: "作业不存在" } });

    const error = await failure(library((api) => api.resolve("1")));

    expect(error.message).toBe("作业不存在");
  });
});

describe("prts search", () => {
  it("translates a typed stage code into the internal stage id and maps the rows", async () => {
    await writeCache(Date.now());
    let query = "";
    handler = (url) => {
      query = url;
      return {
        body: {
          data: {
            page: 1,
            total: 1,
            has_next: false,
            data: [
              {
                id: 12,
                content: JSON.stringify({
                  stage_name: STAGE_ID,
                  difficulty: 3,
                  doc: { title: "终局", details: "说明" },
                  opers: [{ name: "银灰", role: "近卫", skill: 3 }],
                }),
                uploader: "作者",
                uploader_id: "u-1",
                views: 42,
                hot_score: 7,
                rating_level: 3,
                minimum_required: "无",
              },
            ],
          },
        },
      };
    };

    const result = await run(library((api) => api.search({ stage: "1-7" })));

    expect(query).toContain("/copilot/query?");
    expect(query).toContain("level_keyword=main_01-07");
    expect(result).toMatchObject({ page: 1, total: 1, hasNext: false });
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      id: 12,
      title: "终局",
      stage: STAGE_ID,
      stageCode: STAGE_CODE,
      difficulty: 3,
      uploader: "作者",
      views: 42,
    });
    expect(result.items[0]?.operators).toEqual([{ name: "银灰", role: "近卫", skill: 3 }]);
  });

  it("reports a failed search", async () => {
    await writeCache(Date.now());
    vi.stubGlobal("fetch", async () => {
      throw new Error("connect ECONNREFUSED");
    });

    const error = await failure(library((api) => api.search({ document: "1-7" })));

    expect(error.message).toBe("作业搜索失败");
  });
});

describe("prts like", () => {
  it("does nothing for a local assignment", async () => {
    await run(library((api) => api.like(0)));
    await run(library((api) => api.like(-3)));
    await run(library((api) => api.like(1.5)));

    expect(calls).toEqual([]);
  });

  it("posts the rating for a PRTS assignment", async () => {
    handler = () => ({ body: { status_code: 200 } });

    await run(library((api) => api.like(7)));

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${API_BASE}/copilot/rating`);
    expect(calls[0]?.init?.method).toBe("POST");
    const sent = calls[0]?.init?.body as string;
    expect(JSON.parse(sent)).toEqual({ id: 7, rating: "Like" });
  });
});
