import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COMMANDS, type CommandName } from "../../../shared/ipc";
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
  type DeviceView,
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
} from "../../../shared/schemas";
import {
  DesktopBridge,
  DesktopBridgeLive,
  bootstrap as bootstrapCommand,
  command,
  describeError,
  subscribeEvents,
} from "./desktop";

/** Turns a bridge effect into a promise; after the rewrite it returns its argument. */
const run = <A, E>(effect: Effect.Effect<A, E, DesktopBridge>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(DesktopBridgeLive)));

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

const SCHEDULE: Schedule = {
  deviceId: "device-1",
  planId: "plan-1",
  enabled: true,
  time: "04:00",
  weekdays: [1, 2, 3, 4, 5, 6, 0],
};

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

/**
 * One fixture per contract command. The Record type keeps the table exhaustive:
 * a new command fails to typecheck until its result schema is exercised too.
 */
const FIXTURES: Record<CommandName, unknown> = {
  [COMMANDS.bootstrap]: BOOTSTRAP,
  [COMMANDS.updateSettings]: DEFAULT_SETTINGS,
  [COMMANDS.pickAndAddCore]: CORE,
  [COMMANDS.addCore]: CORE,
  [COMMANDS.setActiveCore]: { settings: DEFAULT_SETTINGS, cores: [CORE] },
  [COMMANDS.removeCore]: [CORE],
  [COMMANDS.refreshCores]: [CORE],
  [COMMANDS.downloadCore]: CORE,
  [COMMANDS.checkCoreUpdate]: CORE_RELEASE,
  [COMMANDS.repairCore]: [CORE],
  [COMMANDS.moveCore]: [CORE],
  [COMMANDS.resourceStatus]: RESOURCE_STATUS,
  [COMMANDS.checkResourceUpdate]: RESOURCE_CHECK,
  [COMMANDS.updateResource]: RESOURCE_APPLY,
  [COMMANDS.rollbackResource]: RESOURCE_APPLY,
  [COMMANDS.stageCatalog]: STAGE_CATALOG,
  [COMMANDS.discoverDevices]: DISCOVERY,
  [COMMANDS.addDevice]: DEVICE,
  [COMMANDS.updateDevice]: DEVICE,
  [COMMANDS.removeDevice]: [DEVICE],
  [COMMANDS.connectDevice]: DEVICE,
  [COMMANDS.disconnectDevice]: DEVICE,
  [COMMANDS.screenshotDevice]: SCREENSHOT,
  [COMMANDS.savePlan]: PLAN,
  [COMMANDS.removePlan]: [PLAN],
  [COMMANDS.createPlan]: PLAN,
  [COMMANDS.duplicatePlan]: PLAN,
  [COMMANDS.renamePlan]: PLAN,
  [COMMANDS.importPlan]: PLAN,
  [COMMANDS.exportPlan]: "/tmp/plan.json",
  [COMMANDS.setActivePlan]: DEVICE,
  [COMMANDS.importCopilot]: { filename: "42.json", name: "1-7 挂机" },
  [COMMANDS.pickVideo]: "/tmp/video.mp4",
  [COMMANDS.resolveCopilot]: RESOLVE,
  [COMMANDS.readCopilotDetail]: COPILOT_DETAIL,
  [COMMANDS.searchCopilot]: { page: 1, total: 1, hasNext: false, items: [SEARCH_ITEM] },
  [COMMANDS.searchCopilotSets]: { total: 1, hasNext: false, items: [COPILOT_SET] },
  [COMMANDS.copilotSetItems]: [SEARCH_ITEM],
  [COMMANDS.searchCopilotLevels]: [LEVEL],
  [COMMANDS.searchOperators]: [OPERATOR],
  [COMMANDS.roguelikeOperators]: [{ ...OPERATOR, recommended: true }],
  [COMMANDS.operatorAvatars]: [{ id: "char_002_amiya", dataUrl: "data:image/png;base64,AA==" }],
  [COMMANDS.updateCopilotOptions]: DEFAULT_COPILOT_SETUP,
  [COMMANDS.setCopilotItems]: DEFAULT_COPILOT_SETUP,
  [COMMANDS.startCopilot]: RUN,
  [COMMANDS.startRun]: RUN,
  [COMMANDS.stopRun]: RUN,
  [COMMANDS.runHistory]: HISTORY,
  [COMMANDS.clearHistory]: HISTORY,
  [COMMANDS.saveSchedule]: [SCHEDULE],
  [COMMANDS.recruitmentData]: RECRUITMENT,
  [COMMANDS.startTool]: RUN,
  [COMMANDS.exportLogs]: "/tmp/logs.txt",
  [COMMANDS.exportDiagnostics]: "/tmp/diagnostics.zip",
};

const invokeCalls: Array<{ command: string; payload: unknown }> = [];
const unsubscribe = vi.fn();
let respond: (command: string, payload: unknown) => Promise<unknown> = async () => ({ ok: true, value: null });
let eventListener: ((event: unknown) => void) | undefined;

const stubBridge = (): void => {
  vi.stubGlobal("window", {
    maax: {
      invoke: async (name: string, payload: unknown) => {
        invokeCalls.push({ command: name, payload });
        return respond(name, payload);
      },
      subscribe: (listener: (event: unknown) => void) => {
        eventListener = listener;
        return unsubscribe;
      },
    },
  });
};

