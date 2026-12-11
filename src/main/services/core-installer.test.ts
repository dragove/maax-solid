// The real Node FileSystem layer over a temp directory is the test boundary; the
// platform package annotates it unstable upstream.
/* oxlint-disable effecttsgo/unstable-api-usage */
import { layer as NodeFileSystemLayer } from "@effect/platform-node/NodeFileSystem";
import { Effect, Layer } from "effect";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CoreInfo, MaaxEvent } from "../../shared/schemas";
import { maaxError, type MaaxError } from "../errors";
import { EventBus, EventBusLive } from "../events";
import { coreLibraryName } from "../platform";
import { CoreRegistry, CoreRegistryLive } from "./core-registry";
import { CoreInstaller, CoreInstallerLive, type CoreInstallerApi } from "./core-installer";
import { platformSuffixFor } from "./core-release";
import { Downloader, type DownloadOptions, type DownloadResult } from "./download";
import { AppPaths, type AppPathInfo } from "./paths";
import { Settings, SettingsLive } from "./settings";

const electron = vi.hoisted(() => ({
  dialogs: [] as Array<Record<string, unknown>>,
  response: 0,
}));

vi.mock("electron", async () => {
  const { tmpdir: systemTemp } = await import("node:os");
  return {
    app: { getPath: () => systemTemp(), isPackaged: false, getLocale: () => "zh-CN" },
    BrowserWindow: { getFocusedWindow: () => undefined },
    dialog: {
      showMessageBox: async (options: Record<string, unknown>) => {
        electron.dialogs.push(options);
        return { response: electron.response, checkboxChecked: false };
      },
    },
  };
});

/* -------------------------------------------------------------------------- */
/* STORED-only zip writer so archives are built byte by byte                   */
/* -------------------------------------------------------------------------- */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[index] = value >>> 0;
  }
  return table;
})();

const crc32 = (data: Buffer): number => {
  let value = 0xffffffff;
  for (const byte of data) value = CRC_TABLE[(value ^ byte) & 0xff]! ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
};

interface TestEntry {
  readonly name: string;
  readonly data?: string;
}

const buildZip = (entries: ReadonlyArray<TestEntry>): Buffer => {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const data = Buffer.from(entry.data ?? "", "utf8");
    const mode = entry.name.endsWith("/") ? 0o040755 : 0o100644;
    const checksum = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0021, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x031e, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0021, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE((mode << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);

    locals.push(local, name, data);
    centrals.push(central, name);
    offset += local.length + name.length + data.length;
  }

  const centralDirectory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);

  return Buffer.concat([...locals, centralDirectory, end]);
};

/* -------------------------------------------------------------------------- */

const STAMP = "2024-01-02 03:04:05.000";
const RELEASE_VERSION = "v5.2.0";
const ARCHIVE_ROOT = `MAA-${RELEASE_VERSION}-linux-x86_64`;
const SUFFIX = platformSuffixFor(process.platform, process.arch) ?? "";
const ASSET_NAME = `MaaCore-v5.2.0-${SUFFIX}.zip`;
const ASSET_SIZE = 4096;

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

const releaseBody = (version = RELEASE_VERSION): unknown => ({
  version,
  details: {
    published_at: "2024-01-02T03:04:05.000Z",
    assets: [
      {
        name: "MaaCore-v5.2.0-linux-x86_64-Component.json",
        size: 12,
        browser_download_url: "https://core.invalid/c.json",
      },
      { name: ASSET_NAME, size: ASSET_SIZE, browser_download_url: "https://core.invalid/core.zip" },
    ],
  },
});

const coreArchive = (root = ARCHIVE_ROOT, extra: ReadonlyArray<TestEntry> = []): Buffer =>
  buildZip([
    { name: `${root}/` },
    { name: `${root}/${coreLibraryName()}`, data: "native" },
    { name: `${root}/resource/config.json`, data: "{}" },
    { name: `${root}/resource/version.json`, data: JSON.stringify({ last_updated: STAMP }) },
    ...extra,
  ]);

interface DownloadRequest {
  readonly url: string;
  readonly destination: string;
  readonly options: DownloadOptions;
}

type FakeDownload = (url: string, destination: string, options: DownloadOptions) => Promise<DownloadResult>;

