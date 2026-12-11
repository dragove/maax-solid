import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultSchedule, nextScheduledAt, normalizeSchedule, scheduleDue } from "../../shared/schedule";
import type { Schedule } from "../../shared/schemas";
import { createPaths } from "./paths";
import { createScheduleStore, type ScheduleStoreApi } from "./schedules";

let root = "";

/** A fresh store over the same directory = what a reopen does. */
const open = (): Promise<ScheduleStoreApi> => createScheduleStore({ paths: createPaths(root) });

const schedulesFile = (): string => join(root, "config", "schedules.json");

const stored = async (): Promise<Schedule[]> => JSON.parse(await readFile(schedulesFile(), "utf8")) as Schedule[];

/** A fixed local morning so the due-window assertions never depend on the clock. */
const MONDAY_0930 = new Date(2024, 0, 1, 9, 30, 0, 0);

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "maax-schedules-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("saving", () => {
  it("stores a schedule and returns the whole list", async () => {
    const schedules = await (await open()).save({ ...defaultSchedule("device-1", "plan-1"), enabled: true });

    expect(schedules).toEqual([{ ...defaultSchedule("device-1", "plan-1"), enabled: true }]);
    await expect(stored()).resolves.toEqual(schedules);
    expect((await open()).list()).toEqual(schedules);
  });

  it("matches normalizeSchedule and drops duplicate or invalid weekdays", async () => {
    const draft: Schedule = {
      deviceId: "device-1",
      enabled: true,
      time: "07:05",
      weekdays: [1, 1, 3, 9, -2, 2.5, 0],
    };

    const [saved] = await (await open()).save(draft);

    expect(saved?.weekdays).toEqual([1, 3, 0]);
    expect(saved).toEqual(normalizeSchedule(draft));
  });

  it("rejects an invalid time with the user-visible message and writes nothing", async () => {
    const store = await open();
    for (const time of ["25:00", "9:00", "09:60", ""]) {
      await expect(store.save({ ...defaultSchedule("device-1"), time })).rejects.toMatchObject({
        _tag: "MaaxError",
        message: "计划时间设置无效",
      });
    }

    expect((await open()).list()).toEqual([]);
  });

  it("rejects a schedule without a usable weekday", async () => {
    const store = await open();

    await expect(store.save({ ...defaultSchedule("device-1"), weekdays: [] })).rejects.toMatchObject({
      message: "计划时间设置无效",
    });
    await expect(store.save({ ...defaultSchedule("device-1"), weekdays: [9] })).rejects.toMatchObject({
      message: "计划时间设置无效",
    });
  });

  it("replaces the entry of a device instead of appending another one", async () => {
    const store = await open();
    await store.save({ ...defaultSchedule("device-1"), time: "08:00" });
    await store.save({ ...defaultSchedule("device-2"), time: "08:00" });
    const schedules = await store.save({ ...defaultSchedule("device-1"), time: "10:00" });

    expect(schedules.map((item) => item.deviceId)).toEqual(["device-2", "device-1"]);
    expect(schedules.at(-1)?.time).toBe("10:00");
  });

  it("keeps the trigger state when the UI saves a draft captured earlier", async () => {
    const draft = { ...defaultSchedule("device-1"), enabled: true, time: "09:00" };
    const store = await open();
    const first = { ...draft };
    await store.save(first);
    await store.markTriggered("device-1", MONDAY_0930.getTime(), "started", "已开始");
    // The window was open before the trigger, so the draft has no state.
    const schedules = await store.save({ ...draft, time: "09:30" });

    expect(schedules[0]).toMatchObject({
      time: "09:30",
      lastTriggeredAt: MONDAY_0930.getTime(),
      lastStatus: "started",
      lastMessage: "已开始",
    });
  });
});

describe("trigger state", () => {
  it("marks only the matching device and persists the result", async () => {
    const at = MONDAY_0930.getTime();
    const store = await open();
    await store.save(defaultSchedule("device-1"));
    await store.save(defaultSchedule("device-2"));
    await store.markTriggered("device-1", at, "failed", "设备离线");
    const schedules = store.list();

    expect(schedules[0]).toMatchObject({ deviceId: "device-1", lastTriggeredAt: at, lastStatus: "failed" });
    expect(schedules[0]?.lastMessage).toBe("设备离线");
    expect(schedules[1]).not.toHaveProperty("lastTriggeredAt");
    await expect(stored()).resolves.toEqual(schedules);
  });

  it("ignores a trigger for a device without a schedule", async () => {
    const store = await open();
    await store.save(defaultSchedule("device-1"));
    const schedules = await store.markTriggered("device-9", 1, "started");

    expect(schedules).toEqual([defaultSchedule("device-1")]);
  });
});

describe("removing", () => {
  it("drops the schedule of one device", async () => {
    const store = await open();
    await store.save(defaultSchedule("device-1"));
    await store.save(defaultSchedule("device-2"));
    const schedules = await store.remove("device-1");

    expect(schedules.map((item) => item.deviceId)).toEqual(["device-2"]);
    await expect(stored()).resolves.toEqual(schedules);
  });
});

describe("due check", () => {
  it("stays consistent with the shared schedule helpers", async () => {
    const [saved] = await (await open()).save({ ...defaultSchedule("device-1"), enabled: true, time: "09:00" });
    expect(saved).toBeDefined();
    const now = MONDAY_0930.getTime();
    const todayAt9 = new Date(2024, 0, 1, 9, 0, 0, 0).getTime();

    expect(scheduleDue(saved!, now)).toEqual({ due: true, scheduledAt: todayAt9 });
    expect(nextScheduledAt(saved!, now)).toBe(todayAt9 + 24 * 3_600_000);
  });

  it("is suppressed once the run was marked as triggered", async () => {
    const store = await open();
    await store.save({ ...defaultSchedule("device-1"), enabled: true, time: "09:00" });
    await store.markTriggered("device-1", MONDAY_0930.getTime(), "started");
    const scheduled = store.list()[0]!;

    expect(scheduleDue(scheduled, MONDAY_0930.getTime()).due).toBe(false);
  });
});

describe("persistence", () => {
  it("survives a reopen from the same directory", async () => {
    await (await open()).save({ ...defaultSchedule("device-1"), enabled: true, time: "06:45" });

    const reopened = (await open()).list();

    expect(reopened).toHaveLength(1);
    expect(reopened[0]).toMatchObject({ deviceId: "device-1", enabled: true, time: "06:45" });
  });

  it("starts empty when the stored file is corrupt or not an array", async () => {
    for (const raw of ["{ broken", JSON.stringify({ deviceId: "device-1" }), JSON.stringify([{ deviceId: 1 }])]) {
      await mkdir(join(root, "config"), { recursive: true });
      await writeFile(schedulesFile(), raw, "utf8");
      expect((await open()).list()).toEqual([]);
    }
  });
});
