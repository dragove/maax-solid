import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AppSettingsSchema,
  DEFAULT_SETTINGS,
  type AppSettings,
  type AppSettingsPatch,
  type CoreInfo,
} from "../../shared/schemas";
import { MaaxError } from "../errors";
import { coreLibraryName } from "../platform";
import { createCoreRegistry, type CoreRegistryApi } from "./core-registry";
import { createOperatorLibrary, type OperatorImageSource, type OperatorLibraryApi } from "./operator-library";
import type { AppPathInfo } from "./paths";

const imageRequests: string[] = [];

/** Stands in for `nativeImage.createFromPath(...).resize(...).toDataURL()`. */
const images: OperatorImageSource = {
  avatar: (path) => {
    imageRequests.push(path);
    return existsSync(path) ? "data:image/png;base64,avatar" : undefined;
  },
};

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

interface TestSettings {
  readonly get: () => AppSettings;
  readonly update: (patch: AppSettingsPatch) => Promise<AppSettings>;
}

/** The library only reads `get()`; the tests need `update()` to move the choice. */
const createTestSettings = (): TestSettings => {
  let current: AppSettings = DEFAULT_SETTINGS;
  return {
    get: () => current,
    update: async (patch) => {
      const next: Record<string, unknown> = { ...current, ...patch };
      if (patch.activeCoreId === null) delete next.activeCoreId;
      current = AppSettingsSchema.assert(next);
      return current;
    },
  };
};

let directory = "";
let settings: TestSettings;
let registry: CoreRegistryApi;
let library: OperatorLibraryApi;

const failure = async (call: Promise<unknown>): Promise<MaaxError> => {
  const error = await call.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  if (!(error instanceof MaaxError)) throw new Error(`expected a MaaxError, got ${String(error)}`);
  return error;
};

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

const addCore = async (root: string, version = "v5.1.0"): Promise<CoreInfo> => {
  const core = await registry.addLocal(root);
  // The catalogue reads the version, not the directory name.
  await registry.markVersion(core.id, version);
  return { ...core, version };
};

const selectCore = (id: string | null): Promise<AppSettings> => settings.update({ activeCoreId: id });

beforeEach(async () => {
  vi.stubEnv("MAAX_DEV_CORE", "");
  directory = await mkdtemp(join(tmpdir(), "maax-"));
  imageRequests.length = 0;
  settings = createTestSettings();
  registry = await createCoreRegistry({ paths: pathsFor(directory) });
  library = createOperatorLibrary({ settings, registry, images });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

describe("operator search", () => {
  it("matches the Chinese and the English name and hides trap summons", async () => {
    const root = await makeCore(join(directory, "core"));
    await addCore(root);

    const chinese = await library.search("伊芙");
    const english = await library.search("amiya");
    const traps = await library.search("夹子");
    const empty = await library.search("   ");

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

    const matches = await library.search("a");

    // "Amiya" starts with the query; "Glaucus" (6★) and "Lancet-2" (1★) only contain it.
    expect(matches.map((entry) => entry.nameEn)).toEqual(["Amiya", "Glaucus", "Lancet-2"]);
  });

  it("reads the active core and falls back to the newest ready core", async () => {
    const first = await addCore(await makeCore(join(directory, "MAA-v5.1.0")), "v5.1.0");
    const second = await makeCore(join(directory, "MAA-v5.2.0"), {
      battleData: { chars: { char_134_ifrit: BATTLE_DATA.chars.char_134_ifrit } },
    });
    const newest = await addCore(second, "v5.2.0");

    const fallback = await library.search("伊芙");
    await selectCore(first.id);
    const pinned = await library.search("阿米娅");
    await selectCore(null);
    const released = await library.search("伊芙");

    expect(fallback.map((entry) => entry.id)).toEqual(["char_134_ifrit"]);
    expect(pinned.map((entry) => entry.id)).toEqual(["char_002_amiya"]);
    expect(released.map((entry) => entry.id)).toEqual(["char_134_ifrit"]);
    expect(newest.version).toBe("v5.2.0");
  });
});

describe("operator errors", () => {
  it("reports a missing core for a search", async () => {
    const error = await failure(library.search("阿米娅"));

    expect(error.message).toBe("没有可用的核心，无法读取干员数据");
  });

  it("reports unreadable battle data for a search", async () => {
    const root = await makeCore(join(directory, "core"), { rawBattleData: "{not json" });
    await addCore(root);

    const error = await failure(library.search("阿米娅"));

    expect(error.message).toBe("无法读取干员数据");
  });

  it("degrades the suggestion lists to empty instead of failing", async () => {
    const root = await makeCore(join(directory, "core"), { rawBattleData: "{not json" });
    await addCore(root);

    const roguelike = await library.roguelike("Phantom");
    const avatars = library.avatars(["char_002_amiya"]);
    const known = await library.knownNames();

    expect(roguelike).toEqual([]);
    expect(avatars).toEqual([]);
    expect(known).toBeUndefined();
  });

  it("ignores a core that is not ready", async () => {
    const root = await makeCore(join(directory, "core"));
    await addCore(root);
    await rm(join(root, coreLibraryName()));
    await registry.refresh();

    const error = await failure(library.search("阿米娅"));

    expect(error.message).toBe("没有可用的核心，无法读取干员数据");
  });
});

describe("roguelike operators", () => {
  it("puts the theme's starting operators first, in MAA's order", async () => {
    const root = await makeCore(join(directory, "core"), { recruitment: RECRUITMENT });
    await addCore(root);

    const operators = await library.roguelike("Phantom");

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

    const operators = await library.roguelike("Nope");

    expect(operators.every((entry) => !entry.recommended)).toBe(true);
    expect(operators).toHaveLength(4);
  });

  it("returns an empty list without a core", async () => {
    expect(await library.roguelike("Phantom")).toEqual([]);
  });
});

describe("operator avatars", () => {
  it("returns avatars for existing files only, deduplicated and filtered", async () => {
    const root = await makeCore(join(directory, "core"), { avatars: ["char_002_amiya", "char_285_medic"] });
    await addCore(root);

    const avatars = library.avatars([
      "char_002_amiya",
      "char_134_ifrit",
      "../evil",
      "char_002_amiya",
      "char_285_medic",
    ]);

    expect(avatars).toEqual([
      { id: "char_002_amiya", dataUrl: "data:image/png;base64,avatar" },
      { id: "char_285_medic", dataUrl: "data:image/png;base64,avatar" },
    ]);
    expect(imageRequests).toHaveLength(3);
  });

  it("reuses a decoded avatar for the same core", async () => {
    const root = await makeCore(join(directory, "core"), { avatars: ["char_002_amiya"] });
    await addCore(root);

    const first = library.avatars(["char_002_amiya"]);
    const second = library.avatars(["char_002_amiya"]);

    expect(first).toEqual(second);
    expect(imageRequests.filter((path) => path.endsWith("char_002_amiya.png"))).toHaveLength(1);
  });

  it("returns an empty list without a core", async () => {
    expect(library.avatars(["char_002_amiya"])).toEqual([]);
  });
});

describe("known operator names", () => {
  it("collects Chinese and English names but not traps", async () => {
    const root = await makeCore(join(directory, "core"));
    await addCore(root);

    const names = await library.knownNames();

    expect(names).toBeInstanceOf(Set);
    expect([...(names ?? [])].sort()).toEqual(
      ["Amiya", "Glaucus", "Ifrit", "Lancet-2", "格劳克斯", "阿米娅", "伊芙利特"].sort(),
    );
  });

  it("is undefined without a core", async () => {
    expect(await library.knownNames()).toBeUndefined();
  });
});