beforeEach(() => {
  invokeCalls.length = 0;
  eventListener = undefined;
  respond = async () => ({ ok: true, value: null });
  unsubscribe.mockClear();
  stubBridge();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Dynamic command call for the fixture table; the per-command types are checked above. */
const call = (name: CommandName, payload: unknown): Promise<unknown> => run(command(name, payload as never));

/** Resolves with the thrown value so the error itself can be inspected. */
const attempt = (name: CommandName, payload: unknown): Promise<unknown> =>
  call(name, payload).catch((cause: unknown) => cause);

/** The text a user would see for a failed command. */
const failureText = async (name: CommandName, payload: unknown): Promise<string> =>
  describeError(await attempt(name, payload));

describe("command", () => {
  it("forwards the command name and payload to the preload bridge unchanged", async () => {
    respond = async () => ({ ok: true, value: CORE });
    await run(command(COMMANDS.addCore, { root: "/cores/x" }));
    expect(invokeCalls).toStrictEqual([{ command: "cores.add", payload: { root: "/cores/x" } }]);
  });

  it("unwraps a success envelope", async () => {
    respond = async () => ({ ok: true, value: CORE });
    await expect(run(command(COMMANDS.addCore, { root: "/cores/x" }))).resolves.toStrictEqual(CORE);
  });

  it("exposes the initial bootstrap as a ready-made effect", async () => {
    respond = async () => ({ ok: true, value: BOOTSTRAP });
    await expect(run(bootstrapCommand)).resolves.toStrictEqual(BOOTSTRAP);
  });

  it("rejects with the failure tag, message and detail", async () => {
    respond = async () => ({
      ok: false,
      error: { tag: "MaaxError", message: "导入 MaaCore 失败", detail: "ENOENT: no such file" },
    });
    expect(await failureText(COMMANDS.addCore, { root: "/cores/x" })).toBe(
      "MaaxError: 导入 MaaCore 失败 (ENOENT: no such file)",
    );
  });

  it("carries the visible text on Error.message so message-based call sites stay readable", async () => {
    respond = async () => ({ ok: false, error: { tag: "MaaxError", message: "设备未连接" } });
    const error = await attempt(COMMANDS.connectDevice, { id: "device-1" });
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("MaaxError: 设备未连接");
  });

  it("rejects without parentheses when the failure has no detail", async () => {
    respond = async () => ({ ok: false, error: { tag: "MaaxError", message: "设备未连接" } });
    expect(await failureText(COMMANDS.connectDevice, { id: "device-1" })).toBe("MaaxError: 设备未连接");
  });

  it("rejects with the operation when the bridge itself fails", async () => {
    respond = async () => {
      throw new Error("IPC 通道断开");
    };
    expect(await failureText(COMMANDS.addCore, { root: "/cores/x" })).toBe("cores.add: IPC 通道断开");
  });

  it("stringifies a non-error transport failure", async () => {
    respond = () => Promise.reject("桥接被卸载");
    expect(await failureText(COMMANDS.addCore, { root: "/cores/x" })).toBe("cores.add: 桥接被卸载");
  });

  it("rejects a response that is not an envelope", async () => {
    respond = async () => "not an envelope";
    expect(await failureText(COMMANDS.addCore, { root: "/cores/x" })).toMatch(
      /^cores\.add\/envelope: must be an object$/,
    );
  });

  it("rejects a result that fails its schema and names the command", async () => {
    respond = async () => ({ ok: true, value: { ...CORE, version: 5 } });
    expect(await failureText(COMMANDS.addCore, { root: "/cores/x" })).toMatch(
      /^cores\.add\/result: version must be a string$/,
    );
  });

  it("reports the missing preload bridge instead of a TypeError", async () => {
    vi.stubGlobal("window", {});
    expect(await failureText(COMMANDS.bootstrap, undefined)).toBe(
      "app.bootstrap: The secure preload bridge is unavailable.",
    );
  });

  it.each(Object.entries(FIXTURES) as Array<[CommandName, unknown]>)("decodes the %s result", async (name, fixture) => {
    respond = async () => ({ ok: true, value: fixture });
    await expect(call(name, undefined)).resolves.toStrictEqual(fixture);
  });
});

describe("subscribeEvents", () => {
  it("delivers a decoded event to the listener", () => {
    const seen: MaaxEvent[] = [];
    subscribeEvents((event) => seen.push(event));
    expect(eventListener).toBeTypeOf("function");
    eventListener?.({ _tag: "log", level: "warn", message: "设备离线", at: 1_700_000_000_000 });
    expect(seen).toStrictEqual([{ _tag: "log", level: "warn", message: "设备离线", at: 1_700_000_000_000 }]);
  });

  it("drops an invalid event instead of throwing", () => {
    const seen: MaaxEvent[] = [];
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    subscribeEvents((event) => seen.push(event));
    expect(() => eventListener?.({ _tag: "log", level: "info" })).not.toThrow();
    expect(seen).toEqual([]);
    expect(errorSpy).toHaveBeenCalledWith("Dropped invalid renderer event", expect.anything());
  });

  it("returns the bridge's unsubscribe function", () => {
    expect(subscribeEvents(() => {})).toBe(unsubscribe);
  });

  it("reports the missing preload bridge when subscribing", () => {
    vi.stubGlobal("window", {});
    expect(() => subscribeEvents(() => {})).toThrow("The secure preload bridge is unavailable.");
  });
});

describe("describeError", () => {
  it("formats a bridge failure as operation: reason", async () => {
    respond = async () => ({ ok: false, error: { tag: "MaaxError", message: "启动失败" } });
    const error = await run(command(COMMANDS.bootstrap, undefined)).catch((cause: unknown) => cause);
    expect(describeError(error)).toBe("MaaxError: 启动失败");
  });

  it("passes plain error messages through and stringifies other values", () => {
    expect(describeError(new Error("原始错误"))).toBe("原始错误");
    expect(describeError("断开连接")).toBe("断开连接");
    expect(describeError(undefined)).toBe("undefined");
  });
});