let directory = "";
let downloads: DownloadRequest[] = [];
let download: FakeDownload;
let response: { status: number; body: unknown } = { status: 200, body: undefined };
let fetchCalls: string[] = [];
let testLayer: Layer.Layer<Deps>;

type Deps = CoreInstaller | CoreRegistry | Settings | EventBus;

const run = <A, E>(effect: Effect.Effect<A, E, Deps>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(testLayer)));

const failure = <A>(effect: Effect.Effect<A, MaaxError, Deps>): Promise<MaaxError> => run(Effect.flip(effect));

interface Collected<A> {
  readonly value: A;
  readonly events: ReadonlyArray<MaaxEvent>;
}

/** Run one installer call while recording every event it publishes. */
const collect = <A>(
  use: (installer: CoreInstallerApi) => Effect.Effect<A, MaaxError, CoreRegistry | Settings>,
): Effect.Effect<Collected<A>, MaaxError, Deps> =>
  Effect.gen(function* () {
    const installer = yield* CoreInstaller;
    const bus = yield* EventBus;
    const events: MaaxEvent[] = [];
    const off = bus.on((event) => events.push(event));
    const value = yield* use(installer).pipe(Effect.ensuring(Effect.sync(off)));
    return { value, events };
  });

const progressOf = (events: ReadonlyArray<MaaxEvent>) =>
  events.flatMap((event) => (event._tag === "download-progress" ? [event] : []));

const phasesOf = (events: ReadonlyArray<MaaxEvent>): ReadonlyArray<string> =>
  progressOf(events).map((event) => event.phase);

const registryList = (): Promise<ReadonlyArray<CoreInfo>> =>
  run(
    Effect.gen(function* () {
      const registry = yield* CoreRegistry;
      return yield* registry.list;
    }),
  );

const addCore = async (root: string, managed = false): Promise<CoreInfo> =>
  await run(
    Effect.gen(function* () {
      const registry = yield* CoreRegistry;
      return yield* registry.addLocal(root, "download", managed);
    }),
  );

const makeCore = async (root: string, marker = "old"): Promise<string> => {
  await mkdir(join(root, "resource"), { recursive: true });
  await writeFile(join(root, coreLibraryName()), marker);
  await writeFile(join(root, "resource", "config.json"), "{}");
  await writeFile(join(root, "resource", "version.json"), JSON.stringify({ last_updated: STAMP }));
  return root;
};

const workspaces = async (parent: string, prefix: string): Promise<ReadonlyArray<string>> =>
  (await readdir(parent).catch(() => [])).filter((name) => name.startsWith(prefix));

const writeArchive = async (destination: string, bytes: Buffer): Promise<DownloadResult> => {
  await writeFile(destination, bytes);
  return { bytes: bytes.length, total: bytes.length };
};

beforeEach(async () => {
  for (const name of ["MAAX_DEV_CORE", "MAAX_AUTO_CONFIRM_DOWNLOAD", "MAAX_CORE_RELEASE_URL"]) vi.stubEnv(name, "");
  directory = await mkdtemp(join(tmpdir(), "maax-"));
  downloads = [];
  fetchCalls = [];
  response = { status: 200, body: releaseBody() };
  electron.dialogs.length = 0;
  electron.response = 0;
  download = async (url, destination, options) => {
    downloads.push({ url, destination, options });
    const result = await writeArchive(destination, coreArchive());
    options.onProgress?.(result.bytes, result.total);
    return result;
  };
  vi.stubGlobal("fetch", async (url: string | URL) => {
    fetchCalls.push(String(url));
    return {
      ok: response.status >= 200 && response.status < 300,
      status: response.status,
      json: async () => response.body,
    };
  });
  testLayer = CoreInstallerLive.pipe(
    Layer.provideMerge(CoreRegistryLive),
    Layer.provideMerge(SettingsLive),
    Layer.provideMerge(EventBusLive),
    Layer.provide(
      Layer.succeed(Downloader, {
        download: (url, destination, options = {}) =>
          // The real Downloader reports transport failures as a MaaxError whose
          // message is the underlying reason.
          Effect.tryPromise({
            try: () => download(url, destination, options),
            catch: (cause) => maaxError(cause instanceof Error ? cause.message : String(cause)),
          }),
      }),
    ),
    Layer.provide(Layer.succeed(AppPaths, pathsFor(directory))),
    Layer.provide(NodeFileSystemLayer),
  );
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(directory, { recursive: true, force: true });
});

