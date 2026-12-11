import { objectOnly } from "../../shared/ark";
import { type } from "arktype";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import {
  DeviceProfileSchema,
  TaskPlanSchema,
  type DeviceDraft,
  type DeviceProfile,
  type TaskPlan,
} from "../../shared/schemas";
import { createDefaultPlanTasks } from "../../shared/tasks";
import { maaxError } from "../errors";
import type { AppPathInfo } from "./paths";
import { readJson, writeJson } from "./json-store";

const WorkspaceSchema = type({
  devices: DeviceProfileSchema.array(),
  plans: TaskPlanSchema.array(),
}).narrow(objectOnly);
type WorkspaceData = typeof WorkspaceSchema.infer;

const EMPTY_WORKSPACE: WorkspaceData = { devices: [], plans: [] };

export interface WorkspaceApi {
  readonly getDevices: () => ReadonlyArray<DeviceProfile>;
  readonly getPlans: () => ReadonlyArray<TaskPlan>;
  readonly addDevice: (draft: DeviceDraft) => Promise<{ device: DeviceProfile; plan: TaskPlan }>;
  readonly updateDevice: (id: string, patch: Partial<DeviceDraft>) => Promise<DeviceProfile>;
  readonly removeDevice: (id: string) => Promise<ReadonlyArray<DeviceProfile>>;
  readonly addPlan: (plan: TaskPlan) => Promise<TaskPlan>;
  readonly savePlan: (plan: TaskPlan) => Promise<TaskPlan>;
  readonly removePlan: (id: string) => Promise<ReadonlyArray<TaskPlan>>;
  readonly getPlan: (id: string) => TaskPlan | undefined;
  readonly setActivePlan: (deviceId: string, planId: string) => Promise<DeviceProfile>;
  readonly markConnected: (id: string) => Promise<DeviceProfile>;
  readonly ensureActivePlan: (deviceId: string) => Promise<TaskPlan>;
}

export interface WorkspaceDeps {
  readonly paths: AppPathInfo;
}

const sortPlans = (plans: ReadonlyArray<TaskPlan>): ReadonlyArray<TaskPlan> =>
  [...plans].sort((a, b) => a.createdAt - b.createdAt);

/**
 * Devices and their task plans, persisted as one file.
 *
 * Construction reads the file (async factory); reads of the in-memory value are
 * synchronous, every mutation persists before it resolves.
 */
