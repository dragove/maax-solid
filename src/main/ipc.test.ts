import { Effect, Layer, ManagedRuntime } from "effect";
import type { BrowserWindow } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import { COMMANDS, IPC_CHANNELS, WINDOW_ACTIONS } from "../shared/ipc";
import {
  DEFAULT_COPILOT_SETUP,
  DEFAULT_ENGINE_INFO,
  DEFAULT_SETTINGS,
  type Bootstrap,
  type CoreInfo,
  type CoreReleaseCheck,
  type CopilotDetail,
  type CopilotItem,
  type CopilotLevel,
  type CopilotResolveResult,
  type CopilotSearchItem,
  type CopilotSet,
  type DeviceDiscovery,
  type DeviceDraft,
  type DeviceView,
  type LogEntry,
  type MaaxEvent,
  type OperatorEntry,
  type RecruitmentData,
  type ResourceApplyResult,
  type ResourceCheck,
  type ResourceStatus,
  type RunHistory,
  type RunSnapshot,
  type Schedule,
  type Screenshot,
  type StageCatalog,
  type TaskPlan,
} from "../shared/schemas";
import { EventBus, type EventListener } from "./events";
import { maaxError } from "./errors";
import { registerIpcHandlers } from "./ipc";
import { Application, type ApplicationApi } from "./services/application";

/** Electron is the only boundary here: everything below it is the real handler. */
const fake = vi.hoisted(() => ({
  handled: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  sent: new Map<string, (event: unknown, ...args: unknown[]) => void>(),
  appListeners: new Map<string, Array<(event: unknown, ...args: unknown[]) => void>>(),
  dialogCalls: [] as unknown[][],
  dialogResult: { canceled: false, filePaths: ["/cores/imported"] } as { canceled: boolean; filePaths: string[] },
  windows: [] as unknown[],
}));

vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown): void => {
      fake.handled.set(channel, handler);
    },
    on: (channel: string, listener: (event: unknown, ...args: unknown[]) => void): void => {
      fake.sent.set(channel, listener);
    },
  },
  app: {
    on: (event: string, listener: (event: unknown, ...args: unknown[]) => void): void => {
      const listeners = fake.appListeners.get(event) ?? [];
      listeners.push(listener);
      fake.appListeners.set(event, listeners);
    },
    getVersion: (): string => "0.0.0-test",
    getName: (): string => "Maax",
    getLocale: (): string => "zh-CN",
    getPath: (): string => "/tmp/maax-test",
    isPackaged: false,
    whenReady: (): Promise<void> => Promise.resolve(),
  },
  BrowserWindow: {
    getAllWindows: (): unknown[] => fake.windows,
    getFocusedWindow: (): null => null,
  },
  dialog: {
    showOpenDialog: (...args: unknown[]): Promise<{ canceled: boolean; filePaths: string[] }> => {
      fake.dialogCalls.push(args);
      return Promise.resolve(fake.dialogResult);
    },
  },
  Notification: { isSupported: (): boolean => false },
  nativeImage: { createFromBuffer: (): object => ({}) },
  utilityProcess: {
    fork: (): never => {
      throw new Error("utilityProcess is not available in tests");
    },
  },
}));

const CORE: CoreInfo = {
  id: "core-1",
  label: "MaaCore",
  version: "5.0.0",
  channel: "stable",
  source: "download",
  root: "/cores/core-1",
  libPath: "/cores/core-1/libMaaCore.so",
  resourcePath: "/cores/core-1/resource",
  managed: true,
  status: "ready",
};

const PLAN: TaskPlan = {
  id: "plan-1",
  deviceId: "device-1",
  name: "日常",
  tasks: [{ id: "task-1", type: "Fight", enabled: true, name: "作战", params: {}, createdAt: 1 }],
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
};

const DEVICE: DeviceView = {
  profile: {
    id: "device-1",
    name: "MuMu",
    address: "127.0.0.1:7555",
    adbPath: "",
    config: "General",
    clientType: "Official",
    remark: "",
    createdAt: 1_700_000_000_000,
  },
  status: "offline",
};

