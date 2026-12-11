/* oxlint-disable effecttsgo/unstable-api-usage -- the harness builds the Node FileSystem layer, which owns that boundary. */
import { layer as NodeFileSystemLayer } from "@effect/platform-node/NodeFileSystem";
import { Effect, Layer } from "effect";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeviceDraft, DeviceProfile, TaskPlan } from "../../shared/schemas";
import { createDefaultPlanTasks } from "../../shared/tasks";
import { AppPaths, type AppPathInfo } from "./paths";
import { Workspace, WorkspaceLive } from "./workspace";

// `paths.ts` builds `AppPathsLive` while it is imported; that layer is not used here.
vi.mock("electron", () => ({ app: { getPath: () => "/maax-test-user-data" } }));

const appPaths = (userData: string): AppPathInfo => {
  const configDir = join(userData, "config");
  return {
    userData,
    configDir,
    coresDir: join(userData, "cores"),
    coresFile: join(configDir, "cores.json"),
    settingsFile: join(configDir, "settings.json"),
    workspaceFile: join(configDir, "workspace.json"),
    logsDir: join(userData, "logs"),
    maaDir: join(userData, "maa"),
    cacheDir: join(userData, "cache"),
    resourceBackupsDir: join(userData, "resource-backups"),
    copilotDir: join(userData, "copilot"),
    copilotSetupFile: join(configDir, "copilot.json"),
    historyFile: join(configDir, "history.json"),
    schedulesFile: join(configDir, "schedules.json"),
    toolsFile: join(configDir, "tools.json"),
  };
};

const testLayer = (userData: string) =>
  WorkspaceLive.pipe(
    Layer.provideMerge(NodeFileSystemLayer),
    Layer.provideMerge(Layer.succeed(AppPaths, appPaths(userData))),
  );

let root = "";

const run = <A, E>(effect: Effect.Effect<A, E, Workspace>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(testLayer(root))));

const workspaceFile = (): string => join(root, "config", "workspace.json");

const storeRaw = async (value: unknown): Promise<void> => {
  await mkdir(join(root, "config"), { recursive: true });
  await writeFile(workspaceFile(), JSON.stringify(value), "utf8");
};

const stored = async (): Promise<{ devices: DeviceProfile[]; plans: TaskPlan[] }> =>
  JSON.parse(await readFile(workspaceFile(), "utf8")) as { devices: DeviceProfile[]; plans: TaskPlan[] };

const draft = (overrides: Partial<DeviceDraft> = {}): DeviceDraft => ({
  name: "  手机  ",
  address: "  127.0.0.1:5555  ",
  adbPath: "",
  config: "General",
  clientType: "Official",
  remark: "",
  ...overrides,
});

const plan = (id: string, deviceId: string, createdAt: number, name = id): TaskPlan => ({
  id,
  deviceId,
  name,
  tasks: [],
  createdAt,
  updatedAt: createdAt,
});

