import { layer as NodeFileSystemLive } from "@effect/platform-node/NodeFileSystem";
import { Effect, Layer, ManagedRuntime } from "effect";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_COPILOT_SETUP,
  DEFAULT_SETTINGS,
  type CopilotItem,
  type MaaxEvent,
  type RunSnapshot,
  type TaskPlan,
  type TaskType,
} from "../../shared/schemas";
import { createTask } from "../../shared/tasks";
import type { MaaxError } from "../errors";
import { EventBus, EventBusLive } from "../events";
import { coreLibraryPath, coreResourceConfigPath } from "../platform";
import { Application, ApplicationLive, type ApplicationApi } from "./application";
import { CopilotSetupLive } from "./copilot-setup";
import { CoreInstallerLive } from "./core-installer";
import { CoreRegistryLive } from "./core-registry";
import { Downloader } from "./download";
import { OperatorLibraryLive } from "./operator-library";
import { AppPathsLive } from "./paths";
import { PrtsLibraryLive } from "./prts-library";
import { ResourceUpdaterLive } from "./resource-updater";
import { RunHistoryLive } from "./run-history";
import { ScheduleStoreLive } from "./schedules";
import { SettingsLive } from "./settings";
import { StageCatalogLive } from "./stage-catalog-service";
import { ToolDataLive } from "./tool-data";
import { WorkspaceLive } from "./workspace";

/* -------------------------------------------------------------------------- */
/* Boundaries                                                                  */
/* -------------------------------------------------------------------------- */

interface FakeHost {
  readonly options: {
    readonly onCallbacks: (items: ReadonlyArray<{ sessionId: string; msg: number; details: string }>) => void;
    readonly onLog: (level: string, message: string) => void;
    readonly onExit: (code: number | null, reason: string) => void;
  };
  readonly requests: Array<Record<string, unknown>>;
  readonly stopped: boolean;
  readonly killed: boolean;
  ops(): ReadonlyArray<string>;
  fire(sessionId: string, msg: number, payload: Record<string, unknown>): void;
  exit(code: number, reason: string): void;
}

/** Electron answers here; a test changes these fields to steer a dialog. */
const electron = vi.hoisted(() => ({
  userData: "",
  packaged: false,
  focused: undefined as object | undefined,
  open: { canceled: true, filePaths: [] as Array<string> },
  save: { canceled: true, filePath: undefined as string | undefined },
}));

vi.mock("electron", async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join: joinPath } = await import("node:path");
  electron.userData = mkdtempSync(joinPath(tmpdir(), "maax-"));
  return {
    app: {
      getPath: () => electron.userData,
      getVersion: () => "0.2.2",
      getName: () => "Maax",
      getLocale: () => "zh-CN",
      get isPackaged() {
        return electron.packaged;
      },
    },
    BrowserWindow: { getFocusedWindow: () => electron.focused },
    dialog: {
      showOpenDialog: async () => electron.open,
      showSaveDialog: async () => electron.save,
    },
    Notification: class {
      static isSupported(): boolean {
        return false;
      }
      show(): void {}
    },
    nativeImage: { createFromPath: () => ({}) },
  };
});

/**
 * The native core runs out of process: the fake records every request the
 * application sends and lets the test answer it, push callbacks and exit.
 */
const hosts = vi.hoisted(() => ({
  instances: [] as Array<FakeHost>,
  initVersion: "v5.6.0",
  startError: undefined as string | undefined,
  respond: undefined as undefined | ((request: Record<string, unknown>) => unknown),
}));

vi.mock("../core-host-client", () => {
  class FakeCoreHostClient {
    readonly options: FakeHost["options"];
    readonly requests: Array<Record<string, unknown>> = [];
    stopped = false;
    killed = false;
    private nextTaskId = 1000;

    constructor(options: FakeHost["options"]) {
      this.options = options;
      hosts.instances.push(this as unknown as FakeHost);
    }

    async start(): Promise<{ version: string }> {
      if (hosts.startError !== undefined) throw new Error(hosts.startError);
      return { version: hosts.initVersion };
    }

    async request(request: Record<string, unknown>, timeoutMs?: number): Promise<unknown> {
      this.requests.push(timeoutMs === undefined ? { ...request } : { ...request, timeoutMs });
      if (hosts.respond !== undefined) return await hosts.respond(request);
      return await this.defaultResponse(request);
    }

    private async defaultResponse(request: Record<string, unknown>): Promise<unknown> {
      switch (request.op) {
        case "create-session":
          return {};
        case "connect":
          this.fire(String(request.sessionId), 4, { what: "Connect", details: { ret: true } });
          return { callId: 1 };
        case "append-task":
          return { taskId: this.nextTaskId++ };
        case "screenshot":
          return { png: new Uint8Array(), width: 1280, height: 720, durationMs: 4 };
        default:
          return {};
      }
    }

    fire(sessionId: string, msg: number, payload: Record<string, unknown>): void {
      this.options.onCallbacks([{ sessionId, msg, details: JSON.stringify(payload) }]);
    }

    exit(code: number, reason: string): void {
      this.options.onExit(code, reason);
    }

    async stop(): Promise<void> {
      this.stopped = true;
    }

    kill(): void {
      this.killed = true;
    }

    ops(): ReadonlyArray<string> {
      return this.requests.map((request) => String(request.op));
    }
  }
  return { CoreHostClient: FakeCoreHostClient };
});