describe.skipIf(SUFFIX === "")("core installer download", () => {
  it("downloads, extracts and registers a core", async () => {
    const { value: core, events } = await run(collect((installer) => installer.downloadStable));

    expect(core).toMatchObject({
      version: RELEASE_VERSION,
      label: RELEASE_VERSION,
      channel: "local",
      source: "download",
      managed: true,
      status: "ready",
      root: join(directory, "cores", RELEASE_VERSION),
      libPath: join(directory, "cores", RELEASE_VERSION, coreLibraryName()),
      resourcePath: join(directory, "cores", RELEASE_VERSION, "resource"),
      resourceStamp: STAMP,
    });
    expect(await readFile(join(directory, "cores", RELEASE_VERSION, "resource", "version.json"), "utf8")).toContain(
      STAMP,
    );
    expect(events.length).toBeGreaterThan(0);
    expect(await registryList()).toEqual([core]);
    expect(JSON.parse(await readFile(join(directory, "config", "cores.json"), "utf8"))).toEqual([core]);
  });

  it("fetches the release metadata once and downloads the platform asset it names", async () => {
    await run(collect((installer) => installer.downloadStable));

    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]).toContain("version/stable.json");
    expect(downloads).toHaveLength(1);
    expect(downloads[0]).toMatchObject({
      url: "https://core.invalid/core.zip",
      options: { total: ASSET_SIZE, label: "MaaCore" },
    });
    expect(downloads[0]?.destination.startsWith(join(directory, "cores", `.install-${RELEASE_VERSION}-`))).toBe(true);
  });

  it("reports progress phases in order and ends with done", async () => {
    const { events } = await run(collect((installer) => installer.downloadStable));

    expect(phasesOf(events)).toEqual(["metadata", "downloading", "downloading", "extracting", "installing", "done"]);
    const progress = progressOf(events);
    expect(progress[0]).toMatchObject({ phase: "metadata", received: 0, total: 0, source: "core" });
    expect(progress.at(-1)).toMatchObject({ phase: "done", received: ASSET_SIZE, total: ASSET_SIZE });
  });

  it("removes the staging workspace after a successful install", async () => {
    await run(collect((installer) => installer.downloadStable));

    expect(await workspaces(join(directory, "cores"), ".install-")).toEqual([]);
    expect(existsSync(downloads[0]?.destination ?? "")).toBe(false);
  });

  it("returns null and downloads nothing when the confirmation dialog is cancelled", async () => {
    electron.response = 1;

    const { value: core, events } = await run(collect((installer) => installer.downloadStable));

    expect(electron.dialogs).toHaveLength(1);
    expect(core).toBeNull();
    expect(downloads).toEqual([]);
    expect(phasesOf(events)).toEqual(["metadata"]);
    expect(await registryList()).toEqual([]);
    expect(existsSync(join(directory, "cores"))).toBe(false);
  });

  it("asks for confirmation with the version, size and source", async () => {
    electron.response = 1;

    await run(collect((installer) => installer.downloadStable));

    expect(electron.dialogs[0]).toMatchObject({
      title: "下载 MaaCore",
      message: `下载 MaaCore ${RELEASE_VERSION}？`,
      buttons: ["下载并安装", "取消"],
      cancelId: 1,
    });
    expect(electron.dialogs[0]?.detail).toContain(ASSET_NAME);
    expect(electron.dialogs[0]?.detail).toContain("https://core.invalid/core.zip");
  });

  it("skips the download when the target directory already holds a core", async () => {
    const target = await makeCore(join(directory, "cores", RELEASE_VERSION), "already");

    const { value: core, events } = await run(collect((installer) => installer.downloadStable));

    expect(downloads).toEqual([]);
    expect(core).toMatchObject({ root: target, status: "ready", managed: true });
    expect(phasesOf(events)).toEqual(["metadata", "done"]);
  });

  it("clears stale staging directories and a partial target before installing", async () => {
    await mkdir(join(directory, "cores", ".install-old-1"), { recursive: true });
    await writeFile(join(directory, "cores", ".install-old-1", "junk"), "junk");
    await mkdir(join(directory, "cores", RELEASE_VERSION), { recursive: true });
    await writeFile(join(directory, "cores", RELEASE_VERSION, "stale.txt"), "stale");

    const { value: core } = await run(collect((installer) => installer.downloadStable));

    expect(core?.status).toBe("ready");
    expect(existsSync(join(directory, "cores", RELEASE_VERSION, "stale.txt"))).toBe(false);
    expect(await workspaces(join(directory, "cores"), ".install-")).toEqual([]);
  });

  it("reports a failed download and leaves no half-installed core", async () => {
    download = async (url, destination, options) => {
      downloads.push({ url, destination, options });
      throw new Error("网络中断");
    };

    const error = await failure(collect((installer) => installer.downloadStable));

    expect(error.message).toBe("下载 MaaCore 失败");
    expect(error.detail).toBe("网络中断");
    expect(existsSync(join(directory, "cores", RELEASE_VERSION))).toBe(false);
    expect(await workspaces(join(directory, "cores"), ".install-")).toEqual([]);
    expect(await registryList()).toEqual([]);
  });

  it("reports a corrupt archive and leaves no half-installed core", async () => {
    download = async (url, destination, options) => {
      downloads.push({ url, destination, options });
      return await writeArchive(destination, Buffer.from("this is not a zip archive"));
    };

    const error = await failure(collect((installer) => installer.downloadStable));

    expect(error.message).toBe("解压 MaaCore 失败");
    expect(existsSync(join(directory, "cores", RELEASE_VERSION))).toBe(false);
    expect(await workspaces(join(directory, "cores"), ".install-")).toEqual([]);
    expect(await registryList()).toEqual([]);
  });

  it("reports an archive that does not contain a core", async () => {
    download = async (url, destination, options) => {
      downloads.push({ url, destination, options });
      return await writeArchive(destination, buildZip([{ name: "readme.txt", data: "nothing here" }]));
    };

    const error = await failure(collect((installer) => installer.downloadStable));

    expect(error.message).toBe("找不到解压后的 MaaCore");
    expect(error.detail).toContain(coreLibraryName());
    expect(existsSync(join(directory, "cores", RELEASE_VERSION))).toBe(false);
    expect(await registryList()).toEqual([]);
  });

  it("reports a release without an archive for this platform", async () => {
    response = {
      status: 200,
      body: {
        version: RELEASE_VERSION,
        details: { assets: [{ name: "MaaCore-other.zip", size: 1, browser_download_url: "x" }] },
      },
    };

    const error = await failure(collect((installer) => installer.downloadStable));

    expect(error.message).toBe(`这个版本没有 ${SUFFIX} 的压缩包`);
    expect(downloads).toEqual([]);
  });
});

