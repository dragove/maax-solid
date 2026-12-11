import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CoreInfo } from "../../shared/schemas";
import { MaaxError } from "../errors";
import { coreLibraryName } from "../platform";
import { createCoreRegistry, type CoreRegistryApi } from "./core-registry";
import type { AppPathInfo } from "./paths";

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

const LIBRARY = coreLibraryName();
const RESOURCE_CONFIG = join("resource", "config.json");
const STAMP = "2024-01-02 03:04:05.000";

let directory = "";
let opened: CoreRegistryApi | undefined;

/**
 * Built on first use, because construction loads `cores.json`: several tests
 * write that file before the first call.
 */
const registry = async (): Promise<CoreRegistryApi> => {
  opened ??= await createCoreRegistry({ paths: pathsFor(directory) });
  return opened;
};

const failure = async (call: Promise<unknown>): Promise<MaaxError> => {
  const error = await call.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  if (!(error instanceof MaaxError)) throw new Error(`expected a MaaxError, got ${String(error)}`);
  return error;
};

interface CoreFixture {
  readonly lib?: boolean;
  readonly config?: boolean;
  readonly stamp?: string;
}

const makeCore = async (root: string, fixture: CoreFixture = {}): Promise<string> => {
  await mkdir(join(root, "resource"), { recursive: true });
  if (fixture.lib !== false) await writeFile(join(root, LIBRARY), "native");
  if (fixture.config !== false) await writeFile(join(root, "resource", "config.json"), "{}");
  if (fixture.stamp !== undefined) {
    await writeFile(join(root, "resource", "version.json"), JSON.stringify({ last_updated: fixture.stamp }));
  }
  return root;
};

const coresFile = (): string => join(directory, "config", "cores.json");