/** ADB is a child process the app shells out to; it answers on command here. */
const adb = vi.hoisted(() => ({
  probe: { ok: true } as { ok: boolean; message?: string },
  probeThrows: undefined as string | undefined,
  resolvedPath: "/opt/platform-tools/adb",
  releaseCount: 0,
}));

vi.mock("./adb", () => ({
  resolveAdbPath: async () => adb.resolvedPath,
  discoverAdbDevices: async () => ({ adbPath: adb.resolvedPath, devices: [] }),
  probeAdbConnection: async () => {
    if (adb.probeThrows !== undefined) throw new Error(adb.probeThrows);
    return adb.probe;
  },
  releaseAdbServer: async () => {
    adb.releaseCount += 1;
  },
}));

/* -------------------------------------------------------------------------- */
/* Service graph (mirrors src/main/runtime.ts with the downloader replaced)    */
/* -------------------------------------------------------------------------- */

/* oxlint-disable effecttsgo/unstable-api-usage -- this harness mirrors src/main/runtime.ts, which owns the Node service layers. */
const DownloaderStub = Layer.succeed(Downloader, {
  download: () => Effect.die("the tests never download"),
});

const CoreInstallerWithDeps = CoreInstallerLive.pipe(
  Layer.provideMerge(SettingsLive),
  Layer.provideMerge(CoreRegistryLive),
  Layer.provideMerge(EventBusLive),
  Layer.provideMerge(AppPathsLive),
  Layer.provideMerge(DownloaderStub),
  Layer.provideMerge(NodeFileSystemLive),
);

const TestLive = ApplicationLive.pipe(
  Layer.provideMerge(CopilotSetupLive),
  Layer.provideMerge(PrtsLibraryLive),
  Layer.provideMerge(ResourceUpdaterLive),
  Layer.provideMerge(RunHistoryLive),
  Layer.provideMerge(ScheduleStoreLive),
  Layer.provideMerge(ToolDataLive),
  Layer.provideMerge(SettingsLive),
  Layer.provideMerge(StageCatalogLive),
  Layer.provideMerge(OperatorLibraryLive),
  Layer.provideMerge(WorkspaceLive),
  Layer.provideMerge(CoreRegistryLive),
  Layer.provideMerge(CoreInstallerWithDeps),
  Layer.provideMerge(EventBusLive),
  Layer.provideMerge(AppPathsLive),
  Layer.provideMerge(DownloaderStub),
  Layer.provideMerge(NodeFileSystemLive),
);

/* -------------------------------------------------------------------------- */
/* Harness                                                                     */
/* -------------------------------------------------------------------------- */

interface StoredWorkspace {
  devices: Array<{ id: string; name: string; address: string; activePlanId?: string; lastConnectedAt?: number }>;
  plans: Array<{ id: string; name: string; deviceId: string; tasks: Array<{ id: string }> }>;
}

interface StoredHistoryEntry {
  id: string;
  deviceName: string;
  planName?: string;
  status: string;
  tasks: Array<{ type: string; status: string }>;
}

let runtime: ManagedRuntime.ManagedRuntime<Application | EventBus, never>;
let app: ApplicationApi;
let events: Array<MaaxEvent> = [];
let unsubscribe: (() => void) | undefined;

/** The one place this file touches Effect; after the rewrite it is identity. */
const run = <A, E>(effect: Effect.Effect<A, E, Application | EventBus>): Promise<A> => runtime.runPromise(effect);

/** Resolve with the typed failure the user would see instead of the fiber. */
const failure = async (
  effect: Effect.Effect<unknown, MaaxError, Application | EventBus>,
): Promise<{ message: string; detail?: string }> => {
  try {
    await run(effect);
  } catch (error) {
    return error as { message: string; detail?: string };
  }
  throw new Error("expected the effect to fail");
};

/** Let the fire-and-forget writes behind a callback finish. */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const waiters: Array<{ tag: string; resolve: (event: MaaxEvent) => void }> = [];

const nextEvent = (tag: string): Promise<MaaxEvent> =>
  new Promise((resolve) => {
    waiters.push({ tag, resolve });
  });

const dispatch = (event: MaaxEvent): void => {
  events.push(event);
  for (let index = waiters.length - 1; index >= 0; index -= 1) {
    if (waiters[index]!.tag !== event._tag) continue;
    waiters[index]!.resolve(event);
    waiters.splice(index, 1);
  }
};

const tags = (): ReadonlyArray<string> => events.map((event) => event._tag);

/** Payload types per event tag, so each assertion reads the right fields. */
type RunEvent = Extract<MaaxEvent, { _tag: "run-updated" }>;
type DeviceEvent = Extract<MaaxEvent, { _tag: "device-updated" }>;
type EngineEvent = Extract<MaaxEvent, { _tag: "engine-updated" }>;
type PlansEvent = Extract<MaaxEvent, { _tag: "plans-updated" }>;
type SchedulesEvent = Extract<MaaxEvent, { _tag: "schedules-updated" }>;
type CopilotEvent = Extract<MaaxEvent, { _tag: "copilot-updated" }>;
type ToastEvent = Extract<MaaxEvent, { _tag: "toast" }>;
type CallbackEvent = Extract<MaaxEvent, { _tag: "core-callback" }>;
type HistoryEvent = Extract<MaaxEvent, { _tag: "history-updated" }>;