describe.skipIf(SUFFIX === "")("core installer update check", () => {
  it("reports an available update with size and publication date", async () => {
    await addCore(await makeCore(join(directory, "cores", "MAA-v5.1.0")));

    const check = await run(
      Effect.gen(function* () {
        const installer = yield* CoreInstaller;
        return yield* installer.checkUpdate;
      }),
    );

    expect(check).toEqual({
      current: "v5.1.0",
      latest: RELEASE_VERSION,
      publishedAt: Date.parse("2024-01-02T03:04:05.000Z"),
      sizeBytes: ASSET_SIZE,
      available: true,
    });
  });

  it("reports no update when the active core is the published version", async () => {
    await addCore(await makeCore(join(directory, "cores", "MAA-v5.2.0")));

    const check = await run(
      Effect.gen(function* () {
        const installer = yield* CoreInstaller;
        return yield* installer.checkUpdate;
      }),
    );

    expect(check).toEqual({
      current: RELEASE_VERSION,
      latest: RELEASE_VERSION,
      publishedAt: Date.parse("2024-01-02T03:04:05.000Z"),
      sizeBytes: ASSET_SIZE,
      available: false,
    });
  });

  it("omits current when no core is installed and still offers the download", async () => {
    const check = await run(
      Effect.gen(function* () {
        const installer = yield* CoreInstaller;
        return yield* installer.checkUpdate;
      }),
    );

    expect(check).toEqual({
      latest: RELEASE_VERSION,
      publishedAt: Date.parse("2024-01-02T03:04:05.000Z"),
      sizeBytes: ASSET_SIZE,
      available: true,
    });
    expect("current" in check).toBe(false);
  });

  it("reports an unreachable release server", async () => {
    response = { status: 500, body: {} };

    const error = await failure(
      Effect.gen(function* () {
        const installer = yield* CoreInstaller;
        return yield* installer.checkUpdate;
      }),
    );

    expect(error.message).toBe("无法获取 MaaCore 版本信息");
    expect(error.detail).toContain("HTTP 500");
  });

  it("reports malformed release metadata", async () => {
    response = { status: 200, body: { version: 7 } };

    const error = await failure(
      Effect.gen(function* () {
        const installer = yield* CoreInstaller;
        return yield* installer.checkUpdate;
      }),
    );

    expect(error.message).toBe("MaaCore 版本信息格式无效");
  });
});

