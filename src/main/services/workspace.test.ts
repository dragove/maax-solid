import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DeviceDraft, DeviceProfile, TaskPlan } from "../../shared/schemas";
import { createDefaultPlanTasks } from "../../shared/tasks";
import { createPaths } from "./paths";
import { createWorkspace, type WorkspaceApi } from "./workspace";

let root = "";

/** A fresh store over the same directory = what a reopen does. */
const open = (): Promise<WorkspaceApi> => createWorkspace({ paths: createPaths(root) });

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
    const workspace = await open();
    const result = await workspace.addDevice(draft());
    const created = { ...result, devices: workspace.getDevices(), plans: workspace.getPlans() };

    expect(created.device).toMatchObject({ name: "手机", address: "127.0.0.1:5555", clientType: "Official" });
    expect(created.device.activePlanId).toBe(created.plan.id);
    expect(created.plan).toMatchObject({ deviceId: created.device.id, name: "Default" });
    expect(created.plan.tasks.map((task) => task.type)).toEqual(createDefaultPlanTasks().map((task) => task.type));
    expect(created.devices).toHaveLength(1);
    expect(created.plans).toHaveLength(1);
    await expect(stored()).resolves.toMatchObject({ plans: [{ id: created.plan.id }] });
  });

  it("names a device after its address when the name is blank", async () => {
    const device = (await (await open()).addDevice(draft({ name: "   " }))).device;

    expect(device.name).toContain("127.0.0.1:5555");
  });

  it("merges an update and ignores an empty name", async () => {
    const workspace = await open();
    const { device } = await workspace.addDevice(draft());
    const renamed = await workspace.updateDevice(device.id, { remark: "第二台" });
    const keptName = await workspace.updateDevice(device.id, { name: "  " });
    const devices = workspace.getDevices();

    expect(renamed.remark).toBe("第二台");
    expect(keptName.name).toBe("手机");
    expect(devices).toHaveLength(1);
    expect((await stored()).devices[0]?.remark).toBe("第二台");
  });

  it("rejects an update or a connection mark for an unknown device", async () => {
    const workspace = await open();

    await expect(workspace.updateDevice("missing", { name: "x" })).rejects.toMatchObject({ message: "设备不存在" });
    await expect(workspace.markConnected("missing")).rejects.toMatchObject({ message: "设备不存在" });
  });

  it("records the connection time", async () => {
    const before = Date.now();
    const workspace = await open();
    const { device } = await workspace.addDevice(draft());

    const connected = await workspace.markConnected(device.id);

    expect(connected.lastConnectedAt).toBeGreaterThanOrEqual(before);
  });

  it("removes a device together with its plans", async () => {
    const workspace = await open();
    const first = await workspace.addDevice(draft({ name: "one" }));
    const second = await workspace.addDevice(draft({ name: "two" }));
    const remaining = await workspace.removeDevice(first.device.id);
    const result = { remaining, plans: workspace.getPlans(), second };

    expect(result.remaining.map((item) => item.id)).toEqual([result.second.device.id]);
    expect(result.plans.map((item) => item.deviceId)).toEqual([result.second.device.id]);
    await expect(stored()).resolves.toMatchObject({ devices: [{ id: result.second.device.id }] });
  });
});