const deviceRow = (id: string, activePlanId?: string): DeviceProfile => ({
  id,
  name: id,
  address: "127.0.0.1:5555",
  adbPath: "",
  config: "General",
  clientType: "Official",
  remark: "",
  createdAt: 1,
  ...(activePlanId === undefined ? {} : { activePlanId }),
});

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "maax-workspace-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("devices", () => {
  it("creates a trimmed device and its default plan", async () => {
    const created = await run(
      Effect.gen(function* () {
        const workspace = yield* Workspace;
        const result = yield* workspace.addDevice(draft());
        return {
          ...result,
          devices: yield* workspace.getDevices,
          plans: yield* workspace.getPlans,
        };
      }),
    );

    expect(created.device).toMatchObject({ name: "手机", address: "127.0.0.1:5555", clientType: "Official" });
    expect(created.device.activePlanId).toBe(created.plan.id);
    expect(created.plan).toMatchObject({ deviceId: created.device.id, name: "Default" });
    expect(created.plan.tasks.map((task) => task.type)).toEqual(createDefaultPlanTasks().map((task) => task.type));
    expect(created.devices).toHaveLength(1);
    expect(created.plans).toHaveLength(1);
    await expect(stored()).resolves.toMatchObject({ plans: [{ id: created.plan.id }] });
  });

  it("names a device after its address when the name is blank", async () => {
    const device = await run(
      Effect.gen(function* () {
        const workspace = yield* Workspace;
        return (yield* workspace.addDevice(draft({ name: "   " }))).device;
      }),
    );

    expect(device.name).toContain("127.0.0.1:5555");
  });

  it("merges an update and ignores an empty name", async () => {
    const result = await run(
      Effect.gen(function* () {
        const workspace = yield* Workspace;
        const { device } = yield* workspace.addDevice(draft());
        const renamed = yield* workspace.updateDevice(device.id, { remark: "第二台" });
        const keptName = yield* workspace.updateDevice(device.id, { name: "  " });
        return { renamed, keptName, devices: yield* workspace.getDevices };
      }),
    );

    expect(result.renamed.remark).toBe("第二台");
    expect(result.keptName.name).toBe("手机");
    expect(result.devices).toHaveLength(1);
    expect((await stored()).devices[0]?.remark).toBe("第二台");
  });

  it("rejects an update or a connection mark for an unknown device", async () => {
    await expect(
      run(
        Effect.gen(function* () {
          const workspace = yield* Workspace;
          return yield* workspace.updateDevice("missing", { name: "x" });
        }),
      ),
    ).rejects.toMatchObject({ message: "设备不存在" });

    await expect(
      run(
        Effect.gen(function* () {
          const workspace = yield* Workspace;
          return yield* workspace.markConnected("missing");
        }),
      ),
    ).rejects.toMatchObject({ message: "设备不存在" });
  });

  it("records the connection time", async () => {
    const before = Date.now();
    const device = await run(
      Effect.gen(function* () {
        const workspace = yield* Workspace;
        const { device } = yield* workspace.addDevice(draft());
        return yield* workspace.markConnected(device.id);
      }),
    );

    expect(device.lastConnectedAt).toBeGreaterThanOrEqual(before);
  });

  it("removes a device together with its plans", async () => {
    const result = await run(
      Effect.gen(function* () {
        const workspace = yield* Workspace;
        const first = yield* workspace.addDevice(draft({ name: "one" }));
        const second = yield* workspace.addDevice(draft({ name: "two" }));
        const remaining = yield* workspace.removeDevice(first.device.id);
        return { remaining, plans: yield* workspace.getPlans, second };
      }),
    );

    expect(result.remaining.map((item) => item.id)).toEqual([result.second.device.id]);
    expect(result.plans.map((item) => item.deviceId)).toEqual([result.second.device.id]);
    await expect(stored()).resolves.toMatchObject({ devices: [{ id: result.second.device.id }] });
  });
});