describe.skipIf(SUFFIX === "")("core installer repair", () => {
  it("reinstalls a managed core in place and drops the replaced files", async () => {
    const root = await makeCore(join(directory, "cores", "MAA-v5.2.0"), "old-native");
    await writeFile(join(root, "old-file.txt"), "old");
    const core = await addCore(root, true);

    const { value: repaired, events } = await run(collect((installer) => installer.repair(core)));

    expect(repaired).toMatchObject({ id: core.id, root, status: "ready", managed: true });
    expect(await readFile(join(root, coreLibraryName()), "utf8")).toBe("native");
    expect(existsSync(join(root, "old-file.txt"))).toBe(false);
    expect(await workspaces(join(directory, "cores"), "MAA-v5.2.0.repair-")).toEqual([]);
    expect(await workspaces(join(directory, "cache"), "core-repair-")).toEqual([]);
    expect(phasesOf(events)).toEqual(["metadata", "downloading", "downloading", "extracting", "installing", "done"]);
    expect(await registryList()).toMatchObject([{ id: core.id, status: "ready" }]);
  });

  it("leaves the previous tree untouched when the archive cannot be extracted", async () => {
    const root = await makeCore(join(directory, "cores", "MAA-v5.2.0"), "old-native");
    const core = await addCore(root, true);
    download = async (url, destination, options) => {
      downloads.push({ url, destination, options });
      return await writeArchive(destination, Buffer.from("not an archive"));
    };

    const error = await failure(collect((installer) => installer.repair(core)));

    expect(error.message).toBe("解压 MaaCore 失败");
    expect(await readFile(join(root, coreLibraryName()), "utf8")).toBe("old-native");
    expect(existsSync(join(root, "resource", "config.json"))).toBe(true);
    expect(await workspaces(join(directory, "cores"), "MAA-v5.2.0.repair-")).toEqual([]);
    expect(await workspaces(join(directory, "cache"), "core-repair-")).toEqual([]);
  });

  it("leaves the previous tree untouched when the archive has no core", async () => {
    const root = await makeCore(join(directory, "cores", "MAA-v5.2.0"), "old-native");
    const core = await addCore(root, true);
    download = async (url, destination, options) => {
      downloads.push({ url, destination, options });
      return await writeArchive(destination, buildZip([{ name: "readme.txt", data: "nothing" }]));
    };

    const error = await failure(collect((installer) => installer.repair(core)));

    expect(error.message).toBe("找不到解压后的 MaaCore");
    expect(await readFile(join(root, coreLibraryName()), "utf8")).toBe("old-native");
  });

  it("refuses an imported core", async () => {
    const root = await makeCore(join(directory, "imported"));
    const core = await addCore(root, false);

    const error = await failure(collect((installer) => installer.repair(core)));

    expect(error.message).toBe("只能修复由 MaaX 下载安装的核心");
    expect(downloads).toEqual([]);
  });

  it("refuses a managed core outside the MaaX cores directory", async () => {
    const root = await makeCore(join(directory, "elsewhere"));
    const core = await addCore(root, true);

    const error = await failure(collect((installer) => installer.repair(core)));

    expect(error.message).toBe("核心目录不在 MaaX 的管理范围内");
    expect(error.detail).toBe(root);
  });

  it("refuses a core that is not the published version", async () => {
    const root = await makeCore(join(directory, "cores", "MAA-v5.1.0"), "old-native");
    const core = await addCore(root, true);

    const error = await failure(collect((installer) => installer.repair(core)));

    expect(error.message).toBe("这个核心版本不是当前稳定版，无法自动修复");
    expect(error.detail).toContain(RELEASE_VERSION);
    expect(downloads).toEqual([]);
  });
});
