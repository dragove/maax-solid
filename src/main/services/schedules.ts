import { type } from "arktype";
import { ScheduleSchema, type Schedule } from "../../shared/schemas";
import { normalizeSchedule } from "../../shared/schedule";
import { maaxError } from "../errors";
import { readJsonFile, writeJsonFile } from "./json-file";
import type { AppPathInfo } from "./paths";

export interface ScheduleStoreApi {
  readonly list: () => ReadonlyArray<Schedule>;
  readonly save: (schedule: Schedule) => Promise<ReadonlyArray<Schedule>>;
  readonly markTriggered: (
    deviceId: string,
    at: number,
    status: NonNullable<Schedule["lastStatus"]>,
    message?: string,
  ) => Promise<ReadonlyArray<Schedule>>;
  readonly remove: (deviceId: string) => Promise<ReadonlyArray<Schedule>>;
}

export interface ScheduleStoreDeps {
  readonly paths: AppPathInfo;
}

/**
 * One schedule per device. Construction reads the file; `list` is a
 * synchronous read, every mutation persists before it resolves.
 */
export const createScheduleStore = async ({ paths }: ScheduleStoreDeps): Promise<ScheduleStoreApi> => {
  const decode = (raw: unknown): ReadonlyArray<Schedule> => {
    if (raw === undefined) return [];
    const parsed = ScheduleSchema.array()(raw);
    return parsed instanceof type.errors ? [] : parsed;
  };

  let schedules: ReadonlyArray<Schedule> = decode(await readJsonFile(paths.schedulesFile));
  let chain: Promise<void> = Promise.resolve();

  const persist = (value: ReadonlyArray<Schedule>): Promise<void> => {
    chain = chain
      .then(() => writeJsonFile(paths.schedulesFile, [...value]))
      .catch((error: unknown) => console.warn("Failed to persist schedules", error));
    return chain;
  };

  const save = async (schedule: Schedule): Promise<ReadonlyArray<Schedule>> => {
    let normalized: Schedule;
    try {
      normalized = normalizeSchedule(schedule);
    } catch (cause) {
      throw maaxError("计划时间设置无效", cause instanceof Error ? cause.message : String(cause));
    }
    // Scheduler-owned fields survive a UI edit even if the draft was captured
    // before the last trigger; the renderer never owns them.
    const existing = schedules.find((item) => item.deviceId === normalized.deviceId);
    const merged: Schedule = {
      ...normalized,
      ...(existing?.lastTriggeredAt === undefined ? {} : { lastTriggeredAt: existing.lastTriggeredAt }),
      ...(existing?.lastStatus === undefined ? {} : { lastStatus: existing.lastStatus }),
      ...(existing?.lastMessage === undefined ? {} : { lastMessage: existing.lastMessage }),
    };
    const next = [...schedules.filter((item) => item.deviceId !== normalized.deviceId), merged];
    schedules = next;
    await persist(next);
    return next;
  };

  const markTriggered = async (
    deviceId: string,
    at: number,
    status: NonNullable<Schedule["lastStatus"]>,
    message?: string,
  ): Promise<ReadonlyArray<Schedule>> => {
    const next = schedules.map((item) =>
      item.deviceId === deviceId ? { ...item, lastTriggeredAt: at, lastStatus: status, lastMessage: message } : item,
    );
    schedules = next;
    await persist(next);
    return next;
  };

  const remove = async (deviceId: string): Promise<ReadonlyArray<Schedule>> => {
    const next = schedules.filter((item) => item.deviceId !== deviceId);
    schedules = next;
    await persist(next);
    return next;
  };

  return { list: () => schedules, save, markTriggered, remove };
};