describe("plans", () => {
  it("adds a copied plan and returns plans oldest first", async () => {
    const workspace = await open();
    const { device, plan: base } = await workspace.addDevice(draft());
    await workspace.addPlan(plan("late", device.id, base.createdAt + 1000, "副本"));
    await workspace.addPlan({
      ...base,
      id: "early",
      name: "另一个",
      createdAt: base.createdAt - 1000,
      updatedAt: base.createdAt - 1000,
    });

    const result = workspace.getPlans();

    expect(result.map((item) => item.name)).toEqual(["另一个", "Default", "副本"]);
    expect(result.map((item) => item.createdAt)).toEqual(result.map((item) => item.createdAt).sort((a, b) => a - b));
    expect(result[0]?.id).toBe("early");
    expect(result[2]?.id).toBe("late");
  });

  it("saves a renamed plan and bumps updatedAt", async () => {
    const workspace = await open();
    const { plan: base } = await workspace.addDevice(draft());

    const saved = await workspace.savePlan({ ...base, name: "周常", updatedAt: 0 });

    expect(saved.name).toBe("周常");
    expect(saved.updatedAt).toBeGreaterThan(0);
    expect((await stored()).plans[0]?.name).toBe("周常");
  });

  it("rejects saving a plan that does not exist", async () => {
    await expect((await open()).savePlan(plan("ghost", "device", 1))).rejects.toMatchObject({
      message: "任务计划不存在",
    });
  });

  it("looks a plan up by id", async () => {
    const workspace = await open();
    const { plan: base } = await workspace.addDevice(draft());

    const found = { hit: workspace.getPlan(base.id), miss: workspace.getPlan("ghost") };

    expect(found.hit?.name).toBe("Default");
    expect(found.miss).toBeUndefined();
  });

  it("moves the active plan to the oldest remaining plan of the device", async () => {
    const workspace = await open();
    const { device, plan: active } = await workspace.addDevice(draft());
    const older = await workspace.addPlan(plan("older", device.id, 1));
    await workspace.setActivePlan(device.id, active.id);
    const remaining = await workspace.removePlan(active.id);
    const result = { remaining, device: workspace.getDevices()[0]!, older };

    expect(result.remaining.map((item) => item.id)).toEqual(["older"]);
    expect(result.device.activePlanId).toBe(result.older.id);
  });

  it("clears the active plan id when the device has no plan left", async () => {
    const workspace = await open();
    const { plan: active } = await workspace.addDevice(draft());
    await workspace.removePlan(active.id);

    const device = workspace.getDevices()[0];

    expect(device?.activePlanId).toBeUndefined();
  });

  it("switches the active plan and rejects a plan of another device", async () => {
    const workspace = await open();
    const { device } = await workspace.addDevice(draft());
    const extra = await workspace.addPlan(plan("extra", device.id, 2));
    const switched = await workspace.setActivePlan(device.id, extra.id);
    expect(switched.activePlanId).toBe("extra");

    const other = await open();
    const otherDevice = await other.addDevice(draft());
    const second = await other.addDevice(draft({ name: "other" }));

    await expect(other.setActivePlan(otherDevice.device.id, second.plan.id)).rejects.toMatchObject({
      message: "任务计划不存在",
    });
  });

  it("returns the active plan and creates a default one when the device has none", async () => {
    const workspace = await open();
    const { device, plan: only } = await workspace.addDevice(draft());
    const ensured = await workspace.ensureActivePlan(device.id);
    await workspace.removePlan(only.id);
    const created = await workspace.ensureActivePlan(device.id);
    const result = { ensured, created, device };

    expect(result.ensured.id).toBe(result.device.activePlanId);
    expect(result.created).toMatchObject({ deviceId: result.device.id, name: "Default" });
    expect(result.created.tasks.map((task) => task.type)).toEqual(createDefaultPlanTasks().map((task) => task.type));
    await expect(stored()).resolves.toMatchObject({ devices: [{ activePlanId: result.created.id }] });
  });
});

describe("persistence", () => {
  it("survives a reopen from the same directory", async () => {
    const first = await (await open()).addDevice(draft());

    const reopened = await open();

    expect(reopened.getDevices().map((item) => item.id)).toEqual([first.device.id]);
    expect(reopened.getPlans().map((item) => item.id)).toEqual([first.plan.id]);
  });

  it("repairs a dangling active plan pointer left by an older file", async () => {
    await storeRaw({
      devices: [deviceRow("device-1", "gone")],
      plans: [plan("plan-b", "device-1", 20), plan("plan-a", "device-1", 10)],
    });

    const workspace = await open();
    const ensured = await workspace.ensureActivePlan("device-1");
    const result = { ensured, device: workspace.getDevices()[0]! };

    expect(result.ensured.id).toBe("plan-a");
    expect(result.device.activePlanId).toBe("plan-a");
  });

  it("starts empty when the stored file is corrupt", async () => {
    await mkdir(join(root, "config"), { recursive: true });
    await writeFile(workspaceFile(), "{ nope", "utf8");

    const workspace = await open();

    expect({ devices: workspace.getDevices(), plans: workspace.getPlans() }).toEqual({ devices: [], plans: [] });
  });
});