const DRAFT: DeviceDraft = {
  name: "MuMu",
  address: "127.0.0.1:7555",
  adbPath: "",
  config: "General",
  clientType: "Official",
  remark: "",
};

const SCHEDULE: Schedule = {
  deviceId: "device-1",
  planId: "plan-1",
  enabled: true,
  time: "04:00",
  weekdays: [1, 2, 3, 4, 5, 6, 0],
};

const LOG_ENTRY: LogEntry = { at: 1_700_000_000_000, level: "info", message: "已连接设备" };

const COPILOT_ITEM: CopilotItem = {
  id: "item-1",
  copilotId: 42,
  filename: "/tmp/42.json",
  stage: "1-7",
  title: "1-7 挂机",
  modes: { normal: true, raid: false },
};

const SEARCH_ITEM: CopilotSearchItem = {
  id: 42,
  title: "1-7 挂机",
  details: "",
  stage: "1-7",
  stageCode: "1-7",
  difficulty: 1,
  operators: [],
  groups: [],
  uploader: "某攻略组",
  uploaderId: "u-1",
  views: 100,
  hotScore: 1.5,
  ratingLevel: 3,
  minimumRequired: "5.0.0",
};

const COPILOT_SET: CopilotSet = {
  id: 7,
  name: "开荒合集",
  description: "",
  creator: "某攻略组",
  creatorId: "u-1",
  copilotIds: [42],
  createTime: "2024-01-02",
  updateTime: "2024-01-03",
};

const COPILOT_DETAIL: CopilotDetail = {
  details: "任意说明",
  operators: [],
  groups: [],
  minimumRequired: "5.0.0",
};

const OPERATOR: OperatorEntry = {
  id: "char_002_amiya",
  name: "阿米娅",
  nameEn: "Amiya",
  rarity: 5,
  profession: "CASTER",
};

const LEVEL: CopilotLevel = { stageId: "main_01-07", code: "1-7", name: "坍塌", category: "main" };

const RUN: RunSnapshot = {
  id: "run-1",
  deviceId: "device-1",
  planId: "plan-1",
  status: "running",
  startedAt: 1_700_000_000_000,
  tasks: [{ taskId: 1, configId: "task-1", type: "Fight", name: "作战", status: "running" }],
};

const HISTORY: RunHistory = {
  entries: [],
  stats: {
    total: 2,
    completed: 1,
    failed: 1,
    stopped: 0,
    today: 1,
    totalDurationMs: 60_000,
    byDay: [{ date: "2024-01-02", total: 2, completed: 1, failed: 1 }],
    byTask: [{ type: "Fight", total: 2, completed: 1, failed: 1 }],
  },
};

const DISCOVERY: DeviceDiscovery = {
  adbPath: "",
  devices: [{ serial: "127.0.0.1:7555", state: "device", name: "MuMu", emulator: "mumu", config: "General" }],
};

const SCREENSHOT: Screenshot = { png: new Uint8Array([1, 2, 3]), width: 1280, height: 720, durationMs: 30 };

const STAGE_CATALOG: StageCatalog = {
  entries: [{ value: "1-7", label: "1-7", group: "main", groupLabel: "主线" }],
  updatedAt: 1_700_000_000_000,
};

const CORE_RELEASE: CoreReleaseCheck = { current: "5.0.0", latest: "5.1.0", available: true };

const RESOURCE_STATUS: ResourceStatus = {
  coreId: "core-1",
  stamp: "2024-01-02",
  backups: [{ id: "backup-1", stamp: "2024-01-01", createdAt: 1_700_000_000_000, files: 10, bytes: 1024 }],
};

const RESOURCE_CHECK: ResourceCheck = { coreId: "core-1", local: "a", remote: "b", available: true };

const RESOURCE_APPLY: ResourceApplyResult = { coreId: "core-1", stamp: "2024-01-02", files: 10, bytes: 1024 };

