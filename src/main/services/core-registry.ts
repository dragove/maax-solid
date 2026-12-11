import { createHash } from "node:crypto";
import { mkdir, readFile, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import semver from "semver";
import { CoreInfoSchema, type CoreInfo, type CoreSource } from "../../shared/schemas";
import { RESOURCE_VERSION_FILE } from "../../shared/resource-version";
import { maaxError } from "../errors";
import { coreLibraryPath, coreResourceConfigPath } from "../platform";
import { readJson, writeJson } from "./json-store";
import type { AppPathInfo } from "./paths";

const CoresFileSchema = CoreInfoSchema.array();

export interface CoreRegistryApi {
  /** The live catalogue; callers must not mutate it. */
  readonly list: () => CoreInfo[];
  readonly get: (id: string) => CoreInfo | undefined;
  readonly refresh: () => Promise<CoreInfo[]>;
  readonly addLocal: (root: string, source?: CoreSource, managed?: boolean) => Promise<CoreInfo>;
  /** Point an existing registry entry at a moved directory and revalidate it. */
  readonly relocate: (id: string, root: string) => Promise<CoreInfo>;
  readonly remove: (id: string) => Promise<CoreInfo[]>;
  readonly markVersion: (id: string, version: string) => Promise<void>;
}

const versionFromRoot = (root: string): string => {
  const name = basename(root);
  const match = /MAA-v([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.]+)?)-/u.exec(name);
  if (match?.[1]) return `v${match[1]}`;
  const loose = semver.coerce(name);
  return loose ? `v${loose.version}` : name;
};

const coreIdFor = (root: string): string => `local:${createHash("sha1").update(root).digest("hex").slice(0, 10)}`;

const sortCores = (cores: CoreInfo[]): CoreInfo[] =>
  [...cores].sort((a, b) => {
    const left = semver.coerce(a.version);
    const right = semver.coerce(b.version);
    if (left && right) return semver.rcompare(left, right);
    return b.version.localeCompare(a.version);
  });

/** A probe that only answers "is it there"; a permission error counts as missing. */
const exists = async (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false,
  );

interface CoreInspection {
  readonly status: CoreInfo["status"];
  readonly libPath: string;
  readonly resourcePath: string;
  readonly resourceStamp?: string;
}

