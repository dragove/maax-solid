import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CoreInfo, MaaxEvent } from "../../shared/schemas";
import { MaaxError } from "../errors";
import { createEventBus } from "../events";
import { coreLibraryName } from "../platform";
import { createCoreInstaller, type CoreInstallerApi, type MessageBoxRequest } from "./core-installer";
import { createCoreRegistry, type CoreRegistryApi } from "./core-registry";
import { platformSuffixFor } from "./core-release";
import type { DownloadOptions, DownloadResult } from "./download";
import type { AppPathInfo } from "./paths";
import { createSettings, type SettingsApi } from "./settings";

/** The confirmation dialog, as the application layer supplies it. */
const electron = {
  dialogs: [] as MessageBoxRequest[],
  response: 0,
};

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
let release: { status: number; body: unknown } = { status: 200, body: undefined };
let fetchCalls: string[] = [];
let settings: SettingsApi;
let bus: ReturnType<typeof createEventBus>;
let registry: CoreRegistryApi;
let installer: CoreInstallerApi;

const failure = async (call: Promise<unknown>): Promise<MaaxError> => {
  const error = await call.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  if (!(error instanceof MaaxError)) throw new Error(`expected a MaaxError, got ${String(error)}`);
  return error;
};

interface Collected<A> {
  readonly value: A;
  readonly events: ReadonlyArray<MaaxEvent>;
}

/** Run one installer call while recording every event it publishes. */
const collect = async <A>(use: (api: CoreInstallerApi) => Promise<A>): Promise<Collected<A>> => {
  const recorded: MaaxEvent[] = [];
  const off = bus.on((event) => recorded.push(event));
  try {
    return { value: await use(installer), events: recorded };
  } finally {
    off();
  }
};

const progressOf = (events: ReadonlyArray<MaaxEvent>) =>
  events.flatMap((event) => (event._tag === "download-progress" ? [event] : []));

const phasesOf = (events: ReadonlyArray<MaaxEvent>): ReadonlyArray<string> =>
  progressOf(events).map((event) => event.phase);

const addCore = (root: string, managed = false): Promise<CoreInfo> => registry.addLocal(root, "download", managed);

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
  release = { status: 200, body: releaseBody() };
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
      ok: release.status >= 200 && release.status < 300,
      status: release.status,
      json: async () => release.body,
    };
  });

  const paths = pathsFor(directory);
  bus = createEventBus();
  settings = await createSettings({ paths, bus });
  registry = await createCoreRegistry({ paths });
  installer = await createCoreInstaller({
    paths,
    registry,
    settings,
    bus,
    downloader: { download: (url, destination, options = {}) => download(url, destination, options) },
    host: {
      isPackaged: false,
      showMessageBox: async (options) => {
        electron.dialogs.push(options);
        return { response: electron.response };
      },
    },
  });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(directory, { recursive: true, force: true });
});