const eventsOfKind = <T>(tag: MaaxEvent["_tag"]): Array<T> => events.filter((event) => event._tag === tag) as Array<T>;

const lastRunEvent = () => eventsOfKind<RunEvent>("run-updated").at(-1);
const lastDeviceEvent = () => eventsOfKind<DeviceEvent>("device-updated").at(-1);
const lastEngineEvent = () => eventsOfKind<EngineEvent>("engine-updated").at(-1);
const lastPlansEvent = () => eventsOfKind<PlansEvent>("plans-updated").at(-1);
const lastSchedulesEvent = () => eventsOfKind<SchedulesEvent>("schedules-updated").at(-1);
const lastCopilotEvent = () => eventsOfKind<CopilotEvent>("copilot-updated").at(-1);
const lastToastEvent = () => eventsOfKind<ToastEvent>("toast").at(-1);
const lastCallbackEvent = () => eventsOfKind<CallbackEvent>("core-callback").at(-1);
const deviceEvents = () => eventsOfKind<DeviceEvent>("device-updated");
const runEvents = () => eventsOfKind<RunEvent>("run-updated");
const nextHistory = () => nextEvent("history-updated") as Promise<HistoryEvent>;

const lastRun = (): RunSnapshot => {
  const event = lastRunEvent();
  if (event === undefined) throw new Error("no run-updated event was emitted");
  return event.run;
};

const readConfig = async <A>(name: string): Promise<A> =>
  JSON.parse(await readFile(join(electron.userData, "config", name), "utf8")) as A;

const storedWorkspace = (): Promise<StoredWorkspace> => readConfig<StoredWorkspace>("workspace.json");
const storedHistory = (): Promise<Array<StoredHistoryEntry>> => readConfig<Array<StoredHistoryEntry>>("history.json");

const deviceViews = () => run(app.getDevices);

const addDevice = async (name: string, address = "127.0.0.1:7555") =>
  run(app.addDevice({ name, address, adbPath: "", config: "General", clientType: "Official", remark: "" }));

/** A directory the core registry accepts as a ready install. */
const addReadyCore = async () => {
  const root = join(electron.userData, "MAA-v5.6.0-linux");
  await mkdir(join(root, "resource"), { recursive: true });
  await writeFile(coreLibraryPath(root), "");
  await writeFile(coreResourceConfigPath(root), "{}");
  return run(app.addCore(root));
};

const connectedDevice = async (name = "MuMu") => {
  await addReadyCore();
  const view = await addDevice(name);
  await run(app.connectDevice(view.profile.id));
  const host = hosts.instances.at(-1);
  if (host === undefined) throw new Error("connecting did not start a core host");
  return { deviceId: view.profile.id, host };
};

const planWith = async (deviceId: string, types: ReadonlyArray<TaskType>, name = "Daily"): Promise<TaskPlan> => {
  const plan = await run(app.createPlan(deviceId, name));
  return run(app.savePlan({ ...plan, tasks: plan.tasks.filter((task) => types.includes(task.type)) }));
};

const writeCopilot = async (name: string): Promise<string> => {
  const path = join(electron.userData, name);
  await writeFile(path, "{}");
  return path;
};

beforeEach(async () => {
  await rm(electron.userData, { recursive: true, force: true });
  await mkdir(electron.userData, { recursive: true });
  hosts.instances.length = 0;
  hosts.respond = undefined;
  hosts.startError = undefined;
  hosts.initVersion = "v5.6.0";
  adb.probe = { ok: true };
  adb.probeThrows = undefined;
  adb.releaseCount = 0;
  electron.focused = undefined;
  electron.open = { canceled: true, filePaths: [] };
  electron.save = { canceled: true, filePath: undefined };
  events = [];
  waiters.length = 0;
  runtime = ManagedRuntime.make(TestLive);
  app = await runtime.runPromise(Application);
  const bus = await runtime.runPromise(EventBus);
  unsubscribe = bus.on(dispatch);
});

afterEach(async () => {
  unsubscribe?.();
  await run(app.shutdown).catch(() => undefined);
  await runtime.dispose();
  await rm(electron.userData, { recursive: true, force: true });
});

/* -------------------------------------------------------------------------- */
/* Bootstrap                                                                   */
/* -------------------------------------------------------------------------- */

describe("bootstrap", () => {
  it("reports an empty, idle app", async () => {
    const payload = await run(app.bootstrap);
    expect(payload.runtime.app).toEqual({ name: "Maax", version: "0.2.2", packaged: false, locale: "zh-CN" });
    expect(payload.runtime.security).toEqual({ sandbox: true, contextIsolation: true, nodeIntegration: false });
    expect(payload.runtime.system.platform).toBe(process.platform);
    expect(payload.settings).toEqual(DEFAULT_SETTINGS);
    expect(payload.devices).toEqual([]);
    expect(payload.plans).toEqual([]);
    expect(payload.cores).toEqual([]);
    expect(payload.engine).toEqual({ phase: "idle", sessionCount: 0 });
    expect(payload.history.entries).toEqual([]);
    expect(payload.schedules).toEqual([]);
    expect(payload.copilot).toEqual(DEFAULT_COPILOT_SETUP);
    expect(payload.tools).toEqual({});
  });

  it("returns the same payload twice and includes a newly added device", async () => {
    const before = await run(app.bootstrap);
    expect(await run(app.bootstrap)).toEqual(before);
    await addDevice("MuMu");
    const after = await run(app.bootstrap);
    expect(after.devices.map((view) => view.profile.name)).toEqual(["MuMu"]);
    expect(after.devices[0]!.status).toBe("offline");
    expect(after.plans.map((plan) => plan.name)).toEqual(["Default"]);
    expect(after.devices[0]!.profile.activePlanId).toBe(after.plans[0]!.id);
  });
});

