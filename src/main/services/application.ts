import {
  BrowserWindow,
  Notification,
  app,
  dialog,
  type OpenDialogOptions,
  type OpenDialogReturnValue,
  type SaveDialogOptions,
  type SaveDialogReturnValue,
} from "electron";
import { randomUUID } from "node:crypto";
import { cpus, release, totalmem } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import { cp, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import type {
  AppSettings,
  AppSettingsPatch,
  Bootstrap,
  CoreInfo,
  CopilotDetail,
  CopilotFile,
  CopilotItem,
  CopilotKind,
  CopilotLevel,
  CopilotOptions,
  CopilotResolveResult,
  CopilotSetup,
  CoreReleaseCheck,
  DeviceDiscovery,
  DeviceDraft,
  DeviceProfile,
  DeviceStatus,
  DeviceView,
  EngineInfo,
  LogEntry,
  OperatorAvatar,
  OperatorEntry,
  RecruitmentData,
  Resolution,
  ResourceApplyResult,
  ResourceCheck,
  ResourceStatus,
  RoguelikeOperator,
  RunHistory,
  RunHistoryEntry,
  RunSnapshot,
  RuntimeInfo,
  Schedule,
  ScreencapCost,
  Screenshot,
  StageCatalog as StageCatalogData,
  TaskConfig,
  TaskPlan,
  ToolKind,
  CopilotSearchItem,
  CopilotSearchResult,
  CopilotSetSearchResult,
} from "../../shared/schemas";
import {
  callbackRecord,
  parseEngineCallback,
  type AppendTaskResult,
  type ConnectResult,
  type EngineCallback,
  type InitResult,
} from "../../shared/engine";
import {
  buildMaaTaskParams,
  createCopilotRunTasks,
  createDefaultPlanTasks,
  createTask,
  firstMissingField,
} from "../../shared/tasks";
import { copilotSucceededEntries, type CopilotRunOutcome } from "../../shared/copilot-progress";
import {
  copilotItemActive,
  normalizeCopilotItem,
  unscheduleCopilotMode,
  withSingleMode,
  type CopilotMode,
} from "../../shared/copilot-mode";
import { scheduleDue } from "../../shared/schedule";
import { setWindowBehavior } from "../app-behavior";
import { completeTask, failTask, finishSnapshot, runCallbackAction, startTask } from "../run-projection";
import { CoreHostClient } from "../core-host-client";
import { MaaxError, maaxError } from "../errors";
import type { EventBus } from "../events";
import { discoverAdbDevices, probeAdbConnection, releaseAdbServer, resolveAdbPath } from "./adb";
import type { CopilotSetupApi } from "./copilot-setup";
import { repairCopilotFile, type CopilotSearchParams, type CopilotSetSearchParams } from "./copilot";
import type { CoreInstallerApi } from "./core-installer";
import type { CoreRegistryApi } from "./core-registry";
import {
  exportDiagnostics as writeDiagnostics,
  exportLogs as writeLogs,
  type DiagnosticsSnapshot,
  type LogExportDialogs,
} from "./log-export";
import type { OperatorLibraryApi } from "./operator-library";
import type { AppPathInfo } from "./paths";
import { decodePlanFile, encodePlanFile, planFileName } from "./plan-file";
import type { PrtsLibraryApi } from "./prts-library";
import type { ResourceProgress, ResourceUpdaterApi } from "./resource-updater";
import type { RunHistoryApi } from "./run-history";
import type { ScheduleStoreApi } from "./schedules";
import type { SettingsApi } from "./settings";
import type { StageCatalogApi } from "./stage-catalog-service";
import type { ToolDataApi } from "./tool-data";
import type { WorkspaceApi } from "./workspace";

interface HostEntry {
  readonly key: string;
  readonly core: CoreInfo;
  readonly server: string;
  readonly client: CoreHostClient;
  version: string;
  readonly devices: Set<string>;
}

interface RuntimeDevice {
  status: DeviceStatus;
  sessionId?: string;
  hostKey?: string;
  engineVersion?: string;
  resolution?: Resolution;
  screencapCost?: ScreencapCost;
  lastError?: string;
}

interface CopilotRunMeta {
  readonly items: ReadonlyArray<CopilotItem>;
  readonly kind: CopilotKind;
  /** Config ids in task order; maps a completed task back to its assignment. */
  readonly taskIds: ReadonlyArray<string>;
  lastLoaded: number;
}

interface RunState {
  snapshot: RunSnapshot;
  readonly taskConfigIds: Map<number, string>;
  readonly hostKey: string;
  /** Progress of a copilot tab run; absent for plans and other task families. */
  copilot?: CopilotRunMeta;
  /** Terminal snapshots are written to history once. */
  recorded?: boolean;
}

/**
 * What the IPC layer talks to.
 *
 * Reads of in-memory state (`bootstrap`, `getDevices`, `getPlans`,
 * `runHistory`, `operatorAvatars`) are synchronous, like the phase-3 stores.
 * Everything that reaches MaaCore, the disk or a dialog returns a Promise and
 * rejects with a `MaaxError` whose message is the text the user sees.
 */
export interface ApplicationApi {
  /** The whole shell payload; re-reads settings, devices, plans and the catalogues. */
  readonly bootstrap: () => Bootstrap;
  readonly getDevices: () => ReadonlyArray<DeviceView>;
  readonly getPlans: () => ReadonlyArray<TaskPlan>;
  readonly updateSettings: (patch: AppSettingsPatch) => Promise<AppSettings>;
  readonly addCore: (root: string) => Promise<CoreInfo>;
  readonly removeCore: (id: string) => Promise<ReadonlyArray<CoreInfo>>;
  readonly refreshCores: () => Promise<ReadonlyArray<CoreInfo>>;
  readonly downloadCore: () => Promise<CoreInfo | null>;
  readonly checkCoreUpdate: () => Promise<CoreReleaseCheck>;
  readonly repairCore: (id: string) => Promise<ReadonlyArray<CoreInfo>>;
  readonly moveCore: (id: string) => Promise<ReadonlyArray<CoreInfo>>;
  readonly setActiveCore: (id: string) => Promise<{ settings: AppSettings; cores: ReadonlyArray<CoreInfo> }>;
  readonly discoverDevices: (adbPath: string) => Promise<DeviceDiscovery>;
  readonly addDevice: (draft: DeviceDraft) => Promise<DeviceView>;
  readonly updateDevice: (id: string, patch: Partial<DeviceDraft>) => Promise<DeviceView>;
  readonly removeDevice: (id: string) => Promise<ReadonlyArray<DeviceView>>;
  readonly connectDevice: (id: string) => Promise<DeviceView>;
  readonly disconnectDevice: (id: string) => Promise<DeviceView>;
  readonly screenshotDevice: (id: string) => Promise<Screenshot>;
  readonly stageCatalog: () => Promise<StageCatalogData>;
  readonly savePlan: (plan: TaskPlan) => Promise<TaskPlan>;
  readonly removePlan: (id: string) => Promise<ReadonlyArray<TaskPlan>>;
  readonly createPlan: (deviceId: string, name: string) => Promise<TaskPlan>;
  readonly duplicatePlan: (planId: string, name?: string) => Promise<TaskPlan>;
  readonly renamePlan: (planId: string, name: string) => Promise<TaskPlan>;
  readonly importPlan: (deviceId: string) => Promise<TaskPlan | null>;
  readonly exportPlan: (planId: string) => Promise<string | null>;
  readonly setActivePlan: (deviceId: string, planId: string) => Promise<DeviceView>;
  readonly importCopilotFile: () => Promise<CopilotFile | null>;
  readonly pickVideoFile: () => Promise<string | null>;
  readonly resolveCopilot: (input: string) => Promise<CopilotResolveResult>;
  readonly readCopilotDetail: (filename: string) => Promise<CopilotDetail | null>;
  readonly searchCopilot: (params: CopilotSearchParams) => Promise<CopilotSearchResult>;
  readonly copilotSetSearch: (params: CopilotSetSearchParams) => Promise<CopilotSetSearchResult>;
  readonly copilotSetItems: (ids: ReadonlyArray<number>) => Promise<ReadonlyArray<CopilotSearchItem>>;
  readonly copilotLevels: (query: string) => Promise<ReadonlyArray<CopilotLevel>>;
  readonly copilotOperators: (query: string) => Promise<ReadonlyArray<OperatorEntry>>;
  readonly roguelikeOperators: (theme: string) => Promise<ReadonlyArray<RoguelikeOperator>>;
  readonly operatorAvatars: (ids: ReadonlyArray<string>) => ReadonlyArray<OperatorAvatar>;
  readonly updateCopilotOptions: (patch: Partial<CopilotOptions>) => Promise<CopilotSetup>;
  readonly setCopilotItems: (items: CopilotSetup["items"]) => Promise<CopilotSetup>;
  readonly startCopilot: (deviceId: string, itemId?: string) => Promise<RunSnapshot>;
  readonly startRun: (deviceId: string, planId: string) => Promise<RunSnapshot>;
  readonly stopRun: (deviceId: string) => Promise<RunSnapshot>;
  readonly runHistory: () => RunHistory;
  readonly clearHistory: () => Promise<RunHistory>;
  readonly saveSchedule: (schedule: Schedule) => Promise<ReadonlyArray<Schedule>>;
  readonly recruitmentData: () => Promise<RecruitmentData>;
  readonly startTool: (deviceId: string, kind: ToolKind) => Promise<RunSnapshot>;
  readonly exportLogs: (entries: ReadonlyArray<LogEntry>) => Promise<string | null>;
  readonly exportDiagnostics: (entries: ReadonlyArray<LogEntry>) => Promise<string | null>;
  readonly resourceStatus: (coreId: string) => Promise<ResourceStatus>;
  readonly checkResourceUpdate: (coreId: string) => Promise<ResourceCheck>;
  readonly updateResource: (coreId: string) => Promise<ResourceApplyResult>;
  readonly rollbackResource: (coreId: string, backupId: string) => Promise<ResourceApplyResult>;
  readonly shutdown: () => Promise<void>;
}

/**
 * The services the application layer drives. Each one is built by the
 * composition root; nothing here constructs another service, so a test builds
 * the real graph over a temp directory.
 *
 * Electron capabilities stay out of this object: the application layer *is* the
 * Electron edge, so it calls `app`/`dialog`/`Notification` itself and builds
 * the `LogExportDialogs` adapter the log-export service needs.
 */
export interface ApplicationDeps {
  readonly paths: AppPathInfo;
  readonly bus: EventBus;
  readonly settings: SettingsApi;
  readonly registry: CoreRegistryApi;
  readonly installer: CoreInstallerApi;
  readonly workspace: WorkspaceApi;
  readonly history: RunHistoryApi;
  readonly schedules: ScheduleStoreApi;
  readonly copilotSetup: CopilotSetupApi;
  readonly toolData: ToolDataApi;
  readonly resourceUpdater: ResourceUpdaterApi;
  readonly prts: PrtsLibraryApi;
  readonly operators: OperatorLibraryApi;
  readonly stages: StageCatalogApi;
}

const readRuntimeInfo = (): RuntimeInfo => ({
  app: {
    name: app.getName(),
    version: app.getVersion(),
    packaged: app.isPackaged,
    locale: app.getLocale(),
  },
  versions: {
    electron: process.versions.electron ?? "unknown",
    chromium: process.versions.chrome ?? "unknown",
    node: process.versions.node,
    v8: process.versions.v8,
  },
  system: {
    platform: process.platform,
    arch: process.arch,
    release: release(),
    cpuCount: cpus().length,
    totalMemoryBytes: totalmem(),
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  },
  security: {
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
  },
});

const serverForClient = (clientType: string): string => {
  switch (clientType) {
    case "txwy":
      return "txwy";
    case "YoStarEN":
      return "YoStarEN";
    case "YoStarJP":
      return "YoStarJP";
    case "YoStarKR":
      return "YoStarKR";
    default:
      return "CN";
  }
};

const safeSegment = (value: string): string => value.replace(/[^a-zA-Z0-9._-]+/gu, "-");

/** Rethrow a rejected boundary call as the typed failure the user reads. */
const toMaax = async <A>(call: Promise<A>, message: string): Promise<A> => {
  try {
    return await call;
  } catch (cause) {
    throw maaxError(message, cause);
  }
};

/** The user-visible text of a failure: `message：detail`, or the message alone. */
const errorText = (error: unknown): string => {
  if (error instanceof MaaxError) return error.detail ? `${error.message}：${error.detail}` : error.message;
  if (error instanceof Error) return error.message;
  return String(error);
};

/** The first line only, for status fields that show a reason without the detail. */
const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : typeof error === "string" ? error : String(error);

/** The errno code of a filesystem failure, read without asserting the error's shape. */
const errnoCode = (error: unknown): string | undefined => {
  if (!(error instanceof Error) || !("code" in error)) return undefined;
  const code: unknown = error.code;
  return typeof code === "string" ? code : undefined;
};

/** `dialog.showOpenDialog` bound to the focused window, so it is modal to the app. */
const openDialog = async (options: OpenDialogOptions): Promise<OpenDialogReturnValue> => {
  const window = BrowserWindow.getFocusedWindow();
  return window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
};

/** `dialog.showSaveDialog` bound to the focused window. */
const saveDialog = async (options: SaveDialogOptions): Promise<SaveDialogReturnValue> => {
  const window = BrowserWindow.getFocusedWindow();
  return window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options);
};