describe.skipIf(SUFFIX === "")("core installer download", () => {
  it("downloads, extracts and registers a core", async () => {
    const { value: core, events } = await collect((api) => api.downloadStable());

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
    expect(registry.list()).toEqual([core]);
    expect(JSON.parse(await readFile(join(directory, "config", "cores.json"), "utf8"))).toEqual([core]);
  });

  it("fetches the release metadata once and downloads the platform asset it names", async () => {
    await collect((api) => api.downloadStable());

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
    const { events } = await collect((api) => api.downloadStable());

    expect(phasesOf(events)).toEqual(["metadata", "downloading", "downloading", "extracting", "installing", "done"]);
    const progress = progressOf(events);
    expect(progress[0]).toMatchObject({ phase: "metadata", received: 0, total: 0, source: "core" });
    expect(progress.at(-1)).toMatchObject({ phase: "done", received: ASSET_SIZE, total: ASSET_SIZE });
  });

  it("removes the staging workspace after a successful install", async () => {
    await collect((api) => api.downloadStable());

    expect(await workspaces(join(directory, "cores"), ".install-")).toEqual([]);
    expect(existsSync(downloads[0]?.destination ?? "")).toBe(false);
  });

  it("returns null and downloads nothing when the confirmation dialog is cancelled", async () => {
    electron.response = 1;

    const { value: core, events } = await collect((api) => api.downloadStable());

    expect(electron.dialogs).toHaveLength(1);
    expect(core).toBeNull();
    expect(downloads).toEqual([]);
    expect(phasesOf(events)).toEqual(["metadata"]);
    expect(registry.list()).toEqual([]);
    expect(existsSync(join(directory, "cores"))).toBe(false);
  });

  it("asks for confirmation with the version, size and source", async () => {
    electron.response = 1;

    await collect((api) => api.downloadStable());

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

    const { value: core, events } = await collect((api) => api.downloadStable());

    expect(downloads).toEqual([]);
    expect(core).toMatchObject({ root: target, status: "ready", managed: true });
    expect(phasesOf(events)).toEqual(["metadata", "done"]);
  });

  it("clears stale staging directories and a partial target before installing", async () => {
    await mkdir(join(directory, "cores", ".install-old-1"), { recursive: true });
    await writeFile(join(directory, "cores", ".install-old-1", "junk"), "junk");
    await mkdir(join(directory, "cores", RELEASE_VERSION), { recursive: true });
    await writeFile(join(directory, "cores", RELEASE_VERSION, "stale.txt"), "stale");

    const { value: core } = await collect((api) => api.downloadStable());

    expect(core?.status).toBe("ready");
    expect(existsSync(join(directory, "cores", RELEASE_VERSION, "stale.txt"))).toBe(false);
    expect(await workspaces(join(directory, "cores"), ".install-")).toEqual([]);
  });

  it("reports a failed download and leaves no half-installed core", async () => {
    download = async (url, destination, options) => {
      downloads.push({ url, destination, options });
      throw new Error("网络中断");
    };

    const error = await failure(collect((api) => api.downloadStable()));

    expect(error.message).toBe("下载 MaaCore 失败");
    expect(error.detail).toBe("网络中断");
    expect(existsSync(join(directory, "cores", RELEASE_VERSION))).toBe(false);
    expect(await workspaces(join(directory, "cores"), ".install-")).toEqual([]);
    expect(registry.list()).toEqual([]);
  });

  it("reports a corrupt archive and leaves no half-installed core", async () => {
    download = async (url, destination, options) => {
      downloads.push({ url, destination, options });
      return await writeArchive(destination, Buffer.from("this is not a zip archive"));
    };

    const error = await failure(collect((api) => api.downloadStable()));

    expect(error.message).toBe("解压 MaaCore 失败");
    expect(existsSync(join(directory, "cores", RELEASE_VERSION))).toBe(false);
    expect(await workspaces(join(directory, "cores"), ".install-")).toEqual([]);
    expect(registry.list()).toEqual([]);
  });

  it("reports an archive that does not contain a core", async () => {
    download = async (url, destination, options) => {
      downloads.push({ url, destination, options });
      return await writeArchive(destination, buildZip([{ name: "readme.txt", data: "nothing here" }]));
    };

    const error = await failure(collect((api) => api.downloadStable()));

    expect(error.message).toBe("找不到解压后的 MaaCore");
    expect(error.detail).toContain(coreLibraryName());
    expect(existsSync(join(directory, "cores", RELEASE_VERSION))).toBe(false);
    expect(registry.list()).toEqual([]);
  });

  it("reports a release without an archive for this platform", async () => {
    release = {
      status: 200,
      body: {
        version: RELEASE_VERSION,
        details: { assets: [{ name: "MaaCore-other.zip", size: 1, browser_download_url: "x" }] },
      },
    };

    const error = await failure(collect((api) => api.downloadStable()));

    expect(error.message).toBe(`这个版本没有 ${SUFFIX} 的压缩包`);
    expect(downloads).toEqual([]);
  });
});