/** `resource/version.json` stamps the resource tree; a missing file is not an error. */
const readResourceStamp = async (resourcePath: string): Promise<string | undefined> => {
  const text = await readFile(join(resourcePath, RESOURCE_VERSION_FILE), "utf8").catch(() => undefined);
  if (text === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  const stamp = (parsed as { last_updated?: unknown } | undefined)?.last_updated;
  return typeof stamp === "string" ? stamp : undefined;
};

const inspectCore = async (root: string): Promise<CoreInspection> => {
  const libPath = coreLibraryPath(root);
  const resourcePath = join(root, "resource");
  const [libExists, resourceExists] = await Promise.all([exists(libPath), exists(coreResourceConfigPath(root))]);
  const status = libExists && resourceExists ? "ready" : libExists ? "broken" : "missing";
  if (status !== "ready") return { status, libPath, resourcePath };
  const resourceStamp = await readResourceStamp(resourcePath);
  return { status, libPath, resourcePath, ...(resourceStamp === undefined ? {} : { resourceStamp }) };
};

/**
 * The core catalogue, persisted in `config/cores.json`.
 *
 * Construction loads the file, so it is asynchronous; every read afterwards is
 * synchronous because the catalogue lives in memory.
 */
export const createCoreRegistry = async (deps: { readonly paths: AppPathInfo }): Promise<CoreRegistryApi> => {
  const { paths } = deps;
  await mkdir(paths.configDir, { recursive: true }).catch(() => undefined);

  let cores: CoreInfo[] = await readJson(paths.coresFile, CoresFileSchema, []);

  const persist = (next: CoreInfo[]): Promise<void> => writeJson(paths.coresFile, next);

  const revalidate = async (core: CoreInfo): Promise<CoreInfo> => {
    const info = await inspectCore(core.root);
    // Drop the stored stamp first: an unreadable resource must not keep
    // advertising the previous version.
    return { ...core, ...info, resourceStamp: info.resourceStamp };
  };

  const list = (): CoreInfo[] => cores;

  const get = (id: string): CoreInfo | undefined => cores.find((core) => core.id === id);

  const refresh = async (): Promise<CoreInfo[]> => {
    const current = cores;
    const next = await Promise.all(current.map(revalidate));
    cores = next;
    await persist(next);
    return next;
  };

  const addLocal = async (root: string, source: CoreSource = "import", managed = false): Promise<CoreInfo> => {
    const trimmed = root.trim();
    if (trimmed === "") throw maaxError("目录为空");
    // `resolve` handles both `/path` on Linux and `C:\\path`/UNC paths on
    // Windows, including relative input typed into the import field.
    const absolute = resolve(trimmed);
    const current = cores;
    const existing = current.find((core) => core.root === absolute);

    const info = await inspectCore(absolute);
    if (info.status !== "ready") {
      throw maaxError(
        "这个目录不是有效的 MaaCore 安装",
        `需要 ${coreLibraryPath(absolute)} 与 ${coreResourceConfigPath(absolute)}`,
      );
    }
    const version = versionFromRoot(absolute);
    const core: CoreInfo = {
      id: existing?.id ?? coreIdFor(absolute),
      label: existing?.label ?? basename(absolute),
      version: existing?.version ?? version,
      channel: existing?.channel ?? "local",
      source: existing?.source ?? source,
      root: absolute,
      libPath: info.libPath,
      resourcePath: info.resourcePath,
      managed: existing?.managed ?? managed,
      status: "ready",
      ...(info.resourceStamp === undefined ? {} : { resourceStamp: info.resourceStamp }),
    };
    // Re-adding a path must refresh a stale/broken entry instead of returning it
    // unchanged after a repaired or re-downloaded install.
    const next = sortCores(existing ? current.map((item) => (item.id === core.id ? core : item)) : [...current, core]);
    cores = next;
    await persist(next);
    return core;
  };

  const relocate = async (id: string, root: string): Promise<CoreInfo> => {
    const current = cores;
    const existing = current.find((core) => core.id === id);
    if (!existing) throw maaxError("核心不存在");
    const absolute = resolve(root.trim());
    const info = await inspectCore(absolute);
    if (info.status !== "ready") {
      throw maaxError(
        "移动后的目录不是有效的 MaaCore 安装",
        `需要 ${coreLibraryPath(absolute)} 与 ${coreResourceConfigPath(absolute)}`,
      );
    }
    const nextCore: CoreInfo = {
      ...existing,
      root: absolute,
      libPath: info.libPath,
      resourcePath: info.resourcePath,
      status: info.status,
      resourceStamp: info.resourceStamp,
    };
    const next = sortCores(current.map((core) => (core.id === id ? nextCore : core)));
    cores = next;
    await persist(next);
    return nextCore;
  };

  const remove = async (id: string): Promise<CoreInfo[]> => {
    const next = cores.filter((core) => core.id !== id);
    cores = next;
    await persist(next);
    return next;
  };

  const markVersion = async (id: string, version: string): Promise<void> => {
    const next: CoreInfo[] = cores.map((core) => (core.id === id ? { ...core, version } : core));
    cores = next;
    await persist(next);
  };

  // Expose the prebuilt bundle for local development without copying it.
  const devRoot = process.env.MAAX_DEV_CORE?.trim();
  if (devRoot) {
    const devInfo = await inspectCore(devRoot);
    if (devInfo.status === "ready" && !cores.some((core) => core.root === devRoot)) {
      const core: CoreInfo = {
        id: coreIdFor(devRoot),
        label: `${basename(devRoot)} (dev)`,
        version: versionFromRoot(devRoot),
        channel: "local",
        source: "development",
        root: devRoot,
        libPath: devInfo.libPath,
        resourcePath: devInfo.resourcePath,
        managed: false,
        status: "ready",
        ...(devInfo.resourceStamp === undefined ? {} : { resourceStamp: devInfo.resourceStamp }),
      };
      const next = sortCores([...cores, core]);
      cores = next;
      await persist(next);
    }
  }

  return { list, get, refresh, addLocal, relocate, remove, markVersion };
};