const RECRUITMENT: RecruitmentData = {
  coreId: "core-1",
  tags: [{ name: "远程位", nameEn: "Ranged" }],
  operators: [],
  updatedAt: 1_700_000_000_000,
};

const RESOLVE: CopilotResolveResult = { kind: "single", title: "1-7 挂机", items: [COPILOT_ITEM] };

const BOOTSTRAP: Bootstrap = {
  runtime: {
    app: { name: "Maax", version: "0.2.2", packaged: false, locale: "zh-CN" },
    versions: { electron: "45.3.4", chromium: "142", node: "26", v8: "14" },
    system: {
      platform: "linux",
      arch: "x64",
      release: "6.12",
      cpuCount: 8,
      totalMemoryBytes: 1024,
      timezone: "Asia/Shanghai",
    },
    security: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  },
  settings: DEFAULT_SETTINGS,
  cores: [CORE],
  devices: [DEVICE],
  plans: [PLAN],
  engine: DEFAULT_ENGINE_INFO,
  copilot: DEFAULT_COPILOT_SETUP,
  history: HISTORY,
  schedules: [SCHEDULE],
  tools: {},
};

interface FakeCall {
  readonly method: string;
  readonly args: ReadonlyArray<unknown>;
}

const calls: FakeCall[] = [];

const record = (method: string, args: ReadonlyArray<unknown>): void => {
  calls.push({ method, args });
};

/** A callable service member; records the arguments the IPC layer handed over. */
const method =
  <A>(name: string, value: A): ((...args: unknown[]) => Effect.Effect<A>) =>
  (...args) =>
    Effect.sync(() => {
      record(name, args);
      return value;
    });

/** A value-shaped service member such as bootstrap or runHistory. */
const property = <A>(name: string, value: A): Effect.Effect<A> =>
  Effect.sync(() => {
    record(name, []);
    return value;
  });

const makeApp = (overrides: Partial<ApplicationApi> = {}): ApplicationApi => ({
  bootstrap: property("bootstrap", BOOTSTRAP),
  getDevices: property("getDevices", [DEVICE]),
  getPlans: property("getPlans", [PLAN]),
  updateSettings: method("updateSettings", DEFAULT_SETTINGS),
  addCore: method("addCore", CORE),
  removeCore: method("removeCore", [CORE]),
  refreshCores: property("refreshCores", [CORE]),
  downloadCore: property("downloadCore", CORE),
  checkCoreUpdate: property("checkCoreUpdate", CORE_RELEASE),
  repairCore: method("repairCore", [CORE]),
  moveCore: method("moveCore", [CORE]),
  setActiveCore: method("setActiveCore", { settings: DEFAULT_SETTINGS, cores: [CORE] }),
  discoverDevices: method("discoverDevices", DISCOVERY),
  addDevice: method("addDevice", DEVICE),
  updateDevice: method("updateDevice", DEVICE),
  removeDevice: method("removeDevice", [DEVICE]),
  connectDevice: method("connectDevice", DEVICE),
  disconnectDevice: method("disconnectDevice", DEVICE),
  screenshotDevice: method("screenshotDevice", SCREENSHOT),
  stageCatalog: property("stageCatalog", STAGE_CATALOG),
  savePlan: method("savePlan", PLAN),
  removePlan: method("removePlan", [PLAN]),
  createPlan: method("createPlan", PLAN),
  duplicatePlan: method("duplicatePlan", PLAN),
  renamePlan: method("renamePlan", PLAN),
  importPlan: method("importPlan", PLAN),
  exportPlan: method("exportPlan", "/tmp/plan.json"),
  setActivePlan: method("setActivePlan", DEVICE),
  importCopilotFile: property("importCopilotFile", { filename: "42.json", name: "1-7 挂机" }),
  pickVideoFile: property("pickVideoFile", "/tmp/video.mp4"),
  resolveCopilot: method("resolveCopilot", RESOLVE),
  readCopilotDetail: method("readCopilotDetail", COPILOT_DETAIL),
  searchCopilot: method("searchCopilot", { page: 1, total: 1, hasNext: false, items: [SEARCH_ITEM] }),
  copilotSetSearch: method("copilotSetSearch", { total: 1, hasNext: false, items: [COPILOT_SET] }),
  copilotSetItems: method("copilotSetItems", [SEARCH_ITEM]),
  copilotLevels: method("copilotLevels", [LEVEL]),
  copilotOperators: method("copilotOperators", [OPERATOR]),
  roguelikeOperators: method("roguelikeOperators", [{ ...OPERATOR, recommended: true }]),
  operatorAvatars: method("operatorAvatars", [{ id: "char_002_amiya", dataUrl: "data:image/png;base64,AA==" }]),
  updateCopilotOptions: method("updateCopilotOptions", DEFAULT_COPILOT_SETUP),
  setCopilotItems: method("setCopilotItems", DEFAULT_COPILOT_SETUP),
  startCopilot: method("startCopilot", RUN),
  startRun: method("startRun", RUN),
  stopRun: method("stopRun", RUN),
  runHistory: property("runHistory", HISTORY),
  clearHistory: property("clearHistory", HISTORY),
  saveSchedule: method("saveSchedule", [SCHEDULE]),
  recruitmentData: property("recruitmentData", RECRUITMENT),
  startTool: method("startTool", RUN),
  exportLogs: method("exportLogs", "/tmp/logs.txt"),
  exportDiagnostics: method("exportDiagnostics", "/tmp/diagnostics.zip"),
  resourceStatus: method("resourceStatus", RESOURCE_STATUS),
  checkResourceUpdate: method("checkResourceUpdate", RESOURCE_CHECK),
  updateResource: method("updateResource", RESOURCE_APPLY),
  rollbackResource: method("rollbackResource", RESOURCE_APPLY),
  shutdown: property("shutdown", undefined),
  ...overrides,
});