describe.skipIf(SUFFIX === "")("core installer update check", () => {
  it("reports an available update with size and publication date", async () => {
    await addCore(await makeCore(join(directory, "cores", "MAA-v5.1.0")));

    const check = await installer.checkUpdate();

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

    const check = await installer.checkUpdate();

    expect(check).toEqual({
      current: RELEASE_VERSION,
      latest: RELEASE_VERSION,
      publishedAt: Date.parse("2024-01-02T03:04:05.000Z"),
      sizeBytes: ASSET_SIZE,
      available: false,
    });
  });

  it("omits current when no core is installed and still offers the download", async () => {
    const check = await installer.checkUpdate();

    expect(check).toEqual({
      latest: RELEASE_VERSION,
      publishedAt: Date.parse("2024-01-02T03:04:05.000Z"),
      sizeBytes: ASSET_SIZE,
      available: true,
    });
    expect("current" in check).toBe(false);
  });

  it("reports an unreachable release server", async () => {
    release = { status: 500, body: {} };

    const error = await failure(installer.checkUpdate());

    expect(error.message).toBe("无法获取 MaaCore 版本信息");
    expect(error.detail).toContain("HTTP 500");
  });

  it("reports malformed release metadata", async () => {
    release = { status: 200, body: { version: 7 } };

    const error = await failure(installer.checkUpdate());

    expect(error.message).toBe("MaaCore 版本信息格式无效");
  });
});

describe.skipIf(SUFFIX === "")("core installer repair", () => {
  it("reinstalls a managed core in place and drops the replaced files", async () => {
    const root = await makeCore(join(directory, "cores", "MAA-v5.2.0"), "old-native");
    await writeFile(join(root, "old-file.txt"), "old");
    const core = await addCore(root, true);

    const { value: repaired, events } = await collect((api) => api.repair(core));

    expect(repaired).toMatchObject({ id: core.id, root, status: "ready", managed: true });
    expect(await readFile(join(root, coreLibraryName()), "utf8")).toBe("native");
    expect(existsSync(join(root, "old-file.txt"))).toBe(false);
    expect(await workspaces(join(directory, "cores"), "MAA-v5.2.0.repair-")).toEqual([]);
    expect(await workspaces(join(directory, "cache"), "core-repair-")).toEqual([]);
    expect(phasesOf(events)).toEqual(["metadata", "downloading", "downloading", "extracting", "installing", "done"]);
    expect(registry.list()).toMatchObject([{ id: core.id, status: "ready" }]);
  });

  it("leaves the previous tree untouched when the archive cannot be extracted", async () => {
    const root = await makeCore(join(directory, "cores", "MAA-v5.2.0"), "old-native");
    const core = await addCore(root, true);
    download = async (url, destination, options) => {
      downloads.push({ url, destination, options });
      return await writeArchive(destination, Buffer.from("not an archive"));
    };

    const error = await failure(collect((api) => api.repair(core)));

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

    const error = await failure(collect((api) => api.repair(core)));

    expect(error.message).toBe("找不到解压后的 MaaCore");
    expect(await readFile(join(root, coreLibraryName()), "utf8")).toBe("old-native");
  });

  it("refuses an imported core", async () => {
    const root = await makeCore(join(directory, "imported"));
    const core = await addCore(root, false);

    const error = await failure(collect((api) => api.repair(core)));

    expect(error.message).toBe("只能修复由 MaaX 下载安装的核心");
    expect(downloads).toEqual([]);
  });

  it("refuses a managed core outside the MaaX cores directory", async () => {
    const root = await makeCore(join(directory, "elsewhere"));
    const core = await addCore(root, true);

    const error = await failure(collect((api) => api.repair(core)));

    expect(error.message).toBe("核心目录不在 MaaX 的管理范围内");
    expect(error.detail).toBe(root);
  });

  it("refuses a core that is not the published version", async () => {
    const root = await makeCore(join(directory, "cores", "MAA-v5.1.0"), "old-native");
    const core = await addCore(root, true);

    const error = await failure(collect((api) => api.repair(core)));

    expect(error.message).toBe("这个核心版本不是当前稳定版，无法自动修复");
    expect(error.detail).toContain(RELEASE_VERSION);
    expect(downloads).toEqual([]);
  });
});