export const createWorkspace = async ({ paths }: WorkspaceDeps): Promise<WorkspaceApi> => {
  await mkdir(paths.configDir, { recursive: true }).catch(() => undefined);

  const loaded = await readJson(paths.workspaceFile, WorkspaceSchema, EMPTY_WORKSPACE);
  let current: WorkspaceData = { devices: loaded.devices, plans: loaded.plans };

  const modify = async <A>(
    update: (workspace: WorkspaceData) => { workspace: WorkspaceData; result: A },
  ): Promise<A> => {
    const { workspace, result } = update(current);
    current = workspace;
    await writeJson(paths.workspaceFile, workspace);
    return result;
  };

  const addDevice = async (draft: DeviceDraft): Promise<{ device: DeviceProfile; plan: TaskPlan }> => {
    const now = Date.now();
    const device: DeviceProfile = {
      id: randomUUID(),
      name: draft.name.trim() || draft.address,
      address: draft.address.trim(),
      adbPath: draft.adbPath.trim(),
      config: draft.config,
      clientType: draft.clientType,
      remark: draft.remark,
      createdAt: now,
    };
    const plan: TaskPlan = {
      id: randomUUID(),
      deviceId: device.id,
      name: "Default",
      tasks: [...createDefaultPlanTasks()],
      createdAt: now,
      updatedAt: now,
    };
    const withPlan: DeviceProfile = { ...device, activePlanId: plan.id };
    await modify((workspace) => ({
      workspace: {
        devices: [...workspace.devices, withPlan],
        plans: [...workspace.plans, plan],
      },
      result: undefined,
    }));
    return { device: withPlan, plan };
  };

  const updateDevice = async (id: string, patch: Partial<DeviceDraft>): Promise<DeviceProfile> => {
    const existing = current.devices.find((device) => device.id === id);
    if (!existing) throw maaxError("设备不存在");
    const next: DeviceProfile = {
      ...existing,
      ...patch,
      name: patch.name?.trim() || existing.name,
      address: patch.address?.trim() || existing.address,
    };
    await modify((workspace) => ({
      workspace: {
        ...workspace,
        devices: workspace.devices.map((device) => (device.id === id ? next : device)),
      },
      result: undefined,
    }));
    return next;
  };

  const removeDevice = (id: string): Promise<ReadonlyArray<DeviceProfile>> =>
    modify((workspace) => {
      const devices = workspace.devices.filter((device) => device.id !== id);
      const plans = workspace.plans.filter((plan) => plan.deviceId !== id);
      return { workspace: { devices, plans }, result: devices };
    });

  const addPlan = (plan: TaskPlan): Promise<TaskPlan> =>
    modify((workspace) => ({
      workspace: { ...workspace, plans: [...workspace.plans, plan] },
      result: plan,
    }));

  const savePlan = async (plan: TaskPlan): Promise<TaskPlan> => {
    if (!current.plans.some((item) => item.id === plan.id)) throw maaxError("任务计划不存在");
    const next: TaskPlan = { ...plan, updatedAt: Date.now() };
    await modify((workspace) => ({
      workspace: {
        ...workspace,
        plans: workspace.plans.map((item) => (item.id === plan.id ? next : item)),
      },
      result: undefined,
    }));
    return next;
  };

  const removePlan = (id: string): Promise<ReadonlyArray<TaskPlan>> =>
    modify((workspace) => {
      const plans = workspace.plans.filter((plan) => plan.id !== id);
      const devices = workspace.devices.map((device) => {
        if (device.activePlanId !== id) return device;
        const replacement = plans
          .filter((plan) => plan.deviceId === device.id)
          .sort((a, b) => a.createdAt - b.createdAt)[0];
        return replacement ? { ...device, activePlanId: replacement.id } : { ...device, activePlanId: undefined };
      });
      return { workspace: { devices, plans }, result: sortPlans(plans) };
    });

  const setActivePlan = async (deviceId: string, planId: string): Promise<DeviceProfile> => {
    const device = current.devices.find((item) => item.id === deviceId);
    if (!device) throw maaxError("设备不存在");
    const plan = current.plans.find((item) => item.id === planId && item.deviceId === deviceId);
    if (!plan) throw maaxError("任务计划不存在");
    const next = { ...device, activePlanId: planId };
    await modify((workspace) => ({
      workspace: {
        ...workspace,
        devices: workspace.devices.map((item) => (item.id === deviceId ? next : item)),
      },
      result: undefined,
    }));
    return next;
  };

  const markConnected = async (id: string): Promise<DeviceProfile> => {
    const device = current.devices.find((item) => item.id === id);
    if (!device) throw maaxError("设备不存在");
    const next: DeviceProfile = { ...device, lastConnectedAt: Date.now() };
    await modify((workspace) => ({
      workspace: {
        ...workspace,
        devices: workspace.devices.map((item) => (item.id === id ? next : item)),
      },
      result: undefined,
    }));
    return next;
  };

  const ensureActivePlan = async (deviceId: string): Promise<TaskPlan> => {
    const device = current.devices.find((item) => item.id === deviceId);
    if (!device) throw maaxError("设备不存在");
    const existing = current.plans.find((plan) => plan.id === device.activePlanId);
    if (existing) return existing;
    const first = current.plans
      .filter((plan) => plan.deviceId === deviceId)
      .sort((a, b) => a.createdAt - b.createdAt)[0];
    if (first) {
      await setActivePlan(deviceId, first.id);
      return first;
    }
    const now = Date.now();
    const plan: TaskPlan = {
      id: randomUUID(),
      deviceId,
      name: "Default",
      tasks: [...createDefaultPlanTasks()],
      createdAt: now,
      updatedAt: now,
    };
    await modify((workspace) => ({
      workspace: {
        devices: workspace.devices.map((item) => (item.id === deviceId ? { ...item, activePlanId: plan.id } : item)),
        plans: [...workspace.plans, plan],
      },
      result: undefined,
    }));
    return plan;
  };

  return {
    getDevices: () => current.devices,
    getPlans: () => sortPlans(current.plans),
    addDevice,
    updateDevice,
    removeDevice,
    addPlan,
    savePlan,
    removePlan,
    getPlan: (id: string) => current.plans.find((plan) => plan.id === id),
    setActivePlan,
    markConnected,
    ensureActivePlan,
  };
};
