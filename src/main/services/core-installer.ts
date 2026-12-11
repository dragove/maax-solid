import { spawn } from "node:child_process";
import { cp, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { CoreInfo, CoreReleaseCheck } from "../../shared/schemas";
import { maaxError } from "../errors";
import type { EventBus } from "../events";
import { coreArchiveKind, coreLibraryName, coreLibraryPath, coreResourceConfigPath } from "../platform";
import { extractZip } from "../zip";
import type { CoreRegistryApi } from "./core-registry";
import {
  CoreReleaseSchema,
  isNewerCoreVersion,
  pickCoreAsset,
  platformSuffixFor,
  publishedAtOf,
  type CoreRelease,
} from "./core-release";
import type { DownloaderApi } from "./download";
import type { AppPathInfo } from "./paths";
import type { SettingsApi } from "./settings";

const RELEASE_URL = "https://api.maa.plus/MaaAssistantArknights/api/version/stable.json";

const extractTarGz = (archive: string, destination: string): Promise<void> =>
  new Promise((resolve, reject) => {
    const child = spawn("tar", ["-xzf", archive, "-C", destination], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (data: Buffer) => {
      stderr += data.toString();
      if (stderr.length > 4000) stderr = stderr.slice(-4000);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`tar exited with ${code ?? "unknown"}: ${stderr.trim()}`));
    });
  });

/**
 * Extract a downloaded core archive. Windows releases are zip files and have
 * no `tar` dependency; Linux keeps the smaller `.tar.gz` path. `extractZip`
 * already removes the destination on failure, so the caller can still use the
 * staging directory contract of `findExtractedRoot`.
 */
const extractCoreArchive = async (archive: string, destination: string): Promise<void> => {
  const kind = coreArchiveKind(archive);
  if (kind === "zip") {
    await extractZip(archive, destination);
    return;
  }
  if (kind === "tar.gz") {
    await extractTarGz(archive, destination);
    return;
  }
  throw new Error(`不支持的 MaaCore 压缩包格式：${archive}`);
};

const hasCoreFiles = async (directory: string): Promise<boolean> => {
  try {
    await stat(coreLibraryPath(directory));
    await stat(coreResourceConfigPath(directory));
    return true;
  } catch {
    return false;
  }
};

const findExtractedRoot = async (directory: string): Promise<string> => {
  const entries = await readdir(directory);
  if (entries.length === 1) {
    const candidate = join(directory, entries[0]!);
    const info = await stat(candidate);
    if (info.isDirectory() && (await hasCoreFiles(candidate))) return candidate;
  }
  if (await hasCoreFiles(directory)) return directory;
  for (const entry of entries) {
    const candidate = join(directory, entry);
    const info = await stat(candidate).catch(() => undefined);
    if (info?.isDirectory() && (await hasCoreFiles(candidate))) return candidate;
  }
  throw new Error(`MaaCore archive did not contain ${coreLibraryName()} and resource/`);
};

/**
 * Remove staging directories left behind by a failed or interrupted install.
 * Windows keeps a downloaded archive open until its stream is disposed, so the
 * `finally` cleanup can legitimately fail with EBUSY; without this sweep the
 * next attempt would keep piling up multi-hundred-megabyte workspaces.
 */
const clearWorkspaces = async (parent: string, prefix: string): Promise<void> => {
  const entries = await readdir(parent, { withFileTypes: true }).catch(() => []);
  await Promise.all(
    entries
      .filter((entry) => entry.isDirectory() && entry.name.startsWith(prefix))
      .map((entry) => rm(join(parent, entry.name), { recursive: true, force: true }).catch(() => undefined)),
  );
};

/** The confirmation dialog's contents; `message` and `detail` carry the copy. */
export interface MessageBoxRequest {
  readonly type: "question";
  readonly buttons: string[];
  readonly defaultId: number;
  readonly cancelId: number;
  readonly title: string;
  readonly message: string;
  readonly detail: string;
}

/**
 * Electron capabilities the installer needs. `showMessageBox` is
 * `dialog.showMessageBox` with the focused window, implemented at the
 * application layer: services do not import `electron`.
 */
export interface CoreInstallerHost {
  /** `app.isPackaged`: only a development build honours the MAAX_* overrides. */
  readonly isPackaged: boolean;
  readonly showMessageBox: (options: MessageBoxRequest) => Promise<{ readonly response: number }>;
}

export interface CoreInstallerDeps {
  readonly paths: AppPathInfo;
  readonly registry: CoreRegistryApi;
  /** Only `get()` is read: the active core decides the update check. */
  readonly settings: SettingsApi;
  readonly bus: EventBus;
  readonly downloader: DownloaderApi;
  readonly host: CoreInstallerHost;
}