type AppRuntime = ManagedRuntime.ManagedRuntime<Application | EventBus, never>;

interface Harness {
  readonly invoke: (command: string, payload?: unknown) => Promise<unknown>;
  readonly sendWindowAction: (action: unknown) => void;
  readonly queryWindow: (action: unknown) => Promise<unknown>;
  readonly setWindow: (window: FakeWindow | null) => void;
  readonly emit: (event: MaaxEvent) => void;
}

const makeWindow = (initial: { maximized?: boolean; destroyed?: boolean } = {}) => {
  const state = { maximized: initial.maximized ?? false, destroyed: initial.destroyed ?? false };
  const frameCalls: string[] = [];
  const listeners = new Map<string, Array<() => void>>();
  const send = vi.fn();
  return {
    state,
    frameCalls,
    send,
    minimize: (): void => void frameCalls.push("minimize"),
    maximize: (): void => {
      frameCalls.push("maximize");
      state.maximized = true;
    },
    unmaximize: (): void => {
      frameCalls.push("unmaximize");
      state.maximized = false;
    },
    close: (): void => void frameCalls.push("close"),
    isMaximized: (): boolean => state.maximized,
    isDestroyed: (): boolean => state.destroyed,
    webContents: { send },
    on: (event: string, listener: () => void): void => {
      const registeredListeners = listeners.get(event) ?? [];
      registeredListeners.push(listener);
      listeners.set(event, registeredListeners);
    },
    fire: (event: string): void => {
      for (const listener of listeners.get(event) ?? []) listener();
    },
  };
};

type FakeWindow = ReturnType<typeof makeWindow>;

const registered = <T>(map: Map<string, T>, channel: string): T => {
  const handler = map.get(channel);
  if (!handler) throw new Error("No handler registered for " + channel);
  return handler;
};

const runtimes: AppRuntime[] = [];

/**
 * The one Effect-aware helper in this file: it builds the service graph the IPC
 * layer is registered against. After the rewrite it returns the plain app object.
 */