/* -------------------------------------------------------------------------- */
/* Devices                                                                     */
/* -------------------------------------------------------------------------- */

describe("devices", () => {
  it("adds a device with its default plan and persists both", async () => {
    const view = await addDevice("  MuMu  ", " 127.0.0.1:7555 ");
    expect(view.status).toBe("offline");
    expect(view.profile.name).toBe("MuMu");
    expect(view.profile.address).toBe("127.0.0.1:7555");
    const plans = await run(app.getPlans);
    expect(plans).toHaveLength(1);
    expect(plans[0]!.name).toBe("Default");
    expect(view.profile.activePlanId).toBe(plans[0]!.id);
    expect(lastDeviceEvent()!.device.status).toBe("offline");
    const stored = await storedWorkspace();
    expect(stored.devices.map((device) => device.name)).toEqual(["MuMu"]);
    expect(stored.plans.map((plan) => plan.name)).toEqual(["Default"]);
  });

  it("keeps two devices that share a name and falls back to the address", async () => {
    const first = await addDevice("MuMu");
    const second = await addDevice("MuMu", "127.0.0.1:16384");
    const unnamed = await addDevice("", "10.0.0.2:5555");
    expect(first.profile.id).not.toBe(second.profile.id);
    expect(unnamed.profile.name).toBe("10.0.0.2:5555");
    expect((await deviceViews()).map((view) => view.profile.name)).toEqual(["MuMu", "MuMu", "10.0.0.2:5555"]);
    expect(await run(app.getPlans)).toHaveLength(3);
  });

  it("renames a device and keeps the old name when the patch is blank", async () => {
    const view = await addDevice("MuMu");
    const renamed = await run(app.updateDevice(view.profile.id, { name: "  Phone  " }));
    expect(renamed.profile.name).toBe("Phone");
    expect((await run(app.updateDevice(view.profile.id, { name: "   " }))).profile.name).toBe("Phone");
    expect((await storedWorkspace()).devices[0]!.name).toBe("Phone");
    expect(deviceEvents()).toHaveLength(3);
    expect((await failure(app.updateDevice("missing", { name: "x" }))).message).toBe("设备不存在");
  });

  it("removes a device together with its plans and schedule", async () => {
    const view = await addDevice("MuMu");
    await run(
      app.saveSchedule({ deviceId: view.profile.id, enabled: true, time: "04:00", weekdays: [1, 2, 3, 4, 5, 6, 0] }),
    );
    expect(await run(app.removeDevice(view.profile.id))).toEqual([]);
    expect(await run(app.getPlans)).toEqual([]);
    expect(lastSchedulesEvent()!.schedules).toEqual([]);
    const stored = await storedWorkspace();
    expect(stored.devices).toEqual([]);
    expect(stored.plans).toEqual([]);
    expect(tags()).toContain("engine-updated");
  });

  it("connects: creates a session first, then asks the core to connect", async () => {
    const { deviceId, host } = await connectedDevice();
    expect(host.ops()).toEqual(["create-session", "connect"]);
    expect(host.requests[0]).toMatchObject({ sessionId: deviceId, touchMode: "maatouch", clientType: "Official" });
    expect(host.requests[1]).toMatchObject({
      sessionId: deviceId,
      adbPath: "/opt/platform-tools/adb",
      address: "127.0.0.1:7555",
      config: "General",
    });
    const statuses = deviceEvents()
      .filter((event) => event.device.profile.id === deviceId)
      .map((event) => event.device.status);
    expect(statuses).toEqual(["offline", "connecting", "online"]);
    expect(lastEngineEvent()!.engine).toEqual({
      phase: "ready",
      coreId: expect.any(String) as string,
      coreVersion: "v5.6.0",
      sessionCount: 1,
    });
    expect((await storedWorkspace()).devices[0]!.lastConnectedAt).toBeTypeOf("number");
    // a second connect on a live device is a no-op, not a second host
    expect(await run(app.connectDevice(deviceId))).toMatchObject({ status: "online" });
    expect(hosts.instances).toHaveLength(1);
    expect(host.ops()).toEqual(["create-session", "connect"]);
  });

  it("captures a screenshot and keeps the resolution on the device", async () => {
    const { deviceId, host } = await connectedDevice();
    const shot = await run(app.screenshotDevice(deviceId));
    expect(shot).toMatchObject({ width: 1280, height: 720 });
    expect(host.requests.at(-1)).toMatchObject({ op: "screenshot", sessionId: deviceId, timeoutMs: 60_000 });
    expect(lastDeviceEvent()!.device.resolution).toEqual({ width: 1280, height: 720 });
  });

  it("refuses to connect without a core and settles the badge", async () => {
    const view = await addDevice("MuMu");
    const error = await failure(app.connectDevice(view.profile.id));
    expect(error.message).toBe("还没有可用的 MaaCore，请先在设置中导入或下载核心");
    const device = (await deviceViews())[0]!;
    expect(device.status).toBe("error");
    expect(device.lastError).toBe(error.message);
    expect(lastDeviceEvent()!.device.status).toBe("error");
    expect(hosts.instances).toHaveLength(0);
  });

  it("reports an adb probe that cannot run and one that cannot reach the device", async () => {
    await addReadyCore();
    const view = await addDevice("MuMu");
    adb.probeThrows = "spawn adb ENOENT";
    const spawnFailure = await failure(app.connectDevice(view.profile.id));
    expect(spawnFailure.message).toBe("无法执行 ADB，请检查 ADB 路径");
    expect(spawnFailure.detail).toBe("spawn adb ENOENT");
    adb.probeThrows = undefined;
    adb.probe = { ok: false, message: "connect failed: ECONNREFUSED" };
    const refused = await failure(app.connectDevice(view.profile.id));
    expect(refused.message).toBe("无法连接设备");
    expect(refused.detail).toBe("connect failed: ECONNREFUSED");
    expect((await deviceViews())[0]!.lastError).toBe("无法连接设备：connect failed: ECONNREFUSED");
    expect(hosts.instances).toHaveLength(0);
  });

  it("reports a connect request the core rejects", async () => {
    await addReadyCore();
    const view = await addDevice("MuMu");
    hosts.respond = (request) => (request.op === "connect" ? { callId: 0 } : {});
    expect((await failure(app.connectDevice(view.profile.id))).message).toBe("连接请求被 MaaCore 拒绝");
    const device = (await deviceViews())[0]!;
    expect(device.status).toBe("error");
    expect(device.lastError).toBe("连接请求被 MaaCore 拒绝");
  });

  it("reports a core that answers the connect callback with a failure", async () => {
    await addReadyCore();
    const view = await addDevice("MuMu");
    hosts.respond = (request) => {
      if (request.op !== "connect") return {};
      hosts.instances.at(-1)?.fire(String(request.sessionId), 2, { what: "ConnectFailed", why: "adb: device offline" });
      return { callId: 3 };
    };
    const error = await failure(app.connectDevice(view.profile.id));
    expect(error.message).toBe("连接失败");
    expect(error.detail).toBe("adb: device offline");
    expect((await deviceViews())[0]!.lastError).toBe("连接失败：adb: device offline");
  });

  it("keeps a shared host alive until its last device disconnects", async () => {
    await addReadyCore();
    const first = await addDevice("MuMu");
    const second = await addDevice("Nox", "127.0.0.1:62001");
    await run(app.connectDevice(first.profile.id));
    await run(app.connectDevice(second.profile.id));
    expect(hosts.instances).toHaveLength(1);
    const host = hosts.instances[0]!;
    expect(host.ops()).toEqual(["create-session", "connect", "create-session", "connect"]);
    await run(app.disconnectDevice(first.profile.id));
    expect(host.stopped).toBe(false);
    expect(lastEngineEvent()!.engine).toMatchObject({ phase: "ready", sessionCount: 1 });
    await run(app.disconnectDevice(second.profile.id));
    expect(host.stopped).toBe(true);
    expect(lastEngineEvent()!.engine).toEqual({ phase: "idle", sessionCount: 0 });
  });

  it("disconnects: destroys the session and stops the idle host", async () => {
    const { deviceId, host } = await connectedDevice();
    const view = await run(app.disconnectDevice(deviceId));
    expect(view.status).toBe("offline");
    expect(host.ops()).toEqual(["create-session", "connect", "destroy-session"]);
    expect(host.stopped).toBe(true);
    expect(lastEngineEvent()!.engine).toEqual({ phase: "idle", sessionCount: 0 });
    expect((await deviceViews())[0]!.status).toBe("offline");
  });
});