export interface CoreInstallerApi {
  readonly downloadStable: () => Promise<CoreInfo | null>;
  readonly checkUpdate: () => Promise<CoreReleaseCheck>;
  readonly repair: (core: CoreInfo) => Promise<CoreInfo>;
}

export const createCoreInstaller = async (deps: CoreInstallerDeps): Promise<CoreInstallerApi> => {
  const { paths, registry, settings, bus, downloader, host } = deps;

  const progress = (
    phase: "metadata" | "downloading" | "extracting" | "installing" | "done" | "failed",
    received: number,
    total: number,
    message?: string,
  ): void => {
    bus.emit({
      _tag: "download-progress",
      phase,
      received,
      total,
      source: "core",
      ...(message ? { message } : {}),
    });
  };

  const releaseUrl = (): string =>
    !host.isPackaged && process.env.MAAX_CORE_RELEASE_URL ? process.env.MAAX_CORE_RELEASE_URL : RELEASE_URL;

  const fetchRelease = async (): Promise<CoreRelease> => {
    let metadata: unknown;
    try {
      const response = await fetch(releaseUrl(), { signal: AbortSignal.timeout(30_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status} while reading release metadata`);
      metadata = await response.json();
    } catch (cause) {
      throw maaxError("无法获取 MaaCore 版本信息", cause);
    }
    try {
      return CoreReleaseSchema.assert(metadata);
    } catch (cause) {
      throw maaxError("MaaCore 版本信息格式无效", cause);
    }
  };

  const showConfirmation = async (options: MessageBoxRequest): Promise<{ readonly response: number }> => {
    try {
      return await host.showMessageBox(options);
    } catch (cause) {
      throw maaxError("确认对话框失败", cause);
    }
  };

  const activeCoreVersion = (): string | undefined => {
    const current = settings.get();
    const ready = registry.list().filter((core) => core.status === "ready");
    const active = current.activeCoreId ? ready.find((core) => core.id === current.activeCoreId) : ready[0];
    return active?.version;
  };

  const checkUpdate = async (): Promise<CoreReleaseCheck> => {
    const current = activeCoreVersion();
    const suffix = platformSuffixFor(process.platform, process.arch);
    if (!suffix) {
      return { ...(current === undefined ? {} : { current }), available: false };
    }
    const release = await fetchRelease();
    const asset = pickCoreAsset(release, suffix);
    const publishedAt = publishedAtOf(release);
    return {
      ...(current === undefined ? {} : { current }),
      latest: release.version,
      ...(publishedAt === undefined ? {} : { publishedAt }),
      ...(asset === undefined ? {} : { sizeBytes: asset.size }),
      available: asset !== undefined && isNewerCoreVersion(current, release.version),
    };
  };

  const downloadStable = async (): Promise<CoreInfo | null> => {
    const suffix = platformSuffixFor(process.platform, process.arch);
    if (!suffix) {
      throw maaxError("当前平台暂不支持一键下载 MaaCore", `${process.platform}/${process.arch}`);
    }

    progress("metadata", 0, 0);
    const release = await fetchRelease();
    const asset = pickCoreAsset(release, suffix);
    if (!asset) throw maaxError(`这个版本没有 ${suffix} 的压缩包`);

    const sizeMegabytes = Math.ceil(asset.size / 1024 / 1024);
    const autoConfirm = !host.isPackaged && process.env.MAAX_AUTO_CONFIRM_DOWNLOAD === "1";
    const confirmation = autoConfirm
      ? { response: 0 }
      : await showConfirmation({
          type: "question",
          buttons: ["下载并安装", "取消"],
          defaultId: 0,
          cancelId: 1,
          title: "下载 MaaCore",
          message: `下载 MaaCore ${release.version}？`,
          detail: `将下载 ${asset.name}（约 ${sizeMegabytes} MB）并解压到 MaaX 的用户数据目录。\n\n来源：${asset.url}`,
        });
    if (confirmation.response !== 0) return null;

    const safeVersion = release.version.replace(/[^a-zA-Z0-9._-]+/gu, "-");
    const target = join(paths.coresDir, safeVersion);
    if (await hasCoreFiles(target)) {
      progress("done", asset.size, asset.size);
      return await registry.addLocal(target, "download", true);
    }

    try {
      await mkdir(paths.coresDir, { recursive: true });
    } catch (cause) {
      throw maaxError("创建核心目录失败", cause);
    }
    await clearWorkspaces(paths.coresDir, ".install-");
    // A previous attempt may have left a partial directory at the target;
    // `cp`/`rename` refuse to land on it, so clear it before staging.
    await rm(target, { recursive: true, force: true }).catch(() => undefined);
    const workspace = join(paths.coresDir, `.install-${safeVersion}-${process.pid}`);
    const archive = join(workspace, asset.name);
    const extracted = join(workspace, "extracted");
    try {
      await mkdir(extracted, { recursive: true });
    } catch (cause) {
      throw maaxError("创建临时目录失败", cause);
    }

    try {
      progress("downloading", 0, asset.size);
      try {
        await downloader.download(asset.url, archive, {
          total: asset.size,
          label: "MaaCore",
          onProgress: (received, total) => progress("downloading", received, total),
        });
      } catch (cause) {
        throw maaxError("下载 MaaCore 失败", cause);
      }

      progress("extracting", asset.size, asset.size);
      try {
        await extractCoreArchive(archive, extracted);
      } catch (cause) {
        throw maaxError("解压 MaaCore 失败", cause);
      }

      let root: string;
      try {
        root = await findExtractedRoot(extracted);
      } catch (cause) {
        throw maaxError("找不到解压后的 MaaCore", cause);
      }

      progress("installing", asset.size, asset.size);
      try {
        if (root === extracted) {
          await cp(root, target, { recursive: true, force: false, errorOnExist: true });
        } else {
          await rename(root, target);
        }
      } catch (cause) {
        throw maaxError("安装 MaaCore 失败", cause);
      }

      // Activation is the application's decision: it is skipped while a device
      // still holds a session on the previous core.
      const core = await registry.addLocal(target, "download", true);
      progress("done", asset.size, asset.size);
      return core;
    } finally {
      await rm(workspace, { recursive: true, force: true }).catch(() => undefined);
    }
  };

  /**
   * Reinstall a managed core in place. The old directory is renamed aside first,
   * so a failed archive or extraction restores the exact previous tree instead
   * of leaving a half-written core the host cannot load.
   */
  const repair = async (core: CoreInfo): Promise<CoreInfo> => {
    if (!core.managed) {
      throw maaxError("只能修复由 MaaX 下载安装的核心", "导入的核心请重新选择目录");
    }
    if (!resolve(core.root).startsWith(resolve(paths.coresDir))) {
      throw maaxError("核心目录不在 MaaX 的管理范围内", core.root);
    }
    const suffix = platformSuffixFor(process.platform, process.arch);
    if (!suffix) throw maaxError("当前平台暂不支持自动修复 MaaCore");

    progress("metadata", 0, 0);
    const release = await fetchRelease();
    if (release.version !== core.version) {
      throw maaxError(
        "这个核心版本不是当前稳定版，无法自动修复",
        `当前稳定版为 ${release.version}，请使用「下载核心」更新`,
      );
    }
    const asset = pickCoreAsset(release, suffix);
    if (!asset) throw maaxError(`这个版本没有 ${suffix} 的压缩包`);

    await clearWorkspaces(paths.cacheDir, "core-repair-");
    const workspace = join(paths.cacheDir, `core-repair-${process.pid}-${Date.now()}`);
    const archive = join(workspace, asset.name);
    const extracted = join(workspace, "extracted");
    try {
      await mkdir(extracted, { recursive: true });
    } catch (cause) {
      throw maaxError("创建修复临时目录失败", cause);
    }

    try {
      progress("downloading", 0, asset.size);
      try {
        await downloader.download(asset.url, archive, {
          total: asset.size,
          label: "MaaCore",
          onProgress: (received, total) => progress("downloading", received, total),
        });
      } catch (cause) {
        throw maaxError("下载 MaaCore 失败", cause);
      }
      progress("extracting", asset.size, asset.size);
      try {
        await extractCoreArchive(archive, extracted);
      } catch (cause) {
        throw maaxError("解压 MaaCore 失败", cause);
      }
      let root: string;
      try {
        root = await findExtractedRoot(extracted);
      } catch (cause) {
        throw maaxError("找不到解压后的 MaaCore", cause);
      }

      progress("installing", asset.size, asset.size);
      const backup = `${core.root}.repair-${process.pid}`;
      try {
        await rename(core.root, backup);
        try {
          if (root === extracted) {
            await cp(root, core.root, { recursive: true, force: false, errorOnExist: true });
          } else {
            await rename(root, core.root);
          }
        } catch (error) {
          await rm(core.root, { recursive: true, force: true }).catch(() => undefined);
          await rename(backup, core.root).catch(() => undefined);
          throw error;
        }
        await rm(backup, { recursive: true, force: true }).catch(() => undefined);
      } catch (cause) {
        throw maaxError("修复 MaaCore 失败", cause);
      }

      const cores = await registry.refresh();
      const refreshed = cores.find((item) => item.root === core.root);
      if (!refreshed) throw maaxError("修复后找不到核心登记");
      progress("done", asset.size, asset.size);
      return refreshed;
    } finally {
      await rm(workspace, { recursive: true, force: true }).catch(() => undefined);
    }
  };

  return { downloadStable, checkUpdate, repair };
};