const harness = async (api: ApplicationApi = makeApp()): Promise<Harness> => {
  let mainWindow: FakeWindow | null = null;
  const listeners = new Set<EventListener>();
  let markSubscribed: () => void = () => {};
  const subscribed = new Promise<void>((resolve) => {
    markSubscribed = () => resolve();
  });
  const bus = {
    emit: (event: MaaxEvent): void => {
      for (const listener of listeners) listener(event);
    },
    on: (listener: EventListener): (() => void) => {
      listeners.add(listener);
      markSubscribed();
      return () => void listeners.delete(listener);
    },
  };

  const runtime = ManagedRuntime.make(Layer.merge(Layer.succeed(Application, api), Layer.succeed(EventBus, bus)));
  runtimes.push(runtime);
  registerIpcHandlers(runtime, () => mainWindow as unknown as BrowserWindow | null);
  // Registration subscribes the event bus through the runtime; wait for it so a
  // test cannot emit before the forwarder exists.
  await subscribed;

  const commandHandler = registered(fake.handled, IPC_CHANNELS.command);
  const windowHandler = registered(fake.handled, IPC_CHANNELS.window);
  const windowListener = registered(fake.sent, IPC_CHANNELS.window);

  return {
    invoke: async (command, payload) => commandHandler({}, command, payload),
    sendWindowAction: (action) => windowListener({}, action),
    queryWindow: async (action) => windowHandler({}, action),
    setWindow: (window) => {
      mainWindow = window;
    },
    emit: (event) => bus.emit(event),
  };
};

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()));
  calls.length = 0;
  fake.handled.clear();
  fake.sent.clear();
  fake.appListeners.clear();
  fake.dialogCalls.length = 0;
  fake.dialogResult.canceled = false;
  fake.dialogResult.filePaths = ["/cores/imported"];
  fake.windows.length = 0;
  vi.restoreAllMocks();
});

type Route = [command: string, payload: unknown, method: string];

