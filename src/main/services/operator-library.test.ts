// The real Node FileSystem layer over a temp directory is the test boundary; the
// platform package annotates it unstable upstream.
/* oxlint-disable effecttsgo/unstable-api-usage */
import { layer as NodeFileSystemLayer } from "@effect/platform-node/NodeFileSystem";
import { Effect, Layer } from "effect";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CoreInfo } from "../../shared/schemas";
import type { MaaxError } from "../errors";
import { EventBusLive } from "../events";
import { coreLibraryName } from "../platform";
import { CoreRegistry, CoreRegistryLive } from "./core-registry";
import { OperatorLibrary, OperatorLibraryLive, type OperatorLibraryApi } from "./operator-library";
import { AppPaths, type AppPathInfo } from "./paths";
import { Settings, SettingsLive } from "./settings";

const electron = vi.hoisted(() => ({ imageRequests: [] as string[] }));

vi.mock("electron", async () => {
  const { existsSync } = await import("node:fs");
  const { tmpdir: systemTemp } = await import("node:os");
  return {
    app: { getPath: () => systemTemp(), isPackaged: false },
    nativeImage: {
      createFromPath: (path: string) => {
        electron.imageRequests.push(path);
        return {
          isEmpty: () => !existsSync(path),
          resize: () => ({ toDataURL: () => "data:image/png;base64,avatar" }),
        };
      },
    },
  };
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

const BATTLE_DATA = {
  chars: {
    char_002_amiya: { name: "阿米娅", name_en: "Amiya", rarity: 5, profession: "CASTER", sortIndex: 10 },
    char_134_ifrit: { name: "伊芙利特", name_en: "Ifrit", rarity: 6, profession: "CASTER", sortIndex: 20 },
    char_291_gladii: { name: "格劳克斯", name_en: "Glaucus", rarity: 6, profession: "SUPPORTER", sortIndex: 5 },
    char_285_medic: { name: "Lancet-2", name_en: "Lancet-2", rarity: 1, profession: "MEDIC", sortIndex: 30 },
    trap_001: { name: "夹子", name_en: "Trap", rarity: 1, profession: "TRAP", sortIndex: 1 },
  },
};

const RECRUITMENT = {
  priority: [
    {
      opers: [
        { name: "伊芙利特", is_start: true },
        { name: "格劳克斯", is_start: true },
        { name: "阿米娅", is_start: false },
      ],
    },
  ],
};

type Deps = OperatorLibrary | CoreRegistry | Settings;

let directory = "";
let testLayer: Layer.Layer<Deps>;

const run = <A, E>(effect: Effect.Effect<A, E, Deps>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(testLayer)));

const failure = <A>(effect: Effect.Effect<A, MaaxError, Deps>): Promise<MaaxError> => run(Effect.flip(effect));

const library = <A, E, R>(
  use: (api: OperatorLibraryApi) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, OperatorLibrary | R> =>
  Effect.gen(function* () {
    const api = yield* OperatorLibrary;
    return yield* use(api);
  });

interface CoreFixture {
  readonly battleData?: unknown;
  readonly rawBattleData?: string;
  readonly recruitment?: unknown;
  readonly avatars?: ReadonlyArray<string>;
}

const makeCore = async (root: string, fixture: CoreFixture = {}): Promise<string> => {
  const resource = join(root, "resource");
  await mkdir(join(resource, "template", "avatar"), { recursive: true });
  await writeFile(join(root, coreLibraryName()), "native");
  await writeFile(join(resource, "config.json"), "{}");
  if (fixture.rawBattleData !== undefined) {
    await writeFile(join(resource, "battle_data.json"), fixture.rawBattleData);
  } else if (fixture.battleData !== false) {
    await writeFile(join(resource, "battle_data.json"), JSON.stringify(fixture.battleData ?? BATTLE_DATA));
  }
  if (fixture.recruitment !== undefined) {
    const file = join(resource, "roguelike", "Phantom", "recruitment.json");
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(fixture.recruitment));
  }
  for (const id of fixture.avatars ?? []) await writeFile(join(resource, "template", "avatar", `${id}.png`), "png");
  return root;
};

const addCore = async (root: string, version = "v5.1.0"): Promise<CoreInfo> =>
  await run(
    Effect.gen(function* () {
      const registry = yield* CoreRegistry;
      const core = yield* registry.addLocal(root);
      // The catalogue reads the version, not the directory name.
      yield* registry.markVersion(core.id, version);
      return { ...core, version };
    }),
  );

const selectCore = (id: string | null): Effect.Effect<void, MaaxError, Deps> =>
  Effect.gen(function* () {
    const settings = yield* Settings;
    yield* settings.update({ activeCoreId: id });
  });

beforeEach(async () => {
  vi.stubEnv("MAAX_DEV_CORE", "");
  directory = await mkdtemp(join(tmpdir(), "maax-"));
  electron.imageRequests.length = 0;
  testLayer = OperatorLibraryLive.pipe(
    Layer.provideMerge(CoreRegistryLive),
    Layer.provideMerge(SettingsLive),
    Layer.provideMerge(EventBusLive),
    Layer.provide(Layer.succeed(AppPaths, pathsFor(directory))),
    Layer.provide(NodeFileSystemLayer),
  );
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

describe("operator search", () => {
  it("matches the Chinese and the English name and hides trap summons", async () => {
    const root = await makeCore(join(directory, "core"));
    await addCore(root);

    const { chinese, english, traps, empty } = await run(
      library((api) =>
        Effect.gen(function* () {
          return {
            chinese: yield* api.search("伊芙"),
            english: yield* api.search("amiya"),
            traps: yield* api.search("夹子"),
            empty: yield* api.search("   "),
          };
        }),
      ),
    );

    expect(chinese).toEqual([
      { id: "char_134_ifrit", name: "伊芙利特", nameEn: "Ifrit", rarity: 6, profession: "CASTER" },
    ]);
    expect(english).toEqual([
      { id: "char_002_amiya", name: "阿米娅", nameEn: "Amiya", rarity: 5, profession: "CASTER" },
    ]);
    expect(traps).toEqual([]);
    expect(empty).toEqual([]);
  });

  it("ranks a prefix match first and breaks ties by rarity", async () => {
    const root = await makeCore(join(directory, "core"));
    await addCore(root);

    const matches = await run(library((api) => api.search("a")));

    // "Amiya" starts with the query; "Glaucus" (6★) and "Lancet-2" (1★) only contain it.
    expect(matches.map((entry) => entry.nameEn)).toEqual(["Amiya", "Glaucus", "Lancet-2"]);
  });

  it("reads the active core and falls back to the newest ready core", async () => {
    const first = await addCore(await makeCore(join(directory, "MAA-v5.1.0")), "v5.1.0");
    const second = await makeCore(join(directory, "MAA-v5.2.0"), {
      battleData: { chars: { char_134_ifrit: BATTLE_DATA.chars.char_134_ifrit } },
    });
    const newest = await addCore(second, "v5.2.0");

    const { fallback, pinned, released } = await run(
      library((api) =>
        Effect.gen(function* () {
          const fallback = yield* api.search("伊芙");
          yield* selectCore(first.id);
          const pinned = yield* api.search("阿米娅");
          yield* selectCore(null);
          const released = yield* api.search("伊芙");
          return { fallback, pinned, released };
        }),
      ),
    );

    expect(fallback.map((entry) => entry.id)).toEqual(["char_134_ifrit"]);
    expect(pinned.map((entry) => entry.id)).toEqual(["char_002_amiya"]);
    expect(released.map((entry) => entry.id)).toEqual(["char_134_ifrit"]);
    expect(newest.version).toBe("v5.2.0");
  });
});

describe("operator errors", () => {
  it("reports a missing core for a search", async () => {
    const error = await failure(library((api) => api.search("阿米娅")));

    expect(error.message).toBe("没有可用的核心，无法读取干员数据");
  });

  it("reports unreadable battle data for a search", async () => {
    const root = await makeCore(join(directory, "core"), { rawBattleData: "{not json" });
    await addCore(root);

    const error = await failure(library((api) => api.search("阿米娅")));

    expect(error.message).toBe("无法读取干员数据");
  });

  it("degrades the suggestion lists to empty instead of failing", async () => {
    const root = await makeCore(join(directory, "core"), { rawBattleData: "{not json" });
    await addCore(root);

    const { roguelike, avatars, known } = await run(
      library((api) =>
        Effect.gen(function* () {
          return {
            roguelike: yield* api.roguelike("Phantom"),
            avatars: yield* api.avatars(["char_002_amiya"]),
            known: yield* api.knownNames,
          };
        }),
      ),
    );

    expect(roguelike).toEqual([]);
    expect(avatars).toEqual([]);
    expect(known).toBeUndefined();
  });

  it("ignores a core that is not ready", async () => {
    const root = await makeCore(join(directory, "core"));
    await addCore(root);
    await rm(join(root, coreLibraryName()));
    await run(
      Effect.gen(function* () {
        const registry = yield* CoreRegistry;
        yield* registry.refresh;
      }),
    );

    const error = await failure(library((api) => api.search("阿米娅")));

    expect(error.message).toBe("没有可用的核心，无法读取干员数据");
  });
});

describe("roguelike operators", () => {
  it("puts the theme's starting operators first, in MAA's order", async () => {
    const root = await makeCore(join(directory, "core"), { recruitment: RECRUITMENT });
    await addCore(root);

    const operators = await run(library((api) => api.roguelike("Phantom")));

    expect(operators.map((entry) => [entry.nameEn, entry.recommended])).toEqual([
      ["Ifrit", true],
      ["Glaucus", true],
      ["Amiya", false],
      ["Lancet-2", false],
    ]);
  });

  it("marks nothing as recommended for a theme without a suggestion file", async () => {
    const root = await makeCore(join(directory, "core"), { recruitment: RECRUITMENT });
    await addCore(root);

    const operators = await run(library((api) => api.roguelike("Nope")));

    expect(operators.every((entry) => !entry.recommended)).toBe(true);
    expect(operators).toHaveLength(4);
  });

  it("returns an empty list without a core", async () => {
    expect(await run(library((api) => api.roguelike("Phantom")))).toEqual([]);
  });
});

describe("operator avatars", () => {
  it("returns avatars for existing files only, deduplicated and filtered", async () => {
    const root = await makeCore(join(directory, "core"), { avatars: ["char_002_amiya", "char_285_medic"] });
    await addCore(root);

    const avatars = await run(
      library((api) =>
        api.avatars(["char_002_amiya", "char_134_ifrit", "../evil", "char_002_amiya", "char_285_medic"]),
      ),
    );

    expect(avatars).toEqual([
      { id: "char_002_amiya", dataUrl: "data:image/png;base64,avatar" },
      { id: "char_285_medic", dataUrl: "data:image/png;base64,avatar" },
    ]);
    expect(electron.imageRequests).toHaveLength(3);
  });

  it("reuses a decoded avatar for the same core", async () => {
    const root = await makeCore(join(directory, "core"), { avatars: ["char_002_amiya"] });
    await addCore(root);

    const [first, second] = await run(
      library((api) =>
        Effect.gen(function* () {
          return [yield* api.avatars(["char_002_amiya"]), yield* api.avatars(["char_002_amiya"])];
        }),
      ),
    );

    expect(first).toEqual(second);
    expect(electron.imageRequests.filter((path) => path.endsWith("char_002_amiya.png"))).toHaveLength(1);
  });

  it("returns an empty list without a core", async () => {
    expect(await run(library((api) => api.avatars(["char_002_amiya"])))).toEqual([]);
  });
});

describe("known operator names", () => {
  it("collects Chinese and English names but not traps", async () => {
    const root = await makeCore(join(directory, "core"));
    await addCore(root);

    const names = await run(library((api) => api.knownNames));

    expect(names).toBeInstanceOf(Set);
    expect([...(names ?? [])].sort()).toEqual(
      ["Amiya", "Glaucus", "Ifrit", "Lancet-2", "格劳克斯", "阿米娅", "伊芙利特"].sort(),
    );
  });

  it("is undefined without a core", async () => {
    expect(await run(library((api) => api.knownNames))).toBeUndefined();
  });
});