beforeEach(async () => {
  vi.stubEnv("MAAX_DEV_CORE", "");
  directory = await mkdtemp(join(tmpdir(), "maax-"));
  opened = undefined;
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

describe("core registry scanning", () => {
  it("reports version, paths and the resource stamp of an installed core", async () => {
    const root = await makeCore(join(directory, "MAA-v5.2.0-linux-x86_64"), { stamp: STAMP });

    const core = await (await registry()).addLocal(root);

    expect(core).toMatchObject({
      // The archive-name parser keeps the platform token: "MAA-v5.2.0-linux-x86_64"
      // becomes "v5.2.0-linux". Pinned as-is; see notes.
      version: "v5.2.0-linux",
      label: "MAA-v5.2.0-linux-x86_64",
      channel: "local",
      source: "import",
      managed: false,
      status: "ready",
      root,
      libPath: join(root, LIBRARY),
      resourcePath: join(root, "resource"),
      resourceStamp: STAMP,
    });
    expect(core.id).toMatch(/^local:[0-9a-f]{10}$/u);
  });

  it("reports a directory without the native library as invalid instead of throwing", async () => {
    const root = await makeCore(join(directory, "not-a-core"), { lib: false });
    const api = await registry();

    const error = await failure(api.addLocal(root));

    expect(error.message).toBe("这个目录不是有效的 MaaCore 安装");
    expect(error.detail).toContain(LIBRARY);
    expect(error.detail).toContain(RESOURCE_CONFIG);
    expect(api.list()).toEqual([]);
  });

  it("reports a directory without resource/config.json as invalid", async () => {
    const root = await makeCore(join(directory, "half-a-core"), { config: false });
    const api = await registry();

    const error = await failure(api.addLocal(root));

    expect(error.message).toBe("这个目录不是有效的 MaaCore 安装");
    expect(api.list()).toEqual([]);
  });

  it("rejects an empty directory name", async () => {
    const error = await failure((await registry()).addLocal("   "));
    expect(error.message).toBe("目录为空");
  });

  it("accepts a core without resource/version.json and omits the stamp", async () => {
    const root = await makeCore(join(directory, "MAA-v5.0.0-linux-x86_64"));

    const core = await (await registry()).addLocal(root);

    expect(core.status).toBe("ready");
    expect(core.resourceStamp).toBeUndefined();
    expect(JSON.parse(await readFile(coresFile(), "utf8"))).toHaveLength(1);
  });

  it("keeps a corrupt version.json from hiding the resource tree", async () => {
    const root = await makeCore(join(directory, "MAA-v5.0.0-linux-x86_64"));
    await writeFile(join(root, "resource", "version.json"), "{not json");

    const core = await (await registry()).addLocal(root);

    expect(core.status).toBe("ready");
    expect(core.resourceStamp).toBeUndefined();
  });

  it("derives a version from the directory name when it is not a MAA release name", async () => {
    const numbered = await makeCore(join(directory, "9.1.0"));
    const custom = await makeCore(join(directory, "custom-core"));
    const api = await registry();

    expect((await api.addLocal(numbered)).version).toBe("v9.1.0");
    expect((await api.addLocal(custom)).version).toBe("custom-core");
  });
});

describe("core registry refresh", () => {
  it("revalidates status and drops a stamp whose file disappeared", async () => {
    const root = await makeCore(join(directory, "MAA-v5.2.0-linux-x86_64"), { stamp: STAMP });
    const api = await registry();
    const core = await api.addLocal(root);

    await rm(join(root, "resource", "version.json"));
    const [refreshed] = await api.refresh();

    expect(refreshed?.id).toBe(core.id);
    expect(refreshed?.status).toBe("ready");
    expect(refreshed?.resourceStamp).toBeUndefined();
    const stored = JSON.parse(await readFile(coresFile(), "utf8")) as ReadonlyArray<CoreInfo>;
    expect(stored[0]?.resourceStamp).toBeUndefined();
  });

  it("marks a core whose native library disappeared as missing", async () => {
    const root = await makeCore(join(directory, "MAA-v5.2.0-linux-x86_64"), { stamp: STAMP });
    const api = await registry();
    const core = await api.addLocal(root);

    await rm(join(root, LIBRARY));
    const [refreshed] = await api.refresh();

    expect(refreshed?.id).toBe(core.id);
    expect(refreshed?.status).toBe("missing");
    expect(refreshed?.resourceStamp).toBeUndefined();
  });

  it("marks a core without resource/config.json as broken", async () => {
    const root = await makeCore(join(directory, "MAA-v5.2.0-linux-x86_64"), { stamp: STAMP });
    const api = await registry();
    await api.addLocal(root);

    await rm(join(root, "resource", "config.json"));
    const [refreshed] = await api.refresh();

    expect(refreshed?.status).toBe("broken");
  });

  it("keeps ids stable when a repaired directory is added again", async () => {
    const root = await makeCore(join(directory, "MAA-v5.2.0-linux-x86_64"), { stamp: STAMP });
    const api = await registry();
    const first = await api.addLocal(root);
    await api.refresh();

    const again = await api.addLocal(root);

    expect(again.id).toBe(first.id);
    expect(api.list()).toHaveLength(1);
  });

  it("keeps the previous entry when re-adding a directory that became invalid", async () => {
    const root = await makeCore(join(directory, "MAA-v5.2.0-linux-x86_64"), { stamp: STAMP });
    const api = await registry();
    const first = await api.addLocal(root);

    await rm(join(root, LIBRARY));
    await failure(api.addLocal(root));

    const [entry] = api.list();
    expect(entry?.id).toBe(first.id);
  });

  it("sorts the catalogue by version, newest first", async () => {
    const roots: string[] = [];
    for (const version of ["5.1.0", "5.10.0", "5.2.0"]) {
      roots.push(await makeCore(join(directory, `MAA-v${version}-linux-x86_64`)));
    }
    const api = await registry();
    for (const root of roots) await api.addLocal(root);

    expect(api.list().map((core) => core.version)).toEqual(
      ["v5.10.0", "v5.2.0", "v5.1.0"].map((version) => `${version}-linux`),
    );
  });
});

describe("core registry persistence", () => {
  it("writes the catalogue atomically and reopens it from disk", async () => {
    const root = await makeCore(join(directory, "MAA-v5.1.0-linux-x86_64"), { stamp: STAMP });

    const core = await (await registry()).addLocal(root, "download", true);

    const stored = JSON.parse(await readFile(coresFile(), "utf8")) as ReadonlyArray<CoreInfo>;
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      id: core.id,
      root,
      source: "download",
      managed: true,
      status: "ready",
      resourceStamp: STAMP,
    });
    expect((await registry()).list()).toEqual([core]);
  });

  it("falls back to an empty catalogue when cores.json is not JSON", async () => {
    await mkdir(join(directory, "config"), { recursive: true });
    await writeFile(coresFile(), "{not json");

    expect((await registry()).list()).toEqual([]);
  });

  it("falls back to an empty catalogue when cores.json has the wrong shape", async () => {
    await mkdir(join(directory, "config"), { recursive: true });
    await writeFile(coresFile(), JSON.stringify([{ id: "" }]));

    expect((await registry()).list()).toEqual([]);
  });

  it("removes an entry and persists the new catalogue", async () => {
    const keep = await makeCore(join(directory, "MAA-v5.2.0-linux-x86_64"));
    const drop = await makeCore(join(directory, "MAA-v5.1.0-linux-x86_64"));
    const api = await registry();
    const kept = await api.addLocal(keep);
    const dropped = await api.addLocal(drop);

    const remaining = await api.remove(dropped.id);

    expect(remaining.map((core) => core.id)).toEqual([kept.id]);
    expect(JSON.parse(await readFile(coresFile(), "utf8"))).toEqual([kept]);
  });

  it("markVersion updates the stored version without touching the root", async () => {
    const root = await makeCore(join(directory, "MAA-v5.2.0-linux-x86_64"));
    const api = await registry();
    const core = await api.addLocal(root);

    await api.markVersion(core.id, "v9.9.9");

    expect(api.get(core.id)).toMatchObject({ version: "v9.9.9", root });
    expect(JSON.parse(await readFile(coresFile(), "utf8"))[0]).toMatchObject({ id: core.id, version: "v9.9.9" });
  });

  it("returns undefined for an unknown id", async () => {
    expect((await registry()).get("local:missing")).toBeUndefined();
  });
});