/** The pickers `log-export` takes as data; they are the same two dialogs. */
const logExportDialogs: LogExportDialogs = {
  saveFile: async (options) => {
    const picked = await saveDialog(options);
    return picked.canceled || picked.filePath === undefined ? null : picked.filePath;
  },
  pickDirectory: async (options) => {
    const picked = await openDialog({ ...options, properties: ["openDirectory", "createDirectory"] });
    return picked.canceled ? null : (picked.filePaths[0] ?? null);
  },
};

/**
 * The application layer: the only place that owns MaaCore hosts, device
 * sessions, runs and the events the window renders.
 *
 * Construction is async for the composition root's sake (every other factory
 * awaits a file read); nothing here performs I/O before the API is returned.
 */
export const createApplication = async (deps: ApplicationDeps): Promise<ApplicationApi> => {
  const { paths, bus, settings, registry, installer, workspace, history, schedules, copilotSetup, toolData } = deps;
  const { resourceUpdater, prts, operators, stages } = deps;

  const emitCopilot = (setup: CopilotSetup): void => {
    bus.emit({ _tag: "copilot-updated", copilot: setup });
  };

  const emitPlans = (): void => {
    bus.emit({ _tag: "plans-updated", plans: [...plans] });
  };

  const hosts = new Map<string, HostEntry>();
  const runtime = new Map<string, RuntimeDevice>();
  const runs = new Map<string, RunState>();
  interface ConnectWaiter {
    readonly resolve: (result: { ok: boolean; message?: string }) => void;
    readonly abort: (message: string) => void;
    readonly timer: NodeJS.Timeout;
  }
  const connectWaiters = new Map<string, ConnectWaiter>();
  let profiles: Map<string, DeviceProfile> = new Map();
  let plans: TaskPlan[] = [];
  let engine: EngineInfo = { phase: "idle", sessionCount: 0 };
  let shuttingDown = false;

  const log = (level: "debug" | "info" | "warn" | "error", message: string): void => {
    if (level === "debug" && !settingsCache?.developerMode) return;
    bus.emit({ _tag: "log", level, message, at: Date.now() });
  };
  let settingsCache: AppSettings | undefined;

  /** Reload the settings, devices and plans the IPC snapshot is built from. */
  const refreshLocalState = (): AppSettings => {
    const loaded = settings.get();
    settingsCache = loaded;
    setWindowBehavior({ closeToTray: loaded.closeToTray, locale: loaded.locale });
    const deviceList = workspace.getDevices();
    profiles = new Map(deviceList.map((device) => [device.id, device]));
    plans = [...workspace.getPlans()];
    return loaded;
  };

  refreshLocalState();

  const viewFor = (deviceId: string): DeviceView | undefined => {
    const profile = profiles.get(deviceId);
    if (!profile) return undefined;
    const state = runtime.get(deviceId) ?? { status: "offline" as const };
    return {
      profile,
      status: state.status,
      ...(state.engineVersion ? { engineVersion: state.engineVersion } : {}),
      ...(state.resolution ? { resolution: state.resolution } : {}),
      ...(state.screencapCost ? { screencapCost: state.screencapCost } : {}),
      ...(state.lastError ? { lastError: state.lastError } : {}),
    };
  };

  const views = (): ReadonlyArray<DeviceView> =>
    [...profiles.values()].flatMap((profile) => {
      const view = viewFor(profile.id);
      return view ? [view] : [];
    });

  const setDeviceState = (deviceId: string, patch: Partial<RuntimeDevice>): void => {
    const current = runtime.get(deviceId) ?? { status: "offline" as const };
    runtime.set(deviceId, { ...current, ...patch });
  };

  const emitDevice = (deviceId: string): void => {
    const view = viewFor(deviceId);
    if (view) bus.emit({ _tag: "device-updated", device: view });
  };

  const computeEngine = (): EngineInfo => {
    const activeHost = [...hosts.values()][0];
    const running = [...runs.values()].some((run) => run.snapshot.status === "running");
    const anyStarting = [...hosts.values()].some((host) => host.version === "");
    const phase = hosts.size === 0 ? "idle" : running ? "running" : anyStarting ? "starting" : "ready";
    const message = phase === "starting" ? "正在加载 MaaCore…" : undefined;
    return {
      phase,
      ...(activeHost ? { coreId: activeHost.core.id, coreVersion: activeHost.version || undefined } : {}),
      sessionCount: [...runtime.values()].filter((device) => device.sessionId !== undefined).length,
      ...(message ? { message } : {}),
    };
  };

  const emitEngine = (): void => {
    engine = computeEngine();
    bus.emit({ _tag: "engine-updated", engine });
  };

  const emitRun = (run: RunState): void => {
    bus.emit({ _tag: "run-updated", run: run.snapshot });
  };

  /**
   * Persist a terminal run once. Runs are projected from callbacks, so the same
   * completion can be observed by the run event and the stop path; the flag on
   * RunState makes the history entry idempotent.
   */
  const recordRun = (run: RunState): void => {
    const snapshot = run.snapshot;
    if (run.recorded) return;
    if (snapshot.status !== "completed" && snapshot.status !== "failed" && snapshot.status !== "stopped") return;
    run.recorded = true;
    const plan = snapshot.planId === undefined ? undefined : plans.find((item) => item.id === snapshot.planId);
    const entry: RunHistoryEntry = {
      id: snapshot.id,
      deviceId: snapshot.deviceId,
      deviceName: profiles.get(snapshot.deviceId)?.name ?? snapshot.deviceId,
      ...(snapshot.planId === undefined ? {} : { planId: snapshot.planId }),
      ...(plan === undefined ? {} : { planName: plan.name }),
      status: snapshot.status,
      startedAt: snapshot.startedAt,
      endedAt: snapshot.endedAt ?? Date.now(),
      tasks: snapshot.tasks.map((task) => ({
        type: task.type,
        name: task.name,
        status: task.status,
        ...(task.startedAt === undefined ? {} : { startedAt: task.startedAt }),
        ...(task.endedAt === undefined ? {} : { endedAt: task.endedAt }),
      })),
    };
    // History is bookkeeping, not part of run control: a failed write must not
    // turn a completed run into an error in the UI, and the callback that ends a
    // run must not wait for the disk.
    void history
      .add(entry)
      .then((value) => {
        bus.emit({ _tag: "history-updated", history: value });
      })
      .catch(() => undefined);
  };

  const finishRun = (deviceId: string, status: RunSnapshot["status"], message?: string): void => {
    const run = runs.get(deviceId);
    if (!run) return;
    run.copilot = undefined;
    const next = finishSnapshot(run.snapshot, status, Date.now(), message);
    if (next === run.snapshot) return;
    run.snapshot = next;
    emitRun(run);
    setDeviceState(deviceId, { status: "online", lastError: message });
    emitDevice(deviceId);
    emitEngine();
    recordRun(run);
  };

  const notifyRunFinished = (deviceId: string, failed: boolean): void => {
    if (!settingsCache?.notifyOnComplete || !Notification.isSupported()) return;
    const device = profiles.get(deviceId)?.name ?? "MAAX";
    const chinese = settingsCache.locale === "zh-CN";
    new Notification({
      title: failed ? (chinese ? "任务失败" : "Task failed") : chinese ? "任务完成" : "Task completed",
      body: failed
        ? chinese
          ? `${device} 的任务队列已结束，其中存在失败任务。`
          : `${device}'s queue finished with a failed task.`
        : chinese
          ? `${device} 的任务队列已完成。`
          : `${device}'s queue completed.`,
    }).show();
  };

  /* ---------------------------------------------------------------------- */
  /* Host lifecycle                                                          */
  /* ---------------------------------------------------------------------- */

  /**
   * A host is a disposable utility process shared by every device on the same
   * core and resource server. Membership is tracked per device so the process
   * can be released when the last device leaves, and so a crash knows exactly
   * which devices to bring back.
   */
  const RECONNECT_DELAYS_MS = [1_000, 3_000, 8_000] as const;
  const reconnectTimers = new Map<string, NodeJS.Timeout>();
  const reconnectAttempts = new Map<string, number>();
  // Devices the app should keep trying to bring back. Cleared by an explicit
  // disconnect, a delete, a successful connect or shutdown, so an in-flight
  // retry that fails afterwards cannot start a new chain behind the user.
  const reconnectWanted = new Set<string>();

  const cancelReconnect = (deviceId: string): void => {
    const timer = reconnectTimers.get(deviceId);
    if (timer !== undefined) clearTimeout(timer);
    reconnectTimers.delete(deviceId);
    reconnectAttempts.delete(deviceId);
    reconnectWanted.delete(deviceId);
  };

  // A host removed from `hosts` may still be exiting; repair/move waits for both
  // the live entries and these in-flight shutdowns (Windows DLL locks).
  const stoppingHosts = new Map<string, Promise<void>>();
  const stopHost = (key: string): Promise<void> => {
    const host = hosts.get(key);
    if (!host) return stoppingHosts.get(key) ?? Promise.resolve();
    hosts.delete(key);
    host.devices.clear();
    const stop = host.client.stop().catch(() => undefined);
    stoppingHosts.set(key, stop);
    void stop.then(() => {
      if (stoppingHosts.get(key) === stop) stoppingHosts.delete(key);
    });
    return stop;
  };

  const releaseHostIfIdle = (key: string): void => {
    const host = hosts.get(key);
    if (!host || host.devices.size > 0) return;
    void stopHost(key);
    emitEngine();
  };

  /** Attach a device to its host and release the host it left behind. */
  const bindDevice = (deviceId: string, host: HostEntry): void => {
    for (const [key, other] of hosts) {
      if (other !== host && other.devices.delete(deviceId)) releaseHostIfIdle(key);
    }
    host.devices.add(deviceId);
  };

  const detachDevice = (deviceId: string): void => {
    for (const [key, host] of hosts) {
      if (!host.devices.delete(deviceId)) continue;
      releaseHostIfIdle(key);
      return;
    }
  };

  /**
   * A crashed host takes every session with it. Reconnecting is safe because
   * runs are never resumed: an interrupted queue is marked failed, so a retry
   * cannot spend sanity, medicine or Originite twice.
   */
  const scheduleReconnect = (deviceId: string, reason: string): void => {
    if (shuttingDown || !profiles.has(deviceId) || !reconnectWanted.has(deviceId)) return;
    // A host can crash again while a retry is in flight; keep one timer only.
    const pending = reconnectTimers.get(deviceId);
    if (pending !== undefined) clearTimeout(pending);
    const attempt = reconnectAttempts.get(deviceId) ?? 0;
    const delay = RECONNECT_DELAYS_MS[attempt];
    if (delay === undefined) {
      // Stop retrying, but leave a state the user can act on and a counter a
      // later manual connect can reset.
      reconnectAttempts.delete(deviceId);
      reconnectTimers.delete(deviceId);
      setDeviceState(deviceId, { status: "error", lastError: reason });
      emitDevice(deviceId);
      log("warn", `自动重连已放弃：${reason}`);
      return;
    }
    reconnectAttempts.set(deviceId, attempt + 1);
    setDeviceState(deviceId, { status: "connecting", lastError: reason });
    emitDevice(deviceId);
    const timer = setTimeout(() => {
      reconnectTimers.delete(deviceId);
      if (shuttingDown) return;
      // The timer fires outside any request: an event-handler boundary, so a
      // failed retry schedules the next delay instead of rejecting.
      void connectDevice(deviceId, { retry: true })
        .catch((error: unknown) => {
          scheduleReconnect(deviceId, errorMessage(error));
        })
        .catch(() => undefined);
    }, delay);
    reconnectTimers.set(deviceId, timer);
  };

  // Liking is best-effort and must not repeat for the two entries that share
  // one PRTS assignment (normal + raid use the same copilotId).
  const ratedCopilotIds = new Set<number>();
  const rateCopilot = (copilotId: number): void => {
    if (!Number.isSafeInteger(copilotId) || copilotId <= 0 || ratedCopilotIds.has(copilotId)) return;
    ratedCopilotIds.add(copilotId);
    // Callback boundary: the queued PRTS request runs after the native callback
    // returns and failures are only logged.
    void prts.like(copilotId).catch((error: unknown) => {
      console.warn("自动点赞失败", error);
    });
  };

  /**
   * Retire the assignments a terminal copilot callback proves completed.
   *
   * A normal batch is one task, so a completed task retires every enabled entry
   * and a chain error retires only the files loaded before the failing one. SSS
   * and paradox use one task per file, so each completed task retires exactly
   * the file it carried and the queue keeps the metadata until it ends.
   */
  const applyCopilotOutcome = (run: RunState, outcome: CopilotRunOutcome, taskId: number): void => {
    const meta = run.copilot;
    if (!meta) return;
    const configId = run.taskConfigIds.get(taskId);
    const taskIndex = configId === undefined ? -1 : meta.taskIds.indexOf(configId);
    const succeeded = copilotSucceededEntries(meta.items, meta.kind, outcome, meta.lastLoaded, taskIndex);
    if (succeeded.length > 0) {
      // One row may carry both difficulties; each completed entry unchecks
      // exactly its own bit, so a normal clear keeps the pending raid run.
      const completed = new Map<string, CopilotMode[]>();
      for (const entry of succeeded) {
        const modes = completed.get(entry.item.id) ?? [];
        modes.push(entry.mode);
        completed.set(entry.item.id, modes);
      }
      void copilotSetup
        .patchItems((items) =>
          items.map((item) => {
            const modes = completed.get(item.id);
            return modes === undefined ? item : modes.reduce(unscheduleCopilotMode, item);
          }),
        )
        .then((setup) => {
          emitCopilot(setup);
        })
        .catch((error: unknown) => {
          console.warn("自动取消已完成作业的难度失败", error);
        });
      for (const entry of succeeded) rateCopilot(entry.item.copilotId);
    }
    // A normal batch has one task; sequential kinds wait for the next task
    // completion and are cleared when the queue closes.
    if (meta.kind !== "normal" && outcome === "completed") return;
    run.copilot = undefined;
  };

  const handleCallback = (item: EngineCallback): void => {
    const deviceId = item.sessionId;
    const payload = parseEngineCallback(item.details);
    bus.emit({
      _tag: "core-callback",
      sessionId: item.sessionId,
      deviceId,
      msg: item.msg,
      payload,
      raw: item.details,
      at: Date.now(),
    });

    const what = typeof payload.what === "string" ? payload.what : "";
    const details = callbackRecord(payload.details);

    // OperBox and Depot stream their recognition results through
    // SubTaskExtraInfo; every frame replaces the previous snapshot, so the Tools
    // page follows a scan in progress and keeps the final result.
    if (item.msg === 20003 && (what === "OperBoxInfo" || what === "DepotInfo")) {
      void toolData
        .apply(deviceId, what, details)
        .then((snapshot) => {
          if (snapshot !== undefined) bus.emit({ _tag: "tools-updated", deviceId, snapshot });
        })
        .catch(() => undefined);
    }

    if (item.msg === 4 && what === "Connect") {
      const waiter = connectWaiters.get(deviceId);
      if (waiter) {
        clearTimeout(waiter.timer);
        connectWaiters.delete(deviceId);
        waiter.resolve({
          ok: details.ret === true,
          ...(typeof details.error === "string" ? { message: details.error } : {}),
        });
      }
    }

    if (item.msg === 2 && what === "ConnectFailed") {
      const waiter = connectWaiters.get(deviceId);
      if (waiter) {
        clearTimeout(waiter.timer);
        connectWaiters.delete(deviceId);
        waiter.resolve({
          ok: false,
          message: typeof payload.why === "string" ? payload.why : "连接失败",
        });
      }
    }

    if ((item.msg === 2 || item.msg === 20003) && what === "ScreencapCost") {
      const min = Number(details.min);
      const avg = Number(details.avg);
      const max = Number(details.max);
      if (Number.isFinite(min) && Number.isFinite(avg) && Number.isFinite(max)) {
        setDeviceState(deviceId, { screencapCost: { min, avg, max } });
        emitDevice(deviceId);
      }
    }

    const run = runs.get(deviceId);
    if (!run) return;
    // The plugin loads the next file only after the previous battle finished, so
    // its id tells us which files a later chain error may safely retire.
    if (run.copilot?.kind === "normal" && item.msg === 20003 && what === "CopilotListLoadTaskFileSuccess") {
      const loaded = Number(details.id);
      if (Number.isInteger(loaded) && loaded >= 0) run.copilot.lastLoaded = loaded;
    }
    const action = runCallbackAction(item.msg, payload);
    if (!action) return;

    switch (action.kind) {
      case "task-started":
        run.snapshot = startTask(run.snapshot, action.taskId, Date.now());
        setDeviceState(deviceId, { status: "running" });
        emitDevice(deviceId);
        emitRun(run);
        emitEngine();
        break;
      case "task-completed":
        applyCopilotOutcome(run, "completed", action.taskId);
        run.snapshot = completeTask(run.snapshot, action.taskId, Date.now());
        emitRun(run);
        break;
      case "task-failed":
        applyCopilotOutcome(run, "failed", action.taskId);
        run.snapshot = failTask(run.snapshot, action.taskId, action.message, Date.now());
        emitRun(run);
        break;
      case "run-stopped":
        run.copilot = undefined;
        finishRun(deviceId, "stopped");
        break;
      case "queue-finished": {
        run.copilot = undefined;
        const failed = run.snapshot.tasks.some((task) => task.status === "failed");
        finishRun(deviceId, failed ? "failed" : "completed");
        notifyRunFinished(deviceId, failed);
        break;
      }
    }
  };

  const handleHostExit = (key: string, reason: string): void => {
    const host = hosts.get(key);
    if (!host) return;
    hosts.delete(key);
    const affected = [...host.devices];
    host.devices.clear();
    for (const deviceId of affected) {
      abortConnectWaiter(deviceId, reason);
      const run = runs.get(deviceId);
      if (run && (run.snapshot.status === "running" || run.snapshot.status === "preparing")) {
        // Files loaded before the crash are still proven completed for a normal
        // batch; sequential tasks were retired one by one already.
        applyCopilotOutcome(run, "failed", 0);
        finishRun(deviceId, "failed", reason);
      }
      runtime.delete(deviceId);
      setDeviceState(deviceId, { status: "error", lastError: reason });
      emitDevice(deviceId);
    }
    // `finishRun` inside the loop recomputes the engine from the hosts that are
    // left, which reports "idle" for a crash that ended a run. The crash is the
    // state the user has to see until something reconnects, so it is derived
    // last.
    engine = { ...engine, phase: "crashed", message: reason };
    bus.emit({ _tag: "engine-updated", engine });
    if (shuttingDown) return;
    bus.emit({ _tag: "toast", kind: "error", title: "MaaCore 已退出", message: reason });
    for (const deviceId of affected) {
      reconnectWanted.add(deviceId);
      scheduleReconnect(deviceId, reason);
    }
  };

  /* ---------------------------------------------------------------------- */
  /* Connect                                                                 */
  /* ---------------------------------------------------------------------- */

  const ensureActiveCore = (): CoreInfo => {
    const currentSettings = settings.get();
    const cores = registry.list();
    const ready = cores.filter((core) => core.status === "ready");
    if (ready.length === 0) throw maaxError("还没有可用的 MaaCore，请先在设置中导入或下载核心");
    const active = currentSettings.activeCoreId
      ? ready.find((core) => core.id === currentSettings.activeCoreId)
      : undefined;
    return active ?? ready[0]!;
  };

  const ensureHost = async (core: CoreInfo, server: string): Promise<HostEntry> => {
    const key = `${core.id}::${server}`;
    const existing = hosts.get(key);
    if (existing && existing.version !== "") return existing;

    if (existing) throw maaxError("核心正在启动，请稍候");

    engine = { ...engine, phase: "starting", coreId: core.id, message: "正在加载 MaaCore…" };
    bus.emit({ _tag: "engine-updated", engine });
    const userDir = join(paths.maaDir, `${safeSegment(core.id)}-${safeSegment(server)}`);
    const client = new CoreHostClient({
      coreRoot: core.root,
      userDir,
      ...(server !== "CN" ? { resourceServer: server } : {}),
      onCallbacks: (items) => {
        for (const item of items) handleCallback(item);
      },
      onLog: (level, message) => {
        log(level === "error" ? "error" : level === "warn" ? "warn" : "debug", message);
      },
      onExit: (code, reason) => handleHostExit(key, reason || `exit ${code ?? "?"}`),
    });

    const entry: HostEntry = { key, core, server, client, version: "", devices: new Set<string>() };
    hosts.set(key, entry);
    engine = { ...engine, phase: "starting", coreId: core.id, message: "正在加载 MaaCore…" };
    bus.emit({ _tag: "engine-updated", engine });

    let started: InitResult;
    try {
      started = (await client.start()) as InitResult;
    } catch (cause) {
      hosts.delete(key);
      client.kill();
      engine = { ...engine, phase: "crashed", coreId: core.id, message: String(cause) };
      bus.emit({ _tag: "engine-updated", engine });
      throw maaxError("MaaCore 启动失败", cause);
    }
    entry.version = started.version;
    await registry.markVersion(core.id, started.version);
    const cores = registry.list();
    bus.emit({ _tag: "cores-updated", cores });
    engine = computeEngine();
    bus.emit({ _tag: "engine-updated", engine });
    return entry;
  };

  const ensureSession = async (device: DeviceProfile, host: HostEntry): Promise<string> => {
    const state = runtime.get(device.id);
    const current = state?.sessionId;
    if (current !== undefined && state?.hostKey === host.key) {
      bindDevice(device.id, host);
      return current;
    }
    if (current !== undefined) {
      const old = hosts.get(state?.hostKey ?? "");
      if (old) {
        await old.client.request({ id: 0, op: "destroy-session", sessionId: current }).catch(() => undefined);
      }
    }
    const sessionId = device.id;
    await toMaax(
      host.client.request({
        id: 0,
        op: "create-session",
        sessionId,
        touchMode: settingsCache?.touchMode ?? "maatouch",
        clientType: device.clientType,
      }),
      "创建 MaaCore 会话失败",
    );
    setDeviceState(device.id, { sessionId, hostKey: host.key, engineVersion: host.version });
    bindDevice(device.id, host);
    return sessionId;
  };

  const waitForConnect = (deviceId: string): Promise<{ ok: boolean; message?: string }> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        connectWaiters.delete(deviceId);
        reject(new Error("连接超时，请检查 ADB 路径、模拟器地址和连接配置"));
      }, 60_000);
      connectWaiters.set(deviceId, {
        resolve: (result) => {
          clearTimeout(timer);
          resolve(result);
        },
        abort: (message) => {
          clearTimeout(timer);
          reject(new Error(message));
        },
        timer,
      });
    });

  const cancelConnectWaiter = (deviceId: string): void => {
    const waiter = connectWaiters.get(deviceId);
    if (!waiter) return;
    clearTimeout(waiter.timer);
    connectWaiters.delete(deviceId);
  };

  /**
   * Settle a pending connect with a failure so the in-flight connect cannot hang
   * until its timeout and report a stale result after the retry already moved on.
   */
  const abortConnectWaiter = (deviceId: string, message: string): void => {
    const waiter = connectWaiters.get(deviceId);
    if (!waiter) return;
    connectWaiters.delete(deviceId);
    waiter.abort(message);
  };

  /** The live session a run or a screenshot needs; throws the three prerequisite texts. */
  const getConnectedDevice = (deviceId: string): { host: HostEntry; sessionId: string } => {
    if (!profiles.has(deviceId)) throw maaxError("设备不存在");
    const state = runtime.get(deviceId);
    const sessionId = state?.sessionId;
    if (sessionId === undefined || state?.hostKey === undefined) throw maaxError("设备未连接");
    const host = hosts.get(state.hostKey);
    if (!host) throw maaxError("MaaCore 会话已失效，请重新连接");
    return { host, sessionId };
  };

  /**
   * The newest connect attempt owns the device state: a superseded attempt must
   * not settle the badge of its successor.
   */
  const connectGenerations = new Map<string, number>();

  /**
   * Every failure — missing core, host spawn, session create, request error, or
   * no callback at all before the timeout — must settle the `connecting` badge.
   * Leaving it set strands the UI on a connect that will never finish and keeps
   * the connect button disabled.
   */
  const settleConnectFailure = (deviceId: string, generation: number | undefined, error: unknown): void => {
    if (generation === undefined || connectGenerations.get(deviceId) !== generation) return;
    cancelConnectWaiter(deviceId);
    // An explicit disconnect during the attempt owns the state now.
    if (runtime.get(deviceId)?.status !== "connecting") return;
    const message = errorText(error);
    setDeviceState(deviceId, { status: "error", lastError: message });
    emitDevice(deviceId);
    log("warn", `连接失败：${message}`);
  };

  const connectDevice = async (deviceId: string, options?: { readonly retry?: boolean }): Promise<DeviceView> => {
    let generation: number | undefined;
    try {
      const profile = profiles.get(deviceId);
      if (!profile) throw maaxError("设备不存在");
      // A manual connect wins over pending retries; a retry keeps its counter.
      if (!options?.retry) cancelReconnect(deviceId);
      const current = runtime.get(deviceId);
      if (current?.status === "online" || current?.status === "running") {
        const live = viewFor(deviceId);
        if (live) return live;
      }
      // This attempt owns the waiter slot: settle a pending attempt instead of
      // letting it time out later and swallow this attempt's callbacks.
      abortConnectWaiter(deviceId, "连接请求已被新的连接请求取代");
      generation = (connectGenerations.get(deviceId) ?? 0) + 1;
      connectGenerations.set(deviceId, generation);
      setDeviceState(deviceId, { status: "connecting", lastError: undefined });
      emitDevice(deviceId);
      const core = ensureActiveCore();
      // An empty ADB path means "auto": packaged Windows builds do not have adb
      // on PATH, so resolve the emulator's bundled client at connect time.
      const adbPath = await resolveAdbPath(profile.adbPath || settingsCache?.adbPath || "");
      // `adb connect` has no timeout of its own, and MaaCore cannot cancel the
      // call it starts, so prove the address is reachable before asking for it.
      const probe = await toMaax(
        probeAdbConnection({ adbPath, address: profile.address }),
        "无法执行 ADB，请检查 ADB 路径",
      );
      if (!probe.ok) throw maaxError("无法连接设备", probe.message);
      const server = serverForClient(profile.clientType);
      const host = await ensureHost(core, server);
      const sessionId = await ensureSession(profile, host);
      const waiter = waitForConnect(deviceId);
      let connectResult: ConnectResult;
      try {
        connectResult = (await host.client.request({
          id: 0,
          op: "connect",
          sessionId,
          adbPath,
          address: profile.address,
          config: profile.config || settingsCache?.connectionConfig || "General",
        })) as ConnectResult;
      } catch (cause) {
        cancelConnectWaiter(deviceId);
        throw maaxError("发起连接失败", cause);
      }
      if (!connectResult || connectResult.callId <= 0) throw maaxError("连接请求被 MaaCore 拒绝");
      let result: { ok: boolean; message?: string };
      try {
        result = await waiter;
      } catch (cause) {
        throw maaxError("连接失败", cause);
      }
      if (!result.ok) throw maaxError("连接失败", result.message || "ADB 连接失败");
      const nextProfile = await workspace.markConnected(deviceId);
      profiles.set(deviceId, nextProfile);
      setDeviceState(deviceId, { status: "online", engineVersion: host.version, lastError: undefined });
      cancelReconnect(deviceId);
      emitDevice(deviceId);
      engine = computeEngine();
      bus.emit({ _tag: "engine-updated", engine });
      const view = viewFor(deviceId);
      if (!view) throw maaxError("设备状态丢失");
      return view;
    } catch (error) {
      settleConnectFailure(deviceId, generation, error);
      throw error;
    }
  };

  const disconnectDevice = async (deviceId: string): Promise<DeviceView> => {
    // An explicit disconnect must win over a pending crash retry...
    cancelReconnect(deviceId);
    // ...and over an in-flight connect, whose late success would otherwise bring
    // the device back online after the user disconnected it.
    abortConnectWaiter(deviceId, "设备已断开");
    const state = runtime.get(deviceId);
    const sessionId = state?.sessionId;
    const run = runs.get(deviceId);
    if (run && (run.snapshot.status === "running" || run.snapshot.status === "preparing")) {
      await stopRunInternal(deviceId);
    }
    if (sessionId !== undefined && state?.hostKey !== undefined) {
      const host = hosts.get(state.hostKey);
      if (host) {
        await host.client.request({ id: 0, op: "destroy-session", sessionId }).catch(() => undefined);
      }
    }
    runtime.set(deviceId, { status: "offline" });
    emitDevice(deviceId);
    detachDevice(deviceId);
    emitEngine();
    const view = viewFor(deviceId);
    if (!view) throw maaxError("设备不存在");
    return view;
  };

  const screenshotDevice = async (deviceId: string): Promise<Screenshot> => {
    const { host, sessionId } = getConnectedDevice(deviceId);
    // The host answers only once the capture callback arrives (or its 25 s
    // timeout), and the request can queue behind a session destruction, so the
    // default 30 s budget is too tight.
    const shot = (await toMaax(
      host.client.request({ id: 0, op: "screenshot", sessionId }, 60_000),
      "截图失败",
    )) as Screenshot;
    setDeviceState(deviceId, {
      resolution: { width: shot.width, height: shot.height },
    });
    emitDevice(deviceId);
    return shot;
  };

  /* ---------------------------------------------------------------------- */
  /* Runs                                                                    */
  /* ---------------------------------------------------------------------- */

  const stopRunInternal = async (deviceId: string): Promise<RunSnapshot> => {
    const run = runs.get(deviceId);
    if (!run) throw maaxError("当前没有运行中的任务");
    const { host } = getConnectedDevice(deviceId);
    if (run.hostKey !== host.key) throw maaxError("运行中的核心已经切换，请重新连接");
    await toMaax(
      host.client.request({ id: 0, op: "stop", sessionId: runtime.get(deviceId)?.sessionId ?? deviceId }),
      "停止任务失败",
    );
    const now = Date.now();
    run.copilot = undefined;
    run.snapshot = {
      ...run.snapshot,
      status: "stopped",
      endedAt: now,
      tasks: run.snapshot.tasks.map((task) =>
        task.status === "running" || task.status === "pending" ? { ...task, status: "stopped", endedAt: now } : task,
      ),
    };
    setDeviceState(deviceId, { status: "online" });
    emitDevice(deviceId);
    emitRun(run);
    emitEngine();
    recordRun(run);
    return run.snapshot;
  };

  /** Append a batch of tasks to the device's session and start it. */
  const launchTasks = async (
    deviceId: string,
    tasks: ReadonlyArray<TaskConfig>,
    planId?: string,
    copilot?: { readonly items: ReadonlyArray<CopilotItem>; readonly kind: CopilotKind },
  ): Promise<RunSnapshot> => {
    try {
      const { host, sessionId } = getConnectedDevice(deviceId);
      const runId = randomUUID();
      const startedAt = Date.now();
      const snapshot: RunSnapshot = {
        id: runId,
        deviceId,
        ...(planId === undefined ? {} : { planId }),
        status: "preparing",
        startedAt,
        tasks: tasks.map((task) => ({
          taskId: 0,
          configId: task.id,
          type: task.type,
          name: task.name || task.type,
          status: "pending",
        })),
      };
      const run: RunState = {
        snapshot,
        taskConfigIds: new Map(),
        hostKey: host.key,
        ...(copilot === undefined
          ? {}
          : {
              copilot: {
                items: copilot.items,
                kind: copilot.kind,
                taskIds: tasks.map((task) => task.id),
                lastLoaded: -1,
              },
            }),
      };
      runs.set(deviceId, run);
      emitRun(run);

      for (const task of tasks) {
        const params = buildMaaTaskParams(task, settingsCache!);
        let appended: AppendTaskResult;
        try {
          appended = (await host.client.request({
            id: 0,
            op: "append-task",
            sessionId,
            type: task.type,
            params,
          })) as AppendTaskResult;
        } catch (cause) {
          const message = cause instanceof Error ? cause.message : String(cause);
          throw maaxError(`任务「${task.name || task.type}」参数被拒绝`, message);
        }
        const { taskId } = appended;
        run.taskConfigIds.set(taskId, task.id);
        run.snapshot = {
          ...run.snapshot,
          tasks: run.snapshot.tasks.map((item) => (item.configId === task.id ? { ...item, taskId } : item)),
        };
      }

      const started = await toMaax(host.client.request({ id: 0, op: "start", sessionId }), "启动任务失败");
      const ok =
        typeof started === "object" && started !== null && "ok" in started
          ? Boolean((started as { ok: unknown }).ok)
          : true;
      if (!ok) throw maaxError("MaaCore 拒绝启动任务");
      run.snapshot = { ...run.snapshot, status: "running" };
      setDeviceState(deviceId, { status: "running" });
      emitDevice(deviceId);
      emitRun(run);
      emitEngine();
      return run.snapshot;
    } catch (error) {
      // The preparing snapshot was already broadcast. If a later step fails,
      // leaving it in the run map strands the UI on "preparing" (and offers a
      // Stop button for a run the core never accepted), so project a terminal
      // failure for every start error.
      finishRun(deviceId, "failed", errorText(error));
      throw error;
    }
  };

  const ensureDeviceIdle = (deviceId: string): void => {
    const existing = runs.get(deviceId);
    if (existing && (existing.snapshot.status === "running" || existing.snapshot.status === "preparing")) {
      throw maaxError("这个设备已经在运行任务");
    }
  };

  /** A run owns the core it was started on until it ends. */
  const runActive = (): boolean =>
    [...runs.values()].some((run) => run.snapshot.status === "preparing" || run.snapshot.status === "running");

  const startRun = async (deviceId: string, planId: string): Promise<RunSnapshot> => {
    ensureDeviceIdle(deviceId);
    const plan = workspace.getPlan(planId);
    if (!plan || plan.deviceId !== deviceId) throw maaxError("任务计划不存在");
    const tasks = plan.tasks.filter((task) => task.enabled);
    if (tasks.length === 0) throw maaxError("没有启用的任务，请至少启用一个");
    for (const task of tasks) {
      const missing = firstMissingField(task);
      if (missing) {
        const label = task.name || task.type;
        throw maaxError(`任务「${label}」缺少必备设置`, missing.zh);
      }
    }
    return await launchTasks(deviceId, tasks, planId);
  };

  /**
   * Copilot runs on demand: one assignment batch, no plan, no queue. A completed
   * or stopped run leaves the device connected and idle.
   */
  const startCopilot = async (deviceId: string, itemId?: string): Promise<RunSnapshot> => {
    ensureDeviceIdle(deviceId);
    const setup = copilotSetup.get();
    if (setup.items.length === 0) throw maaxError("请先添加作业");

    // An item override is a one-off: keep the saved batch untouched and run just
    // that file in single-file mode. It is also allowed out of a mixed batch,
    // because only the selected normal assignment is used.
    let runSetup: CopilotSetup = setup;
    let manual = false;
    if (itemId !== undefined) {
      const target = setup.items.find((item) => item.id === itemId);
      if (!target) throw maaxError("这份作业已不在列表中", "请刷新列表后重试");
      if ((target.kind ?? "normal") !== "normal") {
        throw maaxError("单作业模式只支持普通关卡作业", "保全派驻和悖论模拟请使用各自的入口");
      }
      // An explicit single run ignores the difficulty checkboxes; it is the one
      // way to re-run a retired assignment without checking it first.
      runSetup = { items: [withSingleMode(target)], options: setup.options };
      manual = true;
    } else {
      const checkedItems = setup.items.filter(copilotItemActive);
      if (checkedItems.length === 0) {
        throw maaxError("没有选中的作业", "在作业列表里勾选普通或突袭难度后再开始");
      }
      const kinds = new Set(checkedItems.map((item) => item.kind ?? "normal"));
      if (kinds.size > 1) {
        throw maaxError(
          "同一批作业不能混合普通关卡、保全派驻和悖论模拟",
          "它们从不同的游戏界面开始，请清空列表后分别运行",
        );
      }
      runSetup = { items: checkedItems.map(normalizeCopilotItem), options: setup.options };
    }
    // PRTS assignments are user content: MaaCore rejects the whole file when one
    // operator's elite requirement contradicts its own skill or module.
    // Normalise that known inconsistency before launch so the failure cannot
    // surface as the opaque "CopilotFileReadError".
    const known = await operators.knownNames();
    const repairs: string[] = [];
    for (const item of runSetup.items) {
      const repair = await toMaax(
        repairCopilotFile(item.filename, known),
        `无法读取作业文件「${item.title || item.stage || item.filename}」`,
      );
      if (repair !== null) repairs.push(...repair.fixes);
    }
    if (repairs.length > 0) {
      bus.emit({
        _tag: "toast",
        kind: "warning",
        title: "已修正作业要求",
        message: repairs.join("；"),
      });
    }

    const kind = runSetup.items[0]?.kind ?? "normal";
    const tasks = createCopilotRunTasks(runSetup, undefined, manual);
    if (tasks.length === 0) throw maaxError("没有可运行的作业");
    for (const task of tasks) {
      const missing = firstMissingField(task);
      if (missing) throw maaxError(`任务「${task.name || task.type}」缺少必备设置`, missing.zh);
    }
    return await launchTasks(deviceId, tasks, undefined, { items: runSetup.items, kind });
  };

  const stopRun = async (deviceId: string): Promise<RunSnapshot> => {
    if (!runs.has(deviceId)) throw maaxError("当前没有运行中的任务");
    return await stopRunInternal(deviceId);
  };

  /* ---------------------------------------------------------------------- */
  /* Settings and cores                                                      */
  /* ---------------------------------------------------------------------- */

  const bootstrap = (): Bootstrap => {
    const current = refreshLocalState();
    return {
      runtime: readRuntimeInfo(),
      settings: current,
      cores: registry.list(),
      devices: views(),
      plans,
      engine,
      copilot: copilotSetup.get(),
      history: history.result(),
      schedules: schedules.list(),
      tools: toolData.state(),
    } satisfies Bootstrap;
  };

  const updateSettings = async (patch: AppSettingsPatch): Promise<AppSettings> => {
    const next = await settings.update(patch);
    settingsCache = next;
    setWindowBehavior({ closeToTray: next.closeToTray, locale: next.locale });
    return next;
  };

  const addCore = async (root: string): Promise<CoreInfo> => {
    const core = await registry.addLocal(root);
    const cores = registry.list();
    bus.emit({ _tag: "cores-updated", cores });
    return core;
  };

  const removeCore = async (id: string): Promise<ReadonlyArray<CoreInfo>> => {
    const current = settings.get();
    const before = registry.list();
    // Removing the active entry is a core switch in disguise, and a run owns the
    // active core until it ends.
    const activeId = current.activeCoreId ?? before.find((core) => core.status === "ready")?.id ?? null;
    if (activeId === id && runActive()) throw maaxError("任务运行中不能移除当前内核");
    const cores = await registry.remove(id);
    if (current.activeCoreId === id) {
      await settings.update({
        activeCoreId: cores.find((core) => core.status === "ready")?.id ?? null,
      });
    }
    bus.emit({ _tag: "cores-updated", cores });
    return cores;
  };

  const refreshCores = async (): Promise<ReadonlyArray<CoreInfo>> => {
    const cores = await registry.refresh();
    bus.emit({ _tag: "cores-updated", cores });
    return cores;
  };

  /* ---------------------------------------------------------------------- */
  /* Resource updates                                                        */
  /* ---------------------------------------------------------------------- */

  const emitResourceProgress: ResourceProgress = (phase, received, total) => {
    bus.emit({ _tag: "download-progress", phase, received, total, source: "resource" });
  };

  const coreForUpdate = (coreId: string): CoreInfo => {
    const core = registry.get(coreId);
    if (!core) throw maaxError("核心不存在");
    if (core.status !== "ready") throw maaxError("这个核心尚未就绪，无法处理资源");
    return core;
  };

  /**
   * B1: replacing resource files while MaaCore has them loaded is unsafe, and the
   * app deliberately does not cut a running session. The renderer disables the
   * same actions; this is the authoritative check.
   */
  const ensureCoreIdle = (coreId: string): void => {
    const inUse = [...runtime.values()].some((state) => state.hostKey?.startsWith(`${coreId}::`) ?? false);
    if (inUse) throw maaxError("请先断开连接到这个核心的设备，再更新资源");
  };

  /**
   * Stop every host that holds this core and wait for the processes to exit.
   * Windows keeps `MaaCore.dll` locked until then, so a repair/move that renames
   * the core directory must not race the utility process shutdown.
   */
  const releaseCoreHosts = async (coreId: string): Promise<void> => {
    const waits: Array<Promise<void>> = [];
    for (const [key, promise] of stoppingHosts) {
      if (key.startsWith(`${coreId}::`)) waits.push(promise);
    }
    for (const [key, host] of hosts) {
      if (host.core.id !== coreId) continue;
      waits.push(stopHost(key));
    }
    if (waits.length > 0) emitEngine();
    await Promise.all(waits);
  };

  const afterResourceChange = async (): Promise<void> => {
    const cores = await registry.refresh();
    bus.emit({ _tag: "cores-updated", cores });
  };

  /** Announce a failed resource job; the error still reaches the caller. */
  const reportResourceFailure = (action: string, error: unknown): void => {
    bus.emit({ _tag: "download-progress", phase: "failed", received: 0, total: 0, source: "resource" });
    bus.emit({ _tag: "toast", kind: "error", title: action, message: errorMessage(error) });
  };

  const resourceStatus = async (coreId: string): Promise<ResourceStatus> => {
    const core = coreForUpdate(coreId);
    return await resourceUpdater.status(core);
  };

  const checkResourceUpdate = async (coreId: string): Promise<ResourceCheck> => {
    const core = coreForUpdate(coreId);
    return await resourceUpdater.check(core);
  };

  const updateResource = async (coreId: string): Promise<ResourceApplyResult> => {
    const core = coreForUpdate(coreId);
    ensureCoreIdle(coreId);
    await releaseCoreHosts(coreId);
    let result: ResourceApplyResult;
    try {
      result = await resourceUpdater.apply(core, emitResourceProgress);
    } catch (error) {
      reportResourceFailure("资源更新失败", error);
      throw error;
    }
    await afterResourceChange();
    bus.emit({
      _tag: "download-progress",
      phase: "done",
      received: result.bytes,
      total: result.bytes,
      source: "resource",
    });
    return result;
  };

  const rollbackResource = async (coreId: string, backupId: string): Promise<ResourceApplyResult> => {
    const core = coreForUpdate(coreId);
    ensureCoreIdle(coreId);
    await releaseCoreHosts(coreId);
    let result: ResourceApplyResult;
    try {
      result = await resourceUpdater.rollback(core, backupId, emitResourceProgress);
    } catch (error) {
      reportResourceFailure("资源回滚失败", error);
      throw error;
    }
    await afterResourceChange();
    bus.emit({ _tag: "download-progress", phase: "done", received: 0, total: 0, source: "resource" });
    return result;
  };

  /**
   * Installing a core never touches the running one; switching to it does change
   * which version the next connection uses, so a live session or an active run
   * keeps the current selection and the switch waits.
   */
  const downloadCore = async (): Promise<CoreInfo | null> => {
    const core = await installer.downloadStable();
    if (!core) return null;
    const cores = registry.list();
    bus.emit({ _tag: "cores-updated", cores });

    const currentSettings = settings.get();
    if (currentSettings.activeCoreId === core.id) return core;

    const running = runActive();
    const liveSession = [...runtime.values()].some((state) => state.sessionId !== undefined);
    if (liveSession || running) {
      bus.emit({
        _tag: "toast",
        kind: "info",
        title: "核心已安装",
        message: running ? "任务结束后可在设置中切换" : "可在设置中切换",
      });
      return core;
    }

    settingsCache = await settings.update({ activeCoreId: core.id });
    bus.emit({ _tag: "toast", kind: "success", title: "已切换到新核心", message: core.version });
    return core;
  };

  const setActiveCore = async (id: string): Promise<{ settings: AppSettings; cores: ReadonlyArray<CoreInfo> }> => {
    if (runActive()) throw maaxError("任务运行中不能切换内核");
    const cores = registry.list();
    if (!cores.some((core) => core.id === id && core.status === "ready")) throw maaxError("核心不可用");
    const next = await settings.update({ activeCoreId: id });
    bus.emit({ _tag: "cores-updated", cores });
    return { settings: next, cores };
  };

  /* ---------------------------------------------------------------------- */
  /* Devices                                                                 */
  /* ---------------------------------------------------------------------- */

  const addDevice = async (draft: DeviceDraft): Promise<DeviceView> => {
    const { device } = await workspace.addDevice(draft);
    profiles.set(device.id, device);
    plans = [...workspace.getPlans()];
    runtime.set(device.id, { status: "offline" });
    emitDevice(device.id);
    const view = viewFor(device.id);
    if (!view) throw maaxError("创建设备失败");
    return view;
  };

  const updateDevice = async (id: string, patch: Partial<DeviceDraft>): Promise<DeviceView> => {
    const profile = await workspace.updateDevice(id, patch);
    profiles.set(id, profile);
    emitDevice(id);
    const view = viewFor(id);
    if (!view) throw maaxError("设备不存在");
    return view;
  };

  const removeDevice = async (id: string): Promise<ReadonlyArray<DeviceView>> => {
    cancelReconnect(id);
    // A pending connect must not settle a device that no longer exists.
    abortConnectWaiter(id, "设备已删除");
    const existingRun = runs.get(id);
    if (existingRun && (existingRun.snapshot.status === "running" || existingRun.snapshot.status === "preparing")) {
      // A failed stop must not block the removal.
      await stopRunInternal(id).catch(() => undefined);
    }
    const state = runtime.get(id);
    const sessionId = state?.sessionId;
    if (sessionId !== undefined && state?.hostKey !== undefined) {
      const host = hosts.get(state.hostKey);
      if (host) {
        await host.client.request({ id: 0, op: "destroy-session", sessionId }).catch(() => undefined);
      }
    }
    await workspace.removeDevice(id);
    await schedules.remove(id);
    await toolData.clear(id);
    detachDevice(id);
    profiles.delete(id);
    runtime.delete(id);
    runs.delete(id);
    plans = [...workspace.getPlans()];
    bus.emit({ _tag: "schedules-updated", schedules: [...schedules.list()] });
    emitEngine();
    return views();
  };

  const savePlan = async (plan: TaskPlan): Promise<TaskPlan> => {
    const saved = await workspace.savePlan(plan);
    plans = plans.map((item) => (item.id === saved.id ? saved : item));
    emitPlans();
    return saved;
  };

  const removePlan = async (id: string): Promise<ReadonlyArray<TaskPlan>> => {
    const next = await workspace.removePlan(id);
    plans = [...next];
    const deviceIds = [...profiles.keys()];
    refreshLocalState();
    emitPlans();
    for (const deviceId of deviceIds) emitDevice(deviceId);
    return next;
  };

  /* ---------------------------------------------------------------------- */
  /* Task plans                                                              */
  /* ---------------------------------------------------------------------- */

  const uniquePlanName = (deviceId: string, base: string): string => {
    const taken = new Set(plans.filter((plan) => plan.deviceId === deviceId).map((plan) => plan.name));
    if (!taken.has(base)) return base;
    let index = 2;
    while (taken.has(`${base} ${index}`)) index += 1;
    return `${base} ${index}`;
  };

  const setActivePlan = async (deviceId: string, planId: string): Promise<DeviceView> => {
    const profile = await workspace.setActivePlan(deviceId, planId);
    profiles.set(deviceId, profile);
    emitDevice(deviceId);
    const view = viewFor(deviceId);
    if (!view) throw maaxError("设备不存在");
    return view;
  };

  const createPlan = async (deviceId: string, name: string): Promise<TaskPlan> => {
    if (!profiles.has(deviceId)) throw maaxError("设备不存在");
    const now = Date.now();
    const plan: TaskPlan = {
      id: randomUUID(),
      deviceId,
      name: uniquePlanName(deviceId, name.trim() || "计划"),
      tasks: [...createDefaultPlanTasks()],
      createdAt: now,
      updatedAt: now,
    };
    await workspace.addPlan(plan);
    plans = [...workspace.getPlans()];
    emitPlans();
    await setActivePlan(deviceId, plan.id);
    return plan;
  };

  const duplicatePlan = async (planId: string, name?: string): Promise<TaskPlan> => {
    const source = workspace.getPlan(planId);
    if (!source) throw maaxError("任务计划不存在");
    const now = Date.now();
    const copy: TaskPlan = {
      id: randomUUID(),
      deviceId: source.deviceId,
      name: uniquePlanName(source.deviceId, name?.trim() || `${source.name} copy`),
      tasks: source.tasks.map((task) => ({ ...task, id: randomUUID(), params: { ...task.params } })),
      createdAt: now,
      updatedAt: now,
    };
    await workspace.addPlan(copy);
    plans = [...workspace.getPlans()];
    emitPlans();
    return copy;
  };

  const renamePlan = async (planId: string, name: string): Promise<TaskPlan> => {
    const trimmed = name.trim();
    if (trimmed === "") throw maaxError("计划名称不能为空");
    const plan = workspace.getPlan(planId);
    if (!plan) throw maaxError("任务计划不存在");
    const saved = await workspace.savePlan({ ...plan, name: trimmed });
    plans = plans.map((item) => (item.id === saved.id ? saved : item));
    emitPlans();
    return saved;
  };

  const importPlan = async (deviceId: string): Promise<TaskPlan | null> => {
    if (!profiles.has(deviceId)) throw maaxError("设备不存在");
    const picked = await toMaax(
      openDialog({
        title: "导入任务计划",
        filters: [{ name: "JSON", extensions: ["json"] }],
        properties: ["openFile"],
      }),
      "打开文件对话框失败",
    );
    const path = picked.filePaths[0];
    if (picked.canceled || path === undefined) return null;

    const raw = await toMaax(
      readFile(path, "utf8").then((text) => JSON.parse(text) as unknown),
      "读取计划文件失败",
    );
    const imported = await decodePlanFile(raw);
    const now = Date.now();
    const plan: TaskPlan = {
      id: randomUUID(),
      deviceId,
      name: uniquePlanName(deviceId, imported.name?.trim() || basename(path, extname(path))),
      tasks: imported.tasks.map((task) => ({ ...task, id: randomUUID() })),
      createdAt: now,
      updatedAt: now,
    };
    await workspace.addPlan(plan);
    plans = [...workspace.getPlans()];
    emitPlans();
    await setActivePlan(deviceId, plan.id);
    return plan;
  };

  const exportPlan = async (planId: string): Promise<string | null> => {
    const plan = workspace.getPlan(planId);
    if (!plan) throw maaxError("任务计划不存在");
    const picked = await toMaax(
      saveDialog({
        title: "导出任务计划",
        defaultPath: planFileName(plan.name),
        filters: [{ name: "JSON", extensions: ["json"] }],
      }),
      "打开保存对话框失败",
    );
    const target = picked.filePath;
    if (picked.canceled || target === undefined) return null;
    const payload = encodePlanFile(plan);
    await toMaax(writeFile(target, JSON.stringify(payload, null, 2), "utf8"), "写入计划文件失败");
    return target;
  };

  /** Pick a battle recording for the VideoRecognition task; the core reads the path itself. */
  const pickVideoFile = async (): Promise<string | null> => {
    const picked = await toMaax(
      openDialog({
        title: "选择作战录像",
        filters: [{ name: "Video", extensions: ["mp4", "mkv", "avi", "mov", "flv", "webm"] }],
        properties: ["openFile"],
      }),
      "打开文件对话框失败",
    );
    const path = picked.filePaths[0];
    return picked.canceled || path === undefined ? null : path;
  };

  /** Import a copilot JSON into the app data directory and return its path. */
  const importCopilotFile = async (): Promise<CopilotFile | null> => {
    const picked = await toMaax(
      openDialog({
        title: "导入作业文件",
        filters: [{ name: "JSON", extensions: ["json"] }],
        properties: ["openFile"],
      }),
      "打开文件对话框失败",
    );
    const path = picked.filePaths[0];
    if (picked.canceled || path === undefined) return null;

    const text = await toMaax(readFile(path, "utf8"), "读取作业文件失败");
    try {
      JSON.parse(text);
    } catch {
      throw maaxError("作业文件不是有效的 JSON", path);
    }

    const base = basename(path, extname(path)).replace(/[^\w\u4e00-\u9fa5.-]+/gu, "-") || "copilot";
    await mkdir(paths.copilotDir, { recursive: true });
    for (let index = 1; index < 100; index += 1) {
      const name = index === 1 ? base : `${base}-${index}`;
      const target = join(paths.copilotDir, `${name}.json`);
      const exists = await readFile(target, "utf8").then(
        () => true,
        () => false,
      );
      if (exists) continue;
      await toMaax(writeFile(target, text, "utf8"), "写入作业文件失败");
      return { filename: target, name };
    }
    throw maaxError("同名作业文件过多，请先清理", paths.copilotDir);
  };

  /* ---------------------------------------------------------------------- */
  /* Component manager: repair and relocate                                  */
  /* ---------------------------------------------------------------------- */

  const reportCoreFailure = (title: string, error: unknown): void => {
    bus.emit({ _tag: "toast", kind: "error", title, message: errorMessage(error) });
  };

  const repairCore = async (id: string): Promise<ReadonlyArray<CoreInfo>> => {
    const core = registry.get(id);
    if (!core) throw maaxError("核心不存在");
    ensureCoreIdle(id);
    await releaseCoreHosts(id);
    let repaired: CoreInfo;
    try {
      repaired = await installer.repair(core);
    } catch (error) {
      reportCoreFailure("核心修复失败", error);
      throw error;
    }
    const cores = registry.list();
    bus.emit({ _tag: "cores-updated", cores });
    bus.emit({ _tag: "toast", kind: "success", title: "核心已修复", message: repaired.version });
    return cores;
  };

  const moveCore = async (id: string): Promise<ReadonlyArray<CoreInfo>> => {
    const core = registry.get(id);
    if (!core) throw maaxError("核心不存在");
    if (!core.managed) throw maaxError("只能移动由 MaaX 下载安装的核心", "导入的核心请重新选择目录");
    ensureCoreIdle(id);
    await releaseCoreHosts(id);

    const picked = await toMaax(
      openDialog({
        title: "选择新的核心存放目录",
        buttonLabel: "移动到这里",
        properties: ["openDirectory", "createDirectory"],
      }),
      "打开目录对话框失败",
    );
    const parent = picked.filePaths[0];
    if (picked.canceled || parent === undefined) return registry.list();

    const target = join(parent, basename(core.root));
    if (resolve(target) === resolve(core.root)) return registry.list();
    const exists = await stat(target).then(
      () => true,
      () => false,
    );
    if (exists) throw maaxError("目标目录已经存在", target);

    const move = async (from: string, to: string): Promise<void> => {
      try {
        await rename(from, to);
      } catch (error) {
        if (errnoCode(error) !== "EXDEV") throw error;
        await cp(from, to, { recursive: true, force: false, errorOnExist: true });
        await rm(from, { recursive: true, force: true });
      }
    };

    await toMaax(move(core.root, target), "移动核心目录失败");
    let relocated: CoreInfo;
    try {
      relocated = await registry.relocate(id, target);
    } catch (error) {
      // Put the tree back before the failure reaches the UI.
      await move(target, core.root).catch(() => undefined);
      reportCoreFailure("核心移动失败", error);
      throw error;
    }
    const cores = registry.list();
    bus.emit({ _tag: "cores-updated", cores });
    bus.emit({ _tag: "toast", kind: "success", title: "核心已移动", message: relocated.root });
    return cores;
  };

  /* ---------------------------------------------------------------------- */
  /* Tools, history and schedules                                            */
  /* ---------------------------------------------------------------------- */

  const recruitmentData = async (): Promise<RecruitmentData> => {
    const core = ensureActiveCore();
    return await toolData.recruitment(core);
  };

  const startTool = async (deviceId: string, kind: ToolKind): Promise<RunSnapshot> => {
    ensureDeviceIdle(deviceId);
    const type = kind === "operbox" ? "OperBox" : "Depot";
    const task = createTask(type);
    return await launchTasks(deviceId, [task]);
  };

  const saveSchedule = async (schedule: Schedule): Promise<ReadonlyArray<Schedule>> => {
    if (!profiles.has(schedule.deviceId)) throw maaxError("设备不存在");
    if (
      schedule.planId !== undefined &&
      !plans.some((plan) => plan.id === schedule.planId && plan.deviceId === schedule.deviceId)
    ) {
      throw maaxError("任务计划不存在");
    }
    const next = await schedules.save(schedule);
    bus.emit({ _tag: "schedules-updated", schedules: [...next] });
    return next;
  };

  const runHistory = (): RunHistory => history.result();

  const clearHistory = async (): Promise<RunHistory> => {
    const value = await history.clear();
    bus.emit({ _tag: "history-updated", history: value });
    return value;
  };

  const exportLogs = (entries: ReadonlyArray<LogEntry>): Promise<string | null> =>
    writeLogs(entries, app.getVersion(), logExportDialogs);

  const exportDiagnostics = async (entries: ReadonlyArray<LogEntry>): Promise<string | null> => {
    const snapshot: DiagnosticsSnapshot = {
      appVersion: app.getVersion(),
      generatedAt: Date.now(),
      runtime: readRuntimeInfo(),
      settings: settingsCache,
      engine,
      cores: registry.list(),
      devices: [...profiles.values()],
      plans,
      schedules: schedules.list(),
      history: history.result(),
      tools: toolData.state(),
      copilot: copilotSetup.get(),
      logs: entries,
    };
    const bundle = await writeDiagnostics(snapshot, logExportDialogs);
    if (bundle !== null) bus.emit({ _tag: "toast", kind: "success", title: "诊断包已导出", message: bundle });
    return bundle;
  };

  /**
   * The scheduler only runs while MAAX is open (tray mode keeps it alive). A due
   * schedule starts the device's plan even if the device is offline, because
   * connecting is part of the scheduled operation.
   */
  let schedulerTimer: NodeJS.Timeout | undefined;
  let schedulerStartTimer: NodeJS.Timeout | undefined;
  let schedulerBusy = false;

  const markSchedule = async (
    deviceId: string,
    at: number,
    status: NonNullable<Schedule["lastStatus"]>,
    message?: string,
  ): Promise<void> => {
    const next = await schedules.markTriggered(deviceId, at, status, message);
    bus.emit({ _tag: "schedules-updated", schedules: [...next] });
  };

  const runDueSchedules = async (): Promise<void> => {
    const list = schedules.list();
    const now = Date.now();
    for (const schedule of list) {
      if (!scheduleDue(schedule, now).due) continue;
      const device = profiles.get(schedule.deviceId);
      if (!device) {
        const next = await schedules.remove(schedule.deviceId);
        bus.emit({ _tag: "schedules-updated", schedules: [...next] });
        continue;
      }
      const plan =
        (schedule.planId === undefined ? undefined : plans.find((item) => item.id === schedule.planId)) ??
        plans.find((item) => item.id === device.activePlanId) ??
        plans.find((item) => item.deviceId === device.id);
      if (!plan) {
        await markSchedule(device.id, now, "failed", "没有可用的任务计划");
        bus.emit({ _tag: "toast", kind: "error", title: "定时任务未启动", message: device.name });
        continue;
      }

      const current = runs.get(device.id);
      if (current && (current.snapshot.status === "running" || current.snapshot.status === "preparing")) {
        await markSchedule(device.id, now, "skipped", "设备正在运行任务");
        continue;
      }
      if (runtime.get(device.id)?.status === "connecting") {
        await markSchedule(device.id, now, "skipped", "设备正在连接");
        continue;
      }

      try {
        if (!runtime.get(device.id)?.sessionId) await connectDevice(device.id);
        await startRun(device.id, plan.id);
        await markSchedule(device.id, now, "started");
        bus.emit({
          _tag: "toast",
          kind: "success",
          title: "定时任务已开始",
          message: `${device.name} · ${plan.name}`,
        });
        log("info", `定时任务已开始：${device.name} / ${plan.name}`);
      } catch (error) {
        const message = errorText(error);
        await markSchedule(device.id, now, "failed", message);
        bus.emit({ _tag: "toast", kind: "error", title: "定时任务启动失败", message });
        log("warn", `定时任务启动失败：${message}`);
      }
    }
  };

  const checkSchedules = (): void => {
    if (shuttingDown || schedulerBusy) return;
    schedulerBusy = true;
    void runDueSchedules()
      .catch((error: unknown) => console.warn("Scheduled run check failed", error))
      .finally(() => {
        schedulerBusy = false;
      });
  };

  schedulerTimer = setInterval(checkSchedules, 20_000);
  schedulerStartTimer = setTimeout(checkSchedules, 8_000);

  const shutdown = async (): Promise<void> => {
    shuttingDown = true;
    if (schedulerTimer !== undefined) clearInterval(schedulerTimer);
    if (schedulerStartTimer !== undefined) clearTimeout(schedulerStartTimer);
    for (const deviceId of reconnectTimers.keys()) cancelReconnect(deviceId);
    for (const host of hosts.values()) {
      await host.client.stop().catch(() => undefined);
    }
    hosts.clear();
    await Promise.all(stoppingHosts.values());
    // MaaCore starts the ADB daemon and leaves it running: it outlives the app
    // and keeps holding its port (and the fds it inherited). Stop the one this
    // app started now that no host is using it.
    await releaseAdbServer();
  };

  const api: ApplicationApi = {
    bootstrap,
    getDevices: views,
    getPlans: () => plans,
    updateSettings,
    addCore,
    removeCore,
    refreshCores,
    downloadCore,
    checkCoreUpdate: installer.checkUpdate,
    repairCore,
    moveCore,
    setActiveCore,
    discoverDevices: (adbPath) => discoverAdbDevices({ adbPath }),
    addDevice,
    updateDevice,
    removeDevice,
    connectDevice,
    disconnectDevice,
    screenshotDevice,
    stageCatalog: stages.catalog,
    savePlan,
    removePlan,
    createPlan,
    duplicatePlan,
    renamePlan,
    importPlan,
    exportPlan,
    setActivePlan,
    importCopilotFile,
    pickVideoFile,
    resolveCopilot: prts.resolve,
    readCopilotDetail: prts.detail,
    searchCopilot: prts.search,
    copilotSetSearch: prts.setSearch,
    copilotSetItems: prts.setItems,
    copilotLevels: prts.levels,
    copilotOperators: operators.search,
    roguelikeOperators: operators.roguelike,
    operatorAvatars: operators.avatars,
    updateCopilotOptions: async (patch) => {
      const setup = await copilotSetup.updateOptions(patch);
      emitCopilot(setup);
      return setup;
    },
    setCopilotItems: async (items) => {
      const setup = await copilotSetup.setItems(items);
      emitCopilot(setup);
      return setup;
    },
    startCopilot,
    startRun,
    stopRun,
    runHistory,
    clearHistory,
    saveSchedule,
    recruitmentData,
    startTool,
    exportLogs,
    exportDiagnostics,
    resourceStatus,
    checkResourceUpdate,
    updateResource,
    rollbackResource,
    shutdown,
  };
  return api;
};