/* -------------------------------------------------------------------------- */
/* Plans                                                                       */
/* -------------------------------------------------------------------------- */

describe("plans", () => {
  it("creates plans with unique names and makes the newest one active", async () => {
    const view = await addDevice("MuMu");
    const first = await run(app.createPlan(view.profile.id, ""));
    expect(first.name).toBe("计划");
    expect(first.tasks).toHaveLength(7);
    expect(first.tasks.filter((task) => task.enabled).map((task) => task.type)).toEqual([
      "StartUp",
      "Fight",
      "Recruit",
      "Infrast",
      "Mall",
      "Award",
    ]);
    const second = await run(app.createPlan(view.profile.id, "计划"));
    expect(second.name).toBe("计划 2");
    expect((await deviceViews())[0]!.profile.activePlanId).toBe(second.id);
    expect(lastPlansEvent()!.plans.map((plan) => plan.name)).toEqual(["Default", "计划", "计划 2"]);
    expect(tags()).toContain("device-updated");
  });

  it("refuses a plan for an unknown device", async () => {
    expect((await failure(app.createPlan("missing", "Daily"))).message).toBe("设备不存在");
  });

  it("duplicates a plan with fresh task ids", async () => {
    const view = await addDevice("MuMu");
    const plan = await planWith(view.profile.id, ["StartUp", "Fight"]);
    const copy = await run(app.duplicatePlan(plan.id));
    expect(copy.name).toBe("Daily copy");
    expect(copy.id).not.toBe(plan.id);
    expect(copy.deviceId).toBe(plan.deviceId);
    expect(copy.tasks.map((task) => task.type)).toEqual(["StartUp", "Fight"]);
    const sourceIds = plan.tasks.map((task) => task.id);
    for (const task of copy.tasks) expect(sourceIds).not.toContain(task.id);
    expect((await run(app.duplicatePlan(plan.id))).name).toBe("Daily copy 2");
    expect((await failure(app.duplicatePlan("missing"))).message).toBe("任务计划不存在");
  });

  it("renames a plan, trims the name and refuses an empty one", async () => {
    const view = await addDevice("MuMu");
    const plan = await run(app.createPlan(view.profile.id, "Daily"));
    expect((await failure(app.renamePlan(plan.id, "   "))).message).toBe("计划名称不能为空");
    const renamed = await run(app.renamePlan(plan.id, "  Night  "));
    expect(renamed.name).toBe("Night");
    expect((await run(app.getPlans)).find((item) => item.id === plan.id)!.name).toBe("Night");
    expect((await storedWorkspace()).plans.map((item) => item.name)).toContain("Night");
    expect((await failure(app.renamePlan("missing", "x"))).message).toBe("任务计划不存在");
  });

  it("saves and removes plans, announcing every change", async () => {
    const view = await addDevice("MuMu");
    const plan = await run(app.createPlan(view.profile.id, "Daily"));
    const saved = await run(app.savePlan({ ...plan, tasks: plan.tasks.filter((task) => task.type === "Fight") }));
    expect(saved.tasks).toHaveLength(1);
    expect(lastPlansEvent()!.plans.find((item) => item.id === plan.id)!.tasks).toHaveLength(1);
    expect((await failure(app.savePlan({ ...plan, id: "missing" }))).message).toBe("任务计划不存在");
    expect((await run(app.removePlan(plan.id))).map((item) => item.id)).not.toContain(plan.id);
    expect(lastPlansEvent()!.plans.map((item) => item.id)).not.toContain(plan.id);
    expect((await storedWorkspace()).plans.map((item) => item.id)).not.toContain(plan.id);
  });

  it("switches the active plan and reports the device", async () => {
    const view = await addDevice("MuMu");
    const first = await run(app.createPlan(view.profile.id, "Daily"));
    await run(app.createPlan(view.profile.id, "Night"));
    const updated = await run(app.setActivePlan(view.profile.id, first.id));
    expect(updated.profile.activePlanId).toBe(first.id);
    expect(lastDeviceEvent()!.device.profile.activePlanId).toBe(first.id);
    expect((await failure(app.setActivePlan(view.profile.id, "missing"))).message).toBe("任务计划不存在");
  });

  it("exports a plan through the save dialog and cancels silently", async () => {
    const view = await addDevice("MuMu");
    const plan = await run(app.createPlan(view.profile.id, "Daily"));
    expect(await run(app.exportPlan(plan.id))).toBeNull();
    const target = join(electron.userData, "exported.json");
    electron.save = { canceled: false, filePath: target };
    expect(await run(app.exportPlan(plan.id))).toBe(target);
    const payload = JSON.parse(await readFile(target, "utf8")) as { version: number; name: string; tasks: unknown };
    expect(payload).toEqual({ version: 1, name: "Daily", tasks: plan.tasks });
  });
});