/** One row per contract command; the coverage test below keeps it exhaustive. */
const ROUTES: Route[] = [
  [COMMANDS.bootstrap, undefined, "bootstrap"],
  [COMMANDS.updateSettings, { theme: "light" }, "updateSettings"],
  [COMMANDS.pickAndAddCore, undefined, "addCore"],
  [COMMANDS.addCore, { root: "/cores/new" }, "addCore"],
  [COMMANDS.setActiveCore, { coreId: "core-1" }, "setActiveCore"],
  [COMMANDS.removeCore, { coreId: "core-1" }, "removeCore"],
  [COMMANDS.refreshCores, undefined, "refreshCores"],
  [COMMANDS.downloadCore, undefined, "downloadCore"],
  [COMMANDS.checkCoreUpdate, undefined, "checkCoreUpdate"],
  [COMMANDS.repairCore, { coreId: "core-1" }, "repairCore"],
  [COMMANDS.moveCore, { coreId: "core-1" }, "moveCore"],
  [COMMANDS.resourceStatus, { coreId: "core-1" }, "resourceStatus"],
  [COMMANDS.checkResourceUpdate, { coreId: "core-1" }, "checkResourceUpdate"],
  [COMMANDS.updateResource, { coreId: "core-1" }, "updateResource"],
  [COMMANDS.rollbackResource, { coreId: "core-1", backupId: "backup-1" }, "rollbackResource"],
  [COMMANDS.stageCatalog, undefined, "stageCatalog"],
  [COMMANDS.discoverDevices, { adbPath: "/usr/bin/adb" }, "discoverDevices"],
  [COMMANDS.addDevice, DRAFT, "addDevice"],
  [COMMANDS.updateDevice, { id: "device-1", patch: { name: "新名字" } }, "updateDevice"],
  [COMMANDS.removeDevice, { id: "device-1" }, "removeDevice"],
  [COMMANDS.connectDevice, { id: "device-1" }, "connectDevice"],
  [COMMANDS.disconnectDevice, { id: "device-1" }, "disconnectDevice"],
  [COMMANDS.screenshotDevice, { id: "device-1" }, "screenshotDevice"],
  [COMMANDS.savePlan, { plan: PLAN }, "savePlan"],
  [COMMANDS.removePlan, { id: "plan-1" }, "removePlan"],
  [COMMANDS.createPlan, { deviceId: "device-1", name: "新计划" }, "createPlan"],
  [COMMANDS.duplicatePlan, { planId: "plan-1" }, "duplicatePlan"],
  [COMMANDS.renamePlan, { planId: "plan-1", name: "新名字" }, "renamePlan"],
  [COMMANDS.importPlan, { deviceId: "device-1" }, "importPlan"],
  [COMMANDS.exportPlan, { planId: "plan-1" }, "exportPlan"],
  [COMMANDS.setActivePlan, { deviceId: "device-1", planId: "plan-1" }, "setActivePlan"],
  [COMMANDS.importCopilot, undefined, "importCopilotFile"],
  [COMMANDS.pickVideo, undefined, "pickVideoFile"],
  [COMMANDS.resolveCopilot, { input: "https://prts.plus/copilot/42" }, "resolveCopilot"],
  [COMMANDS.readCopilotDetail, { filename: "42.json" }, "readCopilotDetail"],
  [COMMANDS.searchCopilot, { page: 1 }, "searchCopilot"],
  [COMMANDS.searchCopilotSets, { keyword: "开荒" }, "copilotSetSearch"],
  [COMMANDS.copilotSetItems, { ids: [1, 2, 3] }, "copilotSetItems"],
  [COMMANDS.searchCopilotLevels, { query: "1-7" }, "copilotLevels"],
  [COMMANDS.searchOperators, { query: "阿米娅" }, "copilotOperators"],
  [COMMANDS.roguelikeOperators, { theme: "萨米" }, "roguelikeOperators"],
  [COMMANDS.operatorAvatars, { ids: ["char_002_amiya"] }, "operatorAvatars"],
  [COMMANDS.updateCopilotOptions, { loopTimes: 2 }, "updateCopilotOptions"],
  [COMMANDS.setCopilotItems, { items: [COPILOT_ITEM] }, "setCopilotItems"],
  [COMMANDS.startCopilot, { deviceId: "device-1" }, "startCopilot"],
  [COMMANDS.startRun, { deviceId: "device-1", planId: "plan-1" }, "startRun"],
  [COMMANDS.stopRun, { deviceId: "device-1" }, "stopRun"],
  [COMMANDS.runHistory, undefined, "runHistory"],
  [COMMANDS.clearHistory, undefined, "clearHistory"],
  [COMMANDS.saveSchedule, { schedule: SCHEDULE }, "saveSchedule"],
  [COMMANDS.recruitmentData, undefined, "recruitmentData"],
  [COMMANDS.startTool, { deviceId: "device-1", kind: "depot" }, "startTool"],
  [COMMANDS.exportLogs, { entries: [LOG_ENTRY] }, "exportLogs"],
  [COMMANDS.exportDiagnostics, { entries: [LOG_ENTRY] }, "exportDiagnostics"],
];

describe("command routing", () => {
  it("covers every command in the contract", () => {
    expect(ROUTES.map(([command]) => command).sort()).toEqual(Object.values(COMMANDS).sort());
  });

  it.each(ROUTES)("routes %s to its application method", async (command, payload, expected) => {
    const h = await harness();
    const result = await h.invoke(command, payload);
    expect(result).toMatchObject({ ok: true });
    expect(calls.map((call) => call.method)).toEqual([expected]);
  });

  it("answers an unregistered command instead of falling through silently", async () => {
    const h = await harness();
    expect(await h.invoke("app.bootstrapp", undefined)).toStrictEqual({
      ok: false,
      error: { tag: "UnknownCommand", message: "Unknown command: app.bootstrapp" },
    });
    expect(calls).toEqual([]);
  });
});

type BadPayload = [command: string, payload: unknown, message: RegExp];

