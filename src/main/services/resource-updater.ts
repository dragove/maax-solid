import { mkdir, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import type {
  CoreInfo,
  DownloadProgress,
  ResourceApplyResult,
  ResourceBackup,
  ResourceCheck,
  ResourceStatus,
} from "../../shared/schemas";
import { RESOURCE_VERSION_FILE, isNewerResourceStamp } from "../../shared/resource-version";
import { maaxError } from "../errors";
import { extractZip } from "../zip";
import type { DownloaderApi } from "./download";
import type { AppPathInfo } from "./paths";
import { applyOverlay, listOverlayBackups, pruneOverlayBackups, restoreOverlay } from "./resource-overlay";

/**
 * Resource updates come from the MaaResource repository on GitHub.
 *
 * The branch archive only carries the JSON part of a resource tree (task,
 * stage and pipeline data); templates, OCR models and `config.json` stay in the
 * complete tree that ships with the installed MaaCore release. The update is
 * therefore an overlay applied on top of that tree, and the previous files are
 * kept so a bad update can be rolled back.
 */
const RESOURCE_VERSION_URL =
  "https://raw.githubusercontent.com/MaaAssistantArknights/MaaResource/main/resource/version.json";
const RESOURCE_ARCHIVE_URL = "https://codeload.github.com/MaaAssistantArknights/MaaResource/zip/refs/heads/main";
const ARCHIVE_ROOT = "MaaResource-main";
const KEEP_BACKUPS = 3;
const BACKUP_ID_PATTERN = /^[0-9A-Za-z._-]+$/u;

/** Development harness override; a packaged build always uses the defaults. */
const overriddenUrl = (name: string, fallback: string): string => {
  const value = process.env[name];
  return value !== undefined && value.trim() !== "" ? value.trim() : fallback;
};

const backupIdFor = (stamp: string): string => stamp.replace(/[^0-9A-Za-z]+/gu, "-").replace(/^-+|-+$/gu, "");

export type ResourcePhase = DownloadProgress["phase"];
export type ResourceProgress = (phase: ResourcePhase, received: number, total: number, message?: string) => void;

export interface ResourceUpdaterApi {
  readonly status: (core: CoreInfo) => Promise<ResourceStatus>;
  readonly check: (core: CoreInfo) => Promise<ResourceCheck>;
  readonly apply: (core: CoreInfo, onProgress: ResourceProgress) => Promise<ResourceApplyResult>;
  readonly rollback: (core: CoreInfo, backupId: string, onProgress: ResourceProgress) => Promise<ResourceApplyResult>;
}

export interface ResourceUpdaterDeps {
  readonly paths: AppPathInfo;
  readonly downloader: DownloaderApi;
}

const readStampIn = async (resourceDirectory: string): Promise<string | undefined> => {
  const text = await readFile(join(resourceDirectory, RESOURCE_VERSION_FILE), "utf8").catch(() => undefined);
  if (text === undefined) return undefined;
  try {
    const raw: unknown = JSON.parse(text);
    const stamp = (raw as { last_updated?: unknown } | undefined)?.last_updated;
    return typeof stamp === "string" ? stamp : undefined;
  } catch {
    return undefined;
  }
};

export const createResourceUpdater = async (deps: ResourceUpdaterDeps): Promise<ResourceUpdaterApi> => {
  const { paths, downloader } = deps;
  const backupsDirFor = (coreId: string): string => join(paths.resourceBackupsDir, coreId);
  const resourceDirFor = (core: CoreInfo): string => join(core.root, "resource");

  /**
   * The registry keeps a stamp for display, but the file on disk is the only
   * authority: it can change outside the app and a stale registry would make an
   * update look unnecessary.
   */
  const readLocalStamp = (core: CoreInfo): Promise<string | undefined> => readStampIn(resourceDirFor(core));

  const fetchRemoteStamp = async (): Promise<string> => {
    try {
      const response = await fetch(overriddenUrl("MAAX_RESOURCE_VERSION_URL", RESOURCE_VERSION_URL), {
        redirect: "follow",
        signal: AbortSignal.timeout(20_000),
        headers: { accept: "application/json" },
      });
      if (!response.ok) throw new Error(`HTTP ${response.status} while reading the resource version`);
      const raw: unknown = await response.json();
      const stamp = (raw as { last_updated?: unknown } | undefined)?.last_updated;
      if (typeof stamp !== "string" || stamp.trim() === "") {
        throw new Error("资源版本文件格式无效");
      }
      return stamp;
    } catch (cause) {
      throw maaxError("无法获取远程资源版本", cause);
    }
  };

  const status = async (core: CoreInfo): Promise<ResourceStatus> => {
    const stamp = await readLocalStamp(core);
    const backups = await listOverlayBackups(backupsDirFor(core.id));
    const mapped: ResourceBackup[] = backups.map((backup) => ({
      id: backup.id,
      stamp: backup.manifest.stamp,
      createdAt: backup.manifest.createdAt,
      files: backup.manifest.entries.length,
      bytes: backup.manifest.bytes,
    }));
    return {
      coreId: core.id,
      ...(stamp === undefined ? {} : { stamp }),
      backups: [...mapped],
    };
  };

  const check = async (core: CoreInfo): Promise<ResourceCheck> => {
    const remote = await fetchRemoteStamp();
    const local = await readLocalStamp(core);
    const available = local === undefined || isNewerResourceStamp(remote, local);
    return {
      coreId: core.id,
      ...(local === undefined ? {} : { local }),
      remote,
      available,
    };
  };

  const apply = async (core: CoreInfo, onProgress: ResourceProgress): Promise<ResourceApplyResult> => {
    onProgress("metadata", 0, 0);
    const remote = await fetchRemoteStamp();
    const localStamp = await readLocalStamp(core);
    if (localStamp !== undefined && !isNewerResourceStamp(remote, localStamp)) {
      return { coreId: core.id, stamp: localStamp, files: 0, bytes: 0 };
    }

    const backupId = backupIdFor(remote);
    const workspace = join(paths.cacheDir, "resource-update", backupId);
    const archive = join(workspace, "resource.zip");
    const extracted = join(workspace, "extracted");

    try {
      try {
        await rm(workspace, { recursive: true, force: true });
      } catch (cause) {
        throw maaxError("清理资源更新临时目录失败", cause);
      }
      try {
        await mkdir(workspace, { recursive: true });
      } catch (cause) {
        throw maaxError("创建资源更新临时目录失败", cause);
      }

      onProgress("downloading", 0, 0);
      try {
        await downloader.download(overriddenUrl("MAAX_RESOURCE_ARCHIVE_URL", RESOURCE_ARCHIVE_URL), archive, {
          label: "MaaResource",
          timeoutMs: 10 * 60 * 1000,
          onProgress: (received, total) => onProgress("downloading", received, total),
        });
      } catch (cause) {
        throw maaxError("下载资源归档失败", cause);
      }

      onProgress("extracting", 0, 0);
      try {
        await extractZip(archive, extracted, {
          onProgress: (progress) => onProgress("extracting", progress.entries, progress.totalEntries),
        });
      } catch (cause) {
        throw maaxError("解压资源归档失败", cause);
      }

      const stagedRoot = join(extracted, ARCHIVE_ROOT, "resource");
      const stagedStamp = await readStampIn(stagedRoot);
      if (stagedStamp === undefined) {
        throw maaxError("资源归档缺少 resource/version.json，可能不是有效的资源包");
      }
      if (!isNewerResourceStamp(stagedStamp, remote) && stagedStamp !== remote) {
        throw maaxError("归档内的资源版本比检查结果旧，请稍后重试", `${stagedStamp} < ${remote}`);
      }

      onProgress("installing", 0, 0);
      let manifest: Awaited<ReturnType<typeof applyOverlay>>;
      try {
        manifest = await applyOverlay({
          stagedRoot,
          targetRoot: resourceDirFor(core),
          backupRoot: join(backupsDirFor(core.id), backupId),
          // The backup is labelled with the state it restores to.
          stamp: localStamp ?? stagedStamp,
          appliedStamp: stagedStamp,
          onProgress: (applied, total) => onProgress("installing", applied, total),
        });
      } catch (cause) {
        throw maaxError("写入资源文件失败", cause);
      }
      await pruneOverlayBackups(backupsDirFor(core.id), KEEP_BACKUPS);
      return {
        coreId: core.id,
        stamp: stagedStamp,
        files: manifest.entries.length,
        bytes: manifest.bytes,
        backupId,
      };
    } finally {
      await rm(workspace, { recursive: true, force: true }).catch(() => undefined);
    }
  };

  const rollback = async (
    core: CoreInfo,
    backupId: string,
    onProgress: ResourceProgress,
  ): Promise<ResourceApplyResult> => {
    if (!BACKUP_ID_PATTERN.test(backupId)) throw maaxError("资源备份标识无效");
    const backupDirectory = join(backupsDirFor(core.id), backupId);
    if (!resolve(backupDirectory).startsWith(resolve(backupsDirFor(core.id)))) {
      throw maaxError("资源备份路径无效");
    }
    onProgress("installing", 0, 0);
    let result: Awaited<ReturnType<typeof restoreOverlay>>;
    try {
      result = await restoreOverlay(backupDirectory, resourceDirFor(core));
    } catch (cause) {
      throw maaxError("回滚资源失败", cause);
    }
    onProgress("done", result.restored, result.restored);
    return { coreId: core.id, stamp: result.stamp, files: result.restored, bytes: 0, backupId };
  };

  return { status, check, apply, rollback };
};