/* -------------------------------------------------------------------------- */
/* Runs                                                                        */
/* -------------------------------------------------------------------------- */

describe("runs", () => {
  it("starts one core task per enabled plan task before asking the core to start", async () => {
    const { deviceId, host } = await connectedDevice();
    const plan = await planWith(deviceId, ["StartUp", "Fight"]);
    host.requests.length = 0;
    const snapshot = await run(app.startRun(deviceId, plan.id));
    expect(snapshot.status).toBe("running");
    expect(snapshot.deviceId).toBe(deviceId);
    expect(snapshot.planId).toBe(plan.id);
    expect(snapshot.tasks.map((task) => task.type)).toEqual(["StartUp", "Fight"]);
    expect(snapshot.tasks.map((task) => task.configId)).toEqual(plan.tasks.map((task) => task.id));
    expect(snapshot.tasks.map((task) => task.taskId)).toEqual([1000, 1001]);
    expect(host.ops()).toEqual(["append-task", "append-task", "start"]);
    const appends = host.requests.filter((request) => request.op === "append-task");
    expect(appends[0]).toMatchObject({ sessionId: deviceId, type: "StartUp" });
    expect(appends[0]!.params).toMatchObject({ enable: true, client_type: "Official" });
    expect(appends[1]).toMatchObject({ sessionId: deviceId, type: "Fight" });
    expect(appends[1]!.params).toMatchObject({ server: "CN" });
    expect(host.requests.at(-1)).toMatchObject({ op: "start", sessionId: deviceId });
    const statuses = runEvents().map((event) => event.run.status);
    expect(statuses).toEqual(["preparing", "running"]);
    expect((await deviceViews())[0]!.status).toBe("running");
    expect(lastEngineEvent()!.engine.phase).toBe("running");
  });

  it("refuses a plan with no enabled task", async () => {
    const { deviceId } = await connectedDevice();
    const plan = await planWith(deviceId, ["StartUp"]);
    await run(app.savePlan({ ...plan, tasks: plan.tasks.map((task) => ({ ...task, enabled: false })) }));
    expect((await failure(app.startRun(deviceId, plan.id))).message).toBe("没有启用的任务，请至少启用一个");
    expect(tags()).not.toContain("run-updated");
    expect(hosts.instances.at(-1)!.ops()).not.toContain("append-task");
  });

  it("refuses a task whose required field is empty", async () => {
    const { deviceId, host } = await connectedDevice();
    const plan = await run(app.createPlan(deviceId, "Copilot"));
    await run(app.savePlan({ ...plan, tasks: [createTask("Copilot")] }));
    const error = await failure(app.startRun(deviceId, plan.id));
    expect(error.message).toBe("任务「Copilot」缺少必备设置");
    expect(error.detail).toBe("本地作业文件");
    expect(tags()).not.toContain("run-updated");
    expect(host.ops()).not.toContain("append-task");
  });

  it("reports the precondition that stopped a start or a stop", async () => {
    const view = await addDevice("MuMu");
    expect((await failure(app.startRun(view.profile.id, "missing"))).message).toBe("任务计划不存在");
    const plan = await planWith(view.profile.id, ["StartUp"]);
    expect((await failure(app.startRun(view.profile.id, plan.id))).message).toBe("设备未连接");
    expect((await failure(app.stopRun(view.profile.id))).message).toBe("当前没有运行中的任务");
  });

  it("projects core callbacks onto the run and the device", async () => {
    const { deviceId, host } = await connectedDevice();
    const plan = await planWith(deviceId, ["StartUp", "Fight"]);
    await run(app.startRun(deviceId, plan.id));
    host.fire(deviceId, 10001, { taskid: 1000, details: {} });
    expect(lastRun().tasks[0]!.status).toBe("running");
    expect(lastRun().currentTaskId).toBe(1000);
    expect((await deviceViews())[0]!.status).toBe("running");
    host.fire(deviceId, 10002, { taskid: 1000 });
    expect(lastRun().tasks[0]!.status).toBe("completed");
    expect(lastRun().tasks[0]!.endedAt).toBeTypeOf("number");
    host.fire(deviceId, 10000, { taskid: 1001, why: "理智不足" });
    expect(lastRun().tasks[1]!.status).toBe("failed");
    expect(lastRun().tasks[1]!.message).toBe("理智不足");
    expect(lastRun().message).toBe("理智不足");
    expect(lastCallbackEvent()).toMatchObject({ deviceId, msg: 10000 });
  });

  it("records a finished run in history exactly once", async () => {
    const { deviceId, host } = await connectedDevice();
    const plan = await planWith(deviceId, ["StartUp", "Fight"]);
    const started = await run(app.startRun(deviceId, plan.id));
    const recorded = nextHistory();
    host.fire(deviceId, 3, {});
    const event = await recorded;
    expect(lastRun().status).toBe("completed");
    expect(lastRun().endedAt).toBeTypeOf("number");
    expect(event.history.entries).toHaveLength(1);
    expect(event.history.entries[0]).toMatchObject({
      id: started.id,
      deviceId,
      deviceName: "MuMu",
      planId: plan.id,
      planName: "Daily",
      status: "completed",
    });
    expect(event.history.entries[0]!.tasks.map((task) => task.type)).toEqual(["StartUp", "Fight"]);
    expect(await storedHistory()).toHaveLength(1);
    expect((await deviceViews())[0]!.status).toBe("online");
    // a late terminal callback must not write a second entry
    host.fire(deviceId, 10004, {});
    await settle();
    expect(eventsOfKind("history-updated")).toHaveLength(1);
    expect(await storedHistory()).toHaveLength(1);
  });

  it("stops a run and marks every unfinished task stopped", async () => {
    const { deviceId, host } = await connectedDevice();
    const plan = await planWith(deviceId, ["StartUp", "Fight"]);
    await run(app.startRun(deviceId, plan.id));
    host.fire(deviceId, 10001, { taskid: 1000 });
    const recorded = nextHistory();
    const stopped = await run(app.stopRun(deviceId));
    expect(stopped.status).toBe("stopped");
    expect(stopped.tasks.map((task) => task.status)).toEqual(["stopped", "stopped"]);
    expect(host.ops().at(-1)).toBe("stop");
    expect((await deviceViews())[0]!.status).toBe("online");
    expect(lastEngineEvent()!.engine.phase).toBe("ready");
    expect((await recorded).history.entries[0]!.status).toBe("stopped");
  });

  it("marks the queue failed when the core host exits", async () => {
    const { deviceId, host } = await connectedDevice();
    const plan = await planWith(deviceId, ["StartUp", "Fight"]);
    await run(app.startRun(deviceId, plan.id));
    host.fire(deviceId, 10001, { taskid: 1000 });
    const recorded = nextHistory();
    host.exit(1, "MaaCore host exited with code 1");
    expect(lastRun().status).toBe("failed");
    expect(lastRun().message).toBe("MaaCore host exited with code 1");
    expect(lastRun().tasks.map((task) => task.status)).toEqual(["failed", "failed"]);
    expect(lastToastEvent()).toMatchObject({
      kind: "error",
      title: "MaaCore 已退出",
      message: "MaaCore host exited with code 1",
    });
    expect(lastEngineEvent()!.engine.phase).toBe("crashed");
    const device = (await deviceViews())[0]!;
    expect(device.status).toBe("connecting");
    expect(device.lastError).toBe("MaaCore host exited with code 1");
    expect((await recorded).history.entries[0]!.status).toBe("failed");
  });
});