const BAD_PAYLOADS: BadPayload[] = [
  [COMMANDS.addCore, { root: "" }, /^root must be non-empty$/],
  [COMMANDS.addCore, {}, /^root must be a string/],
  [COMMANDS.updateSettings, undefined, /^must be an object$/],
  [COMMANDS.updateSettings, { theme: "sepia" }, /^theme must be "dark", "light", "system" or undefined$/],
  [COMMANDS.startRun, { deviceId: "device-1" }, /^planId must be a string/],
  [COMMANDS.copilotSetItems, { ids: Array.from({ length: 1001 }, (_, index) => index) }, /^ids must be at most 1000/],
];

describe("payload validation", () => {
  it.each(BAD_PAYLOADS)(
    "rejects an invalid %s payload before the application runs",
    async (command, payload, message) => {
      const h = await harness();
      await expect(h.invoke(command, payload)).rejects.toThrow(message);
      expect(calls).toEqual([]);
    },
  );

  it("ignores unknown payload keys instead of rejecting them", async () => {
    const h = await harness();
    const result = await h.invoke(COMMANDS.updateSettings, { theme: "light", minimizeToTray: true });
    expect(result).toMatchObject({ ok: true });
    expect(calls).toEqual([{ method: "updateSettings", args: [{ theme: "light" }] }]);
  });
});

describe("envelope", () => {
  it("wraps a successful result as { ok: true, value }", async () => {
    const h = await harness();
    expect(await h.invoke(COMMANDS.updateSettings, { theme: "light" })).toStrictEqual({
      ok: true,
      value: DEFAULT_SETTINGS,
    });
  });

  it("wraps an application failure as { ok: false, error: { tag, message, detail } }", async () => {
    const h = await harness(
      makeApp({
        addCore: () => Effect.fail(maaxError("导入 MaaCore 失败", new Error("ENOENT: no such file or directory"))),
      }),
    );
    expect(await h.invoke(COMMANDS.addCore, { root: "/cores/missing" })).toStrictEqual({
      ok: false,
      error: { tag: "MaaxError", message: "导入 MaaCore 失败", detail: "ENOENT: no such file or directory" },
    });
  });

  it("turns an unexpected throw into the same error envelope", async () => {
    const h = await harness(
      makeApp({
        bootstrap: Effect.sync(() => {
          throw new Error("Cannot read properties of undefined");
        }),
      }),
    );
    const result = (await h.invoke(COMMANDS.bootstrap, undefined)) as { ok: boolean; error: Record<string, unknown> };
    expect(result.ok).toBe(false);
    expect(result.error.tag).toBe("Error");
    expect(result.error.message).toBe("Cannot read properties of undefined");
    expect(result.error.detail).toContain("Cannot read properties of undefined");
  });
});

describe("pickAndAddCore", () => {
  it("returns a null value and never touches the application when the dialog is cancelled", async () => {
    fake.dialogResult.canceled = true;
    const h = await harness();
    expect(await h.invoke(COMMANDS.pickAndAddCore, undefined)).toStrictEqual({ ok: true, value: null });
    expect(calls).toEqual([]);
  });

  it("adds the picked directory", async () => {
    const h = await harness();
    expect(await h.invoke(COMMANDS.pickAndAddCore, undefined)).toMatchObject({ ok: true, value: CORE });
    expect(calls).toEqual([{ method: "addCore", args: ["/cores/imported"] }]);
  });

  it("attaches the main window to the dialog and asks for a directory", async () => {
    const h = await harness();
    const window = makeWindow();
    h.setWindow(window);
    await h.invoke(COMMANDS.pickAndAddCore, undefined);
    const [target, options] = fake.dialogCalls[0] ?? [];
    expect(target).toBe(window);
    expect(options).toMatchObject({ title: "选择 MaaCore 目录", buttonLabel: "导入", properties: ["openDirectory"] });
  });

  it("opens the dialog without a parent window when none exists", async () => {
    const h = await harness();
    await h.invoke(COMMANDS.pickAndAddCore, undefined);
    expect(fake.dialogCalls[0]).toHaveLength(1);
  });
});

type Forwarded = [command: string, payload: unknown, args: ReadonlyArray<unknown>];