describe("core registry relocation", () => {
  it("points an entry at a moved directory and revalidates it in place", async () => {
    const root = await makeCore(join(directory, "MAA-v5.2.0-linux-x86_64"), { stamp: STAMP });
    const api = await registry();
    const core = await api.addLocal(root);
    const moved = await makeCore(join(directory, "moved", "MAA-v5.3.0-linux-x86_64"), {
      stamp: "2024-02-02 00:00:00.000",
    });

    const relocated = await api.relocate(core.id, moved);

    expect(relocated).toMatchObject({
      id: core.id,
      root: moved,
      libPath: join(moved, LIBRARY),
      resourcePath: join(moved, "resource"),
      status: "ready",
      resourceStamp: "2024-02-02 00:00:00.000",
    });
    expect(api.list()).toEqual([relocated]);
  });

  it("refuses to relocate an unknown entry", async () => {
    const moved = await makeCore(join(directory, "moved"));

    const error = await failure((await registry()).relocate("local:missing", moved));

    expect(error.message).toBe("核心不存在");
  });

  it("refuses to relocate onto a directory that is not a core", async () => {
    const root = await makeCore(join(directory, "MAA-v5.2.0-linux-x86_64"));
    const api = await registry();
    const core = await api.addLocal(root);
    const empty = join(directory, "empty");
    await mkdir(empty, { recursive: true });

    const error = await failure(api.relocate(core.id, empty));

    expect(error.message).toBe("移动后的目录不是有效的 MaaCore 安装");
    expect(api.get(core.id)).toMatchObject({ root });
  });
});