/* -------------------------------------------------------------------------- */
/* Copilot                                                                     */
/* -------------------------------------------------------------------------- */

const normalItem = (filename: string): CopilotItem => ({
  id: "row-1",
  copilotId: 42,
  filename,
  stage: "main_01-07",
  title: "1-7",
  modes: { normal: true, raid: false },
});

describe("copilot", () => {
  it("maps the checked assignments to one Copilot task", async () => {
    const { deviceId, host } = await connectedDevice();
    const file = await writeCopilot("1-7.json");
    const setup = await run(app.setCopilotItems([normalItem(file)]));
    expect(setup.items).toHaveLength(1);
    expect(lastCopilotEvent()!.copilot.items).toHaveLength(1);
    host.requests.length = 0;
    const snapshot = await run(app.startCopilot(deviceId));
    expect(snapshot.planId).toBeUndefined();
    expect(snapshot.status).toBe("running");
    expect(snapshot.tasks.map((task) => task.type)).toEqual(["Copilot"]);
    expect(host.ops()).toEqual(["append-task", "start"]);
    expect(host.requests[0]!.params).toMatchObject({
      copilot_list: [{ id: 0, filename: file, is_raid: false }],
      formation: true,
      loop_times: 1,
      support_unit_usage: 0,
      enable: true,
    });
  });

  it("refuses to start without a checked assignment", async () => {
    const view = await addDevice("MuMu");
    expect((await failure(app.startCopilot(view.profile.id))).message).toBe("请先添加作业");
    const file = await writeCopilot("1-7.json");
    await run(app.setCopilotItems([{ ...normalItem(file), modes: { normal: false, raid: false } }]));
    const error = await failure(app.startCopilot(view.profile.id));
    expect(error.message).toBe("没有选中的作业");
    expect(error.detail).toBe("在作业列表里勾选普通或突袭难度后再开始");
  });

  it("refuses to mix assignment kinds", async () => {
    const view = await addDevice("MuMu");
    const normal = await writeCopilot("1-7.json");
    const sss = await writeCopilot("sss.json");
    await run(
      app.setCopilotItems([
        normalItem(normal),
        { id: "row-2", copilotId: 2, filename: sss, stage: "sss_1", title: "SSS", kind: "sss", enabled: true },
      ]),
    );
    const error = await failure(app.startCopilot(view.profile.id));
    expect(error.message).toBe("同一批作业不能混合普通关卡、保全派驻和悖论模拟");
    expect(error.detail).toBe("它们从不同的游戏界面开始，请清空列表后分别运行");
  });

  it("refuses a single-run override for an unknown or non-normal assignment", async () => {
    const view = await addDevice("MuMu");
    const sss = await writeCopilot("sss.json");
    await run(
      app.setCopilotItems([
        { id: "row-2", copilotId: 2, filename: sss, stage: "sss_1", title: "SSS", kind: "sss", enabled: true },
      ]),
    );
    expect((await failure(app.startCopilot(view.profile.id, "missing"))).message).toBe("这份作业已不在列表中");
    const error = await failure(app.startCopilot(view.profile.id, "row-2"));
    expect(error.message).toBe("单作业模式只支持普通关卡作业");
    expect(error.detail).toBe("保全派驻和悖论模拟请使用各自的入口");
  });

  it("imports a copilot file and never overwrites an existing name", async () => {
    const source = join(electron.userData, "作业-1-7.json");
    await writeFile(source, JSON.stringify({ stage_name: "1-7" }));
    electron.open = { canceled: false, filePaths: [source] };
    const first = await run(app.importCopilotFile);
    expect(first).toEqual({ filename: join(electron.userData, "copilot", "作业-1-7.json"), name: "作业-1-7" });
    expect(JSON.parse(await readFile(first!.filename, "utf8"))).toEqual({ stage_name: "1-7" });
    expect((await run(app.importCopilotFile))!.name).toBe("作业-1-7-2");
    await writeFile(source, "{ not json");
    const error = await failure(app.importCopilotFile);
    expect(error.message).toBe("作业文件不是有效的 JSON");
    expect(error.detail).toBe(source);
    electron.open = { canceled: true, filePaths: [] };
    expect(await run(app.importCopilotFile)).toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/* Shutdown                                                                    */
/* -------------------------------------------------------------------------- */

describe("shutdown", () => {
  it("stops every started host and releases the adb server", async () => {
    const { host } = await connectedDevice();
    await run(app.shutdown);
    expect(host.stopped).toBe(true);
    expect(adb.releaseCount).toBe(1);
  });

  it("is harmless when nothing was started", async () => {
    await expect(run(app.shutdown)).resolves.toBeUndefined();
    await expect(run(app.shutdown)).resolves.toBeUndefined();
    expect(adb.releaseCount).toBe(2);
    expect(hosts.instances).toHaveLength(0);
  });
});
