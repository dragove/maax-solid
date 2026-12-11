// The real Node FileSystem layer over a temp directory is the test boundary; the
// platform package annotates it unstable upstream.
/* oxlint-disable effecttsgo/unstable-api-usage */
import { layer as NodeFileSystemLayer } from "@effect/platform-node/NodeFileSystem";
import { Effect, Layer } from "effect";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CoreInfo } from "../../shared/schemas";
import { maaxError, type MaaxError } from "../errors";
import { coreLibraryName } from "../platform";
import { extractZip } from "../zip";
import { Downloader, type DownloadOptions, type DownloadResult } from "./download";
import { AppPaths, type AppPathInfo } from "./paths";
import { ResourceUpdater, ResourceUpdaterLive, type ResourceUpdaterApi } from "./resource-updater";

vi.mock("electron", async () => {
  const { tmpdir: systemTemp } = await import("node:os");
  return { app: { getPath: () => systemTemp(), isPackaged: false } };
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

const LOCAL_STAMP = "2024-01-01 00:00:00.000";
const REMOTE_STAMP = "2024-01-02 00:00:00.000";
const BACKUP_ID = "2024-01-02-00-00-00-000";
const TASKS_OLD = '{"tasks":["old"]}';
const TASKS_NEW = '{"tasks":["updated"]}';
const STAGES = '{"stages":1}';
const ARCHIVE_ROOT = "MaaResource-main";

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

const versionText = (stamp: string): string => JSON.stringify({ last_updated: stamp });

const resourceArchive = (stamp: string, files: Record<string, string> = {}): Buffer =>
  buildZip([
    { name: `${ARCHIVE_ROOT}/resource/version.json`, data: versionText(stamp) },
    { name: `${ARCHIVE_ROOT}/resource/tasks.json`, data: TASKS_NEW },
    { name: `${ARCHIVE_ROOT}/resource/stages.json`, data: STAGES },
    ...Object.entries(files).map(([path, data]) => ({ name: `${ARCHIVE_ROOT}/resource/${path}`, data })),
  ]);

const coreFor = (root: string, id = "local:core1"): CoreInfo => ({
  id,
  label: "core",
  version: "v5.2.0",
  channel: "local",
  source: "import",
  root,
  libPath: join(root, coreLibraryName()),
  resourcePath: join(root, "resource"),
  managed: false,
  status: "ready",
});

interface DownloadRequest {
  readonly url: string;
  readonly destination: string;
  readonly options: DownloadOptions;
}

type FakeDownload = (url: string, destination: string, options: DownloadOptions) => Promise<DownloadResult>;

let directory = "";
let downloads: DownloadRequest[] = [];
let download: FakeDownload;
let served: string[] = [];
let fetchCalls: string[] = [];
let remote: { status: number; body: unknown } = { status: 200, body: undefined };
let testLayer: Layer.Layer<ResourceUpdater>;

const run = <A, E>(effect: Effect.Effect<A, E, ResourceUpdater>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(testLayer)));

const failure = <A>(effect: Effect.Effect<A, MaaxError, ResourceUpdater>): Promise<MaaxError> =>
  run(Effect.flip(effect));

const updater = <A, E>(use: (api: ResourceUpdaterApi) => Effect.Effect<A, E>): Effect.Effect<A, E, ResourceUpdater> =>
  Effect.gen(function* () {
    const api = yield* ResourceUpdater;
    return yield* use(api);
  });

const makeResourceTree = async (root: string, files: Record<string, string>): Promise<string> => {
  for (const [path, data] of Object.entries(files)) {
    const target = join(root, "resource", path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, data);
  }
  return root;
};

const writeManifest = async (
  backupId: string,
  coreId: string,
  manifest: {
    stamp: string;
    createdAt: number;
    entries: ReadonlyArray<{ path: string; action: string; bytes: number }>;
    bytes: number;
  },
): Promise<string> => {
  const backup = join(directory, "resource-backups", coreId, backupId);
  await mkdir(join(backup, "files"), { recursive: true });
  await writeFile(join(backup, "manifest.json"), JSON.stringify({ appliedStamp: manifest.stamp, ...manifest }));
  return backup;
};

const backupRoot = (core: CoreInfo): string => join(directory, "resource-backups", core.id);
const workspaceRoot = (backupId: string): string => join(directory, "cache", "resource-update", backupId);

const stagedBytes = (): number =>
  Buffer.byteLength(TASKS_NEW) + Buffer.byteLength(STAGES) + Buffer.byteLength(versionText(REMOTE_STAMP));

beforeEach(async () => {
  for (const name of ["MAAX_RESOURCE_VERSION_URL", "MAAX_RESOURCE_ARCHIVE_URL"]) vi.stubEnv(name, "");
  directory = await mkdtemp(join(tmpdir(), "maax-"));
  downloads = [];
  served = [];
  fetchCalls = [];
  remote = { status: 200, body: { last_updated: REMOTE_STAMP } };
  download = async (url, destination, options) => {
    downloads.push({ url, destination, options });
    const stamp = served.at(-1) ?? REMOTE_STAMP;
    const bytes = resourceArchive(stamp);
    await writeFile(destination, bytes);
    options.onProgress?.(bytes.length, bytes.length);
    return { bytes: bytes.length, total: bytes.length };
  };
  vi.stubGlobal("fetch", async (url: string | URL) => {
    fetchCalls.push(String(url));
    const stamp = (remote.body as { last_updated?: string } | undefined)?.last_updated;
    if (typeof stamp === "string") served.push(stamp);
    return {
      ok: remote.status >= 200 && remote.status < 300,
      status: remote.status,
      json: async () => remote.body,
    };
  });
  testLayer = ResourceUpdaterLive.pipe(
    Layer.provide(
      Layer.succeed(Downloader, {
        download: (url, destination, options = {}) =>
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

describe("resource status", () => {
  it("reads the stamp from the resource tree instead of the registry", async () => {
    const root = await makeResourceTree(join(directory, "core"), { "version.json": versionText(LOCAL_STAMP) });
    const core = { ...coreFor(root), resourceStamp: "2020-01-01 00:00:00.000" };

    const status = await run(updater((api) => api.status(core)));

    expect(status).toEqual({ coreId: core.id, stamp: LOCAL_STAMP, backups: [] });
  });

  it("omits the stamp when version.json is missing or unreadable", async () => {
    const missing = await makeResourceTree(join(directory, "missing"), { "config.json": "{}" });
    const corrupt = await makeResourceTree(join(directory, "corrupt"), { "version.json": "{not json" });

    const [missingStatus, corruptStatus] = await run(
      Effect.gen(function* () {
        const api = yield* ResourceUpdater;
        return [yield* api.status(coreFor(missing)), yield* api.status(coreFor(corrupt))];
      }),
    );

    expect(missingStatus).toEqual({ coreId: "local:core1", backups: [] });
    expect("stamp" in missingStatus).toBe(false);
    expect(corruptStatus).toEqual({ coreId: "local:core1", backups: [] });
  });

  it("lists backups newest first and skips directories without a manifest", async () => {
    const root = await makeResourceTree(join(directory, "core"), { "version.json": versionText(LOCAL_STAMP) });
    const core = coreFor(root);
    await writeManifest("older", core.id, {
      stamp: LOCAL_STAMP,
      createdAt: 1000,
      entries: [{ path: "tasks.json", action: "replaced", bytes: 3 }],
      bytes: 3,
    });
    await writeManifest("newer", core.id, {
      stamp: LOCAL_STAMP,
      createdAt: 2000,
      entries: [
        { path: "tasks.json", action: "replaced", bytes: 3 },
        { path: "stages.json", action: "added", bytes: 4 },
      ],
      bytes: 7,
    });
    await mkdir(join(backupRoot(core), "broken"), { recursive: true });
    await writeFile(join(backupRoot(core), "broken", "manifest.json"), "{not json");

    const status = await run(updater((api) => api.status(core)));

    expect(status.backups).toEqual([
      { id: "newer", stamp: LOCAL_STAMP, createdAt: 2000, files: 2, bytes: 7 },
      { id: "older", stamp: LOCAL_STAMP, createdAt: 1000, files: 1, bytes: 3 },
    ]);
  });
});

describe("resource update check", () => {
  it("reports an update when the remote stamp is newer", async () => {
    const root = await makeResourceTree(join(directory, "core"), { "version.json": versionText(LOCAL_STAMP) });

    const check = await run(updater((api) => api.check(coreFor(root))));

    expect(check).toEqual({ coreId: "local:core1", local: LOCAL_STAMP, remote: REMOTE_STAMP, available: true });
    expect(fetchCalls[0]).toContain("MaaResource/main/resource/version.json");
  });

  it("reports no update when the local tree already has the remote stamp", async () => {
    const root = await makeResourceTree(join(directory, "core"), { "version.json": versionText(REMOTE_STAMP) });

    const check = await run(updater((api) => api.check(coreFor(root))));

    expect(check).toEqual({ coreId: "local:core1", local: REMOTE_STAMP, remote: REMOTE_STAMP, available: false });
  });

  it("treats a tree without a stamp as needing the update", async () => {
    const root = await makeResourceTree(join(directory, "core"), { "config.json": "{}" });

    const check = await run(updater((api) => api.check(coreFor(root))));

    expect(check).toEqual({ coreId: "local:core1", remote: REMOTE_STAMP, available: true });
    expect("local" in check).toBe(false);
  });

  it("reports an unreachable version server", async () => {
    const root = await makeResourceTree(join(directory, "core"), { "version.json": versionText(LOCAL_STAMP) });
    remote = { status: 500, body: {} };

    const error = await failure(updater((api) => api.check(coreFor(root))));

    expect(error.message).toBe("无法获取远程资源版本");
    expect(error.detail).toContain("HTTP 500");
  });

  it("reports a version file without a stamp", async () => {
    const root = await makeResourceTree(join(directory, "core"), { "version.json": versionText(LOCAL_STAMP) });
    remote = { status: 200, body: {} };

    const error = await failure(updater((api) => api.check(coreFor(root))));

    expect(error.message).toBe("无法获取远程资源版本");
    expect(error.detail).toBe("资源版本文件格式无效");
  });
});

describe("resource update apply", () => {
  it("downloads the archive, overlays it and keeps the replaced files", async () => {
    const root = await makeResourceTree(join(directory, "core"), {
      "config.json": '{"models":true}',
      "tasks.json": TASKS_OLD,
      "version.json": versionText(LOCAL_STAMP),
    });
    const core = coreFor(root);
    const progress: Array<[string, number, number]> = [];

    const result = await run(
      updater((api) => api.apply(core, (phase, received, total) => progress.push([phase, received, total]))),
    );

    expect(result).toEqual({
      coreId: core.id,
      stamp: REMOTE_STAMP,
      files: 3,
      bytes: stagedBytes(),
      backupId: BACKUP_ID,
    });
    expect(await readFile(join(root, "resource", "tasks.json"), "utf8")).toBe(TASKS_NEW);
    expect(await readFile(join(root, "resource", "stages.json"), "utf8")).toBe(STAGES);
    expect(await readFile(join(root, "resource", "config.json"), "utf8")).toBe('{"models":true}');
    expect(await readFile(join(root, "resource", "version.json"), "utf8")).toBe(versionText(REMOTE_STAMP));

    // The previous state is recoverable byte for byte.
    const backup = join(backupRoot(core), BACKUP_ID);
    expect(await readFile(join(backup, "files", "tasks.json"), "utf8")).toBe(TASKS_OLD);
    expect(existsSync(join(backup, "files", "stages.json"))).toBe(false);
    const manifest = JSON.parse(await readFile(join(backup, "manifest.json"), "utf8")) as {
      stamp: string;
      appliedStamp: string;
      entries: ReadonlyArray<{ path: string; action: string }>;
      bytes: number;
    };
    expect(manifest.stamp).toBe(LOCAL_STAMP);
    expect(manifest.appliedStamp).toBe(REMOTE_STAMP);
    expect(manifest.bytes).toBe(stagedBytes());
    expect([...manifest.entries].sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: "stages.json", action: "added", bytes: Buffer.byteLength(STAGES) },
      { path: "tasks.json", action: "replaced", bytes: Buffer.byteLength(TASKS_NEW) },
      { path: "version.json", action: "replaced", bytes: Buffer.byteLength(versionText(REMOTE_STAMP)) },
    ]);
    expect(existsSync(workspaceRoot(BACKUP_ID))).toBe(false);
  });

  it("reports the download, extraction and install phases without a done phase", async () => {
    const root = await makeResourceTree(join(directory, "core"), { "version.json": versionText(LOCAL_STAMP) });
    const progress: string[] = [];

    await run(updater((api) => api.apply(coreFor(root), (phase) => progress.push(phase))));

    // Consecutive repeats are progress ticks inside one phase.
    expect(progress.filter((phase, index) => phase !== progress[index - 1])).toEqual([
      "metadata",
      "downloading",
      "extracting",
      "installing",
    ]);
    expect(progress).not.toContain("done");
    expect(progress.at(-1)).toBe("installing");
    expect(downloads[0]).toMatchObject({
      url: "https://codeload.github.com/MaaAssistantArknights/MaaResource/zip/refs/heads/main",
      options: { label: "MaaResource", timeoutMs: 600_000 },
    });
  });

  it("does nothing when the local tree already carries the remote stamp", async () => {
    const root = await makeResourceTree(join(directory, "core"), {
      "tasks.json": TASKS_OLD,
      "version.json": versionText(REMOTE_STAMP),
    });
    const core = coreFor(root);

    const result = await run(updater((api) => api.apply(core, () => undefined)));

    expect(result).toEqual({ coreId: core.id, stamp: REMOTE_STAMP, files: 0, bytes: 0 });
    expect(downloads).toEqual([]);
    expect(fetchCalls).toHaveLength(1);
    expect(existsSync(backupRoot(core))).toBe(false);
    expect(await readFile(join(root, "resource", "tasks.json"), "utf8")).toBe(TASKS_OLD);
  });

  it("reports an archive that is not a zip and removes the workspace", async () => {
    const root = await makeResourceTree(join(directory, "core"), {
      "tasks.json": TASKS_OLD,
      "version.json": versionText(LOCAL_STAMP),
    });
    const core = coreFor(root);
    download = async (url, destination, options) => {
      downloads.push({ url, destination, options });
      await writeFile(destination, Buffer.from("not a zip"));
      return { bytes: 9, total: 9 };
    };

    const error = await failure(updater((api) => api.apply(core, () => undefined)));

    expect(error.message).toBe("解压资源归档失败");
    expect(existsSync(workspaceRoot(BACKUP_ID))).toBe(false);
    expect(existsSync(backupRoot(core))).toBe(false);
    expect(await readFile(join(root, "resource", "tasks.json"), "utf8")).toBe(TASKS_OLD);
  });

  it("refuses an archive without resource/version.json", async () => {
    const root = await makeResourceTree(join(directory, "core"), { "version.json": versionText(LOCAL_STAMP) });
    const core = coreFor(root);
    download = async (url, destination, options) => {
      downloads.push({ url, destination, options });
      const bytes = buildZip([{ name: `${ARCHIVE_ROOT}/resource/tasks.json`, data: TASKS_NEW }]);
      await writeFile(destination, bytes);
      return { bytes: bytes.length, total: bytes.length };
    };

    const error = await failure(updater((api) => api.apply(core, () => undefined)));

    expect(error.message).toBe("资源归档缺少 resource/version.json，可能不是有效的资源包");
    expect(existsSync(workspaceRoot(BACKUP_ID))).toBe(false);
    expect(existsSync(backupRoot(core))).toBe(false);
  });

  it("refuses an archive older than the checked version", async () => {
    const root = await makeResourceTree(join(directory, "core"), { "version.json": versionText(LOCAL_STAMP) });
    const core = coreFor(root);
    download = async (url, destination, options) => {
      downloads.push({ url, destination, options });
      const bytes = resourceArchive("2023-12-31 00:00:00.000");
      await writeFile(destination, bytes);
      return { bytes: bytes.length, total: bytes.length };
    };

    const error = await failure(updater((api) => api.apply(core, () => undefined)));

    expect(error.message).toBe("归档内的资源版本比检查结果旧，请稍后重试");
    expect(error.detail).toBe("2023-12-31 00:00:00.000 < 2024-01-02 00:00:00.000");
    expect(existsSync(backupRoot(core))).toBe(false);
  });

  it("reports a failed download and removes the workspace", async () => {
    const root = await makeResourceTree(join(directory, "core"), { "version.json": versionText(LOCAL_STAMP) });
    const core = coreFor(root);
    download = async (url, destination, options) => {
      downloads.push({ url, destination, options });
      throw new Error("连接被重置");
    };

    const error = await failure(updater((api) => api.apply(core, () => undefined)));

    expect(error.message).toBe("下载资源归档失败");
    expect(error.detail).toBe("连接被重置");
    expect(existsSync(workspaceRoot(BACKUP_ID))).toBe(false);
    expect(existsSync(backupRoot(core))).toBe(false);
  });

  it("keeps only the three newest backups", async () => {
    const root = await makeResourceTree(join(directory, "core"), { "version.json": versionText(LOCAL_STAMP) });
    const core = coreFor(root);
    const stamps = [
      "2024-01-02 00:00:00.000",
      "2024-01-03 00:00:00.000",
      "2024-01-04 00:00:00.000",
      "2024-01-05 00:00:00.000",
    ];

    const status = await run(
      Effect.gen(function* () {
        const api = yield* ResourceUpdater;
        for (const stamp of stamps) {
          remote = { status: 200, body: { last_updated: stamp } };
          yield* api.apply(core, () => undefined);
        }
        return yield* api.status(core);
      }),
    );

    expect(status.stamp).toBe("2024-01-05 00:00:00.000");
    // Manifests created inside the same millisecond tie on createdAt, so only
    // the count and the newest entry are stable assertions.
    expect(status.backups).toHaveLength(3);
    expect(status.backups.map((backup) => backup.id)).toContain("2024-01-05-00-00-00-000");
    expect(await readdir(backupRoot(core))).toHaveLength(3);
  });

  it("leaves the extracted archive out of the app data directory", async () => {
    const root = await makeResourceTree(join(directory, "core"), { "version.json": versionText(LOCAL_STAMP) });
    const core = coreFor(root);

    await run(updater((api) => api.apply(core, () => undefined)));

    expect(await readdir(join(directory, "cache", "resource-update"))).toEqual([]);
    // Nothing else leaks into the app cache: the workspace is the only child.
    expect(existsSync(join(directory, "cache", "resource-update", BACKUP_ID, "extracted"))).toBe(false);
  });
});

describe("resource rollback", () => {
  it("restores the previous files and removes the backup", async () => {
    const root = await makeResourceTree(join(directory, "core"), {
      "config.json": '{"models":true}',
      "tasks.json": TASKS_OLD,
      "version.json": versionText(LOCAL_STAMP),
    });
    const core = coreFor(root);
    await run(updater((api) => api.apply(core, () => undefined)));
    const progress: Array<[string, number, number]> = [];

    const result = await run(
      updater((api) =>
        api.rollback(core, BACKUP_ID, (phase, received, total) => progress.push([phase, received, total])),
      ),
    );

    expect(result).toEqual({ coreId: core.id, stamp: LOCAL_STAMP, files: 3, bytes: 0, backupId: BACKUP_ID });
    expect(await readFile(join(root, "resource", "tasks.json"), "utf8")).toBe(TASKS_OLD);
    expect(await readFile(join(root, "resource", "version.json"), "utf8")).toBe(versionText(LOCAL_STAMP));
    expect(existsSync(join(root, "resource", "stages.json"))).toBe(false);
    expect(await readFile(join(root, "resource", "config.json"), "utf8")).toBe('{"models":true}');
    expect(existsSync(join(backupRoot(core), BACKUP_ID))).toBe(false);
    expect(progress).toEqual([
      ["installing", 0, 0],
      ["done", 3, 3],
    ]);
  });

  it("refuses a backup id with path separators", async () => {
    const root = await makeResourceTree(join(directory, "core"), { "version.json": versionText(LOCAL_STAMP) });

    const error = await failure(updater((api) => api.rollback(coreFor(root), "../other", () => undefined)));

    expect(error.message).toBe("资源备份标识无效");
  });

  it("refuses a backup id that escapes the backup directory", async () => {
    const root = await makeResourceTree(join(directory, "core"), { "version.json": versionText(LOCAL_STAMP) });

    const error = await failure(updater((api) => api.rollback(coreFor(root), "..", () => undefined)));

    expect(error.message).toBe("资源备份路径无效");
  });

  it("reports a missing or corrupt backup", async () => {
    const root = await makeResourceTree(join(directory, "core"), { "version.json": versionText(LOCAL_STAMP) });
    const core = coreFor(root);
    await mkdir(join(backupRoot(core), "missing"), { recursive: true });

    const error = await failure(updater((api) => api.rollback(core, "missing", () => undefined)));

    expect(error.message).toBe("回滚资源失败");
    expect(error.detail).toBe("资源备份清单缺失或已损坏");
  });
});

// The archive is read back through the same extractor the updater uses; this
// keeps the fixture honest if the reader ever changes.
describe("resource archive fixture", () => {
  it("is a valid zip archive", async () => {
    const archive = join(directory, "fixture.zip");
    await writeFile(archive, resourceArchive(REMOTE_STAMP));

    const result = await extractZip(archive, join(directory, "fixture"));

    expect(result.entries).toBe(3);
    expect(await readFile(join(directory, "fixture", ARCHIVE_ROOT, "resource", "stages.json"), "utf8")).toBe(STAGES);
  });
});