const FORWARDED: Forwarded[] = [
  [COMMANDS.addCore, { root: "/cores/new" }, ["/cores/new"]],
  [COMMANDS.updateDevice, { id: "device-1", patch: { name: "新名字" } }, ["device-1", { name: "新名字" }]],
  [COMMANDS.discoverDevices, {}, [""]],
  [COMMANDS.discoverDevices, { adbPath: "/usr/bin/adb" }, ["/usr/bin/adb"]],
  [COMMANDS.copilotSetItems, { ids: [1, 2, 3] }, [[1, 2, 3]]],
  [COMMANDS.saveSchedule, { schedule: SCHEDULE }, [SCHEDULE]],
  [COMMANDS.startRun, { deviceId: "device-1", planId: "plan-1" }, ["device-1", "plan-1"]],
  [COMMANDS.pickAndAddCore, undefined, ["/cores/imported"]],
  [COMMANDS.startCopilot, { deviceId: "device-1", itemId: "item-1" }, ["device-1", "item-1"]],
  [COMMANDS.exportLogs, { entries: [LOG_ENTRY] }, [[LOG_ENTRY]]],
];

describe("payload forwarding", () => {
  it.each(FORWARDED)("passes the decoded %s payload to the application", async (command, payload, expected) => {
    const h = await harness();
    await h.invoke(command, payload);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toStrictEqual(expected);
  });
});

describe("window actions", () => {
  it("routes frame actions to the main window", async () => {
    const h = await harness();
    const window = makeWindow();
    h.setWindow(window);
    h.sendWindowAction(WINDOW_ACTIONS.minimize);
    h.sendWindowAction(WINDOW_ACTIONS.close);
    h.sendWindowAction(WINDOW_ACTIONS.toggleMaximize);
    h.sendWindowAction(WINDOW_ACTIONS.toggleMaximize);
    expect(window.frameCalls).toEqual(["minimize", "close", "maximize", "unmaximize"]);
  });

  it("ignores unknown frame actions", async () => {
    const h = await harness();
    const window = makeWindow();
    h.setWindow(window);
    h.sendWindowAction("destroy");
    h.sendWindowAction(undefined);
    expect(window.frameCalls).toEqual([]);
  });

  it("ignores frame actions without a window", async () => {
    const h = await harness();
    expect(() => h.sendWindowAction(WINDOW_ACTIONS.minimize)).not.toThrow();
  });

  it("answers is-maximized with the live window state and false otherwise", async () => {
    const h = await harness();
    h.setWindow(makeWindow({ maximized: true }));
    await expect(h.queryWindow(WINDOW_ACTIONS.isMaximized)).resolves.toBe(true);
    await expect(h.queryWindow(WINDOW_ACTIONS.minimize)).resolves.toBe(false);
    h.setWindow(null);
    await expect(h.queryWindow(WINDOW_ACTIONS.isMaximized)).resolves.toBe(false);
  });

  it("pushes the maximized state when a window toggles", async () => {
    await harness();
    const created = makeWindow();
    const createdListener = fake.appListeners.get("browser-window-created")?.[0];
    expect(createdListener).toBeDefined();
    createdListener?.({}, created);

    created.maximize();
    created.fire("maximize");
    expect(created.send).toHaveBeenLastCalledWith(IPC_CHANNELS.windowState, true);

    created.unmaximize();
    created.fire("unmaximize");
    expect(created.send).toHaveBeenLastCalledWith(IPC_CHANNELS.windowState, false);

    created.state.destroyed = true;
    created.fire("maximize");
    expect(created.send).toHaveBeenCalledTimes(2);
  });
});

describe("event forwarding", () => {
  it("forwards application events to every live window", async () => {
    const h = await harness();
    const live = makeWindow();
    const gone = makeWindow({ destroyed: true });
    fake.windows.push(live, gone);
    const event: MaaxEvent = { _tag: "log", level: "warn", message: "设备离线", at: 1_700_000_000_000 };

    h.emit(event);

    expect(live.webContents.send).toHaveBeenCalledWith(IPC_CHANNELS.event, event);
    expect(gone.webContents.send).not.toHaveBeenCalled();
  });
});