describe("plans", () => {
  it("adds a copied plan and returns plans oldest first", async () => {
    const result = await run(
      Effect.gen(function* () {
        const workspace = yield* Workspace;
        const { device, plan: base } = yield* workspace.addDevice(draft());
        yield* workspace.addPlan(plan("late", device.id, base.createdAt + 1000, "副本"));
        yield* workspace.addPlan({
          ...base,
          id: "early",
          name: "另一个",
          createdAt: base.createdAt - 1000,
          updatedAt: base.createdAt - 1000,
        });
        return yield* workspace.getPlans;
      }),
    );

    expect(result.map((item) => item.name)).toEqual(["另一个", "Default", "副本"]);
    expect(result.map((item) => item.createdAt)).toEqual(result.map((item) => item.createdAt).sort((a, b) => a - b));
    expect(result[0]?.id).toBe("early");
    expect(result[2]?.id).toBe("late");
  });

  it("saves a renamed plan and bumps updatedAt", async () => {
    const saved = await run(
      Effect.gen(function* () {
        const workspace = yield* Workspace;
        const { plan: base } = yield* workspace.addDevice(draft());
        return yield* workspace.savePlan({ ...base, name: "周常", updatedAt: 0 });
      }),
    );

    expect(saved.name).toBe("周常");
    expect(saved.updatedAt).toBeGreaterThan(0);
    expect((await stored()).plans[0]?.name).toBe("周常");
  });

  it("rejects saving a plan that does not exist", async () => {
    await expect(
      run(
        Effect.gen(function* () {
          const workspace = yield* Workspace;
          return yield* workspace.savePlan(plan("ghost", "device", 1));
        }),
      ),
    ).rejects.toMatchObject({ message: "任务计划不存在" });
  });

  it("looks a plan up by id", async () => {
    const found = await run(
      Effect.gen(function* () {
        const workspace = yield* Workspace;
        const { plan: base } = yield* workspace.addDevice(draft());
        return { hit: yield* workspace.getPlan(base.id), miss: yield* workspace.getPlan("ghost") };
      }),
    );

    expect(found.hit?.name).toBe("Default");
    expect(found.miss).toBeUndefined();
  });

  it("moves the active plan to the oldest remaining plan of the device", async () => {
    const result = await run(
      Effect.gen(function* () {
        const workspace = yield* Workspace;
        const { device, plan: active } = yield* workspace.addDevice(draft());
        const older = yield* workspace.addPlan(plan("older", device.id, 1));
        yield* workspace.setActivePlan(device.id, active.id);
        const remaining = yield* workspace.removePlan(active.id);
        return { remaining, device: (yield* workspace.getDevices)[0]!, older };
      }),
    );

    expect(result.remaining.map((item) => item.id)).toEqual(["older"]);
    expect(result.device.activePlanId).toBe(result.older.id);
  });

  it("clears the active plan id when the device has no plan left", async () => {
    const device = await run(
      Effect.gen(function* () {
        const workspace = yield* Workspace;
        const { plan: active } = yield* workspace.addDevice(draft());
        yield* workspace.removePlan(active.id);
        return (yield* workspace.getDevices)[0];
      }),
    );

    expect(device?.activePlanId).toBeUndefined();
  });

  it("switches the active plan and rejects a plan of another device", async () => {
    const result = await run(
      Effect.gen(function* () {
        const workspace = yield* Workspace;
        const { device } = yield* workspace.addDevice(draft());
        const extra = yield* workspace.addPlan(plan("extra", device.id, 2));
        const switched = yield* workspace.setActivePlan(device.id, extra.id);
        return { switched };
      }),
    );
    expect(result.switched.activePlanId).toBe("extra");

    await expect(
      run(
        Effect.gen(function* () {
          const workspace = yield* Workspace;
          const { device } = yield* workspace.addDevice(draft());
          const other = yield* workspace.addDevice(draft({ name: "other" }));
          return yield* workspace.setActivePlan(device.id, other.plan.id);
        }),
      ),
    ).rejects.toMatchObject({ message: "任务计划不存在" });
  });

  it("returns the active plan and creates a default one when the device has none", async () => {
    const result = await run(
      Effect.gen(function* () {
        const workspace = yield* Workspace;
        const { device, plan: only } = yield* workspace.addDevice(draft());
        const ensured = yield* workspace.ensureActivePlan(device.id);
        yield* workspace.removePlan(only.id);
        const created = yield* workspace.ensureActivePlan(device.id);
        return { ensured, created, device };
      }),
    );

    expect(result.ensured.id).toBe(result.device.activePlanId);
    expect(result.created).toMatchObject({ deviceId: result.device.id, name: "Default" });
    expect(result.created.tasks.map((task) => task.type)).toEqual(createDefaultPlanTasks().map((task) => task.type));
    await expect(stored()).resolves.toMatchObject({ devices: [{ activePlanId: result.created.id }] });
  });
});

describe("persistence", () => {
  it("survives a reopen from the same directory", async () => {
    const first = await run(
      Effect.gen(function* () {
        const workspace = yield* Workspace;
        return yield* workspace.addDevice(draft());
      }),
    );

    const reopened = await run(
      Effect.gen(function* () {
        const workspace = yield* Workspace;
        return { devices: yield* workspace.getDevices, plans: yield* workspace.getPlans };
      }),
    );

    expect(reopened.devices.map((item) => item.id)).toEqual([first.device.id]);
    expect(reopened.plans.map((item) => item.id)).toEqual([first.plan.id]);
  });

  it("repairs a dangling active plan pointer left by an older file", async () => {
    await storeRaw({
      devices: [deviceRow("device-1", "gone")],
      plans: [plan("plan-b", "device-1", 20), plan("plan-a", "device-1", 10)],
    });

    const result = await run(
      Effect.gen(function* () {
        const workspace = yield* Workspace;
        const ensured = yield* workspace.ensureActivePlan("device-1");
        return { ensured, device: (yield* workspace.getDevices)[0]! };
      }),
    );

    expect(result.ensured.id).toBe("plan-a");
    expect(result.device.activePlanId).toBe("plan-a");
  });

  it("starts empty when the stored file is corrupt", async () => {
    await mkdir(join(root, "config"), { recursive: true });
    await writeFile(workspaceFile(), "{ nope", "utf8");

    await expect(
      run(
        Effect.gen(function* () {
          const workspace = yield* Workspace;
          return { devices: yield* workspace.getDevices, plans: yield* workspace.getPlans };
        }),
      ),
    ).resolves.toEqual({ devices: [], plans: [] });
  });
});
