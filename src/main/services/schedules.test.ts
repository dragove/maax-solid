import { Effect, Layer } from "effect";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultSchedule, nextScheduledAt, normalizeSchedule, scheduleDue } from "../../shared/schedule";
import type { Schedule } from "../../shared/schemas";
import type { MaaxError } from "../errors";
import { AppPaths, type AppPathInfo } from "./paths";
import { ScheduleStore, ScheduleStoreLive } from "./schedules";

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

const testLayer = (userData: string): Layer.Layer<ScheduleStore, never, never> =>
  ScheduleStoreLive.pipe(Layer.provideMerge(Layer.succeed(AppPaths, appPaths(userData))));

let root = "";

const run = <A, E>(effect: Effect.Effect<A, E, ScheduleStore>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(testLayer(root))));

const schedulesFile = (): string => join(root, "config", "schedules.json");

const stored = async (): Promise<Schedule[]> => JSON.parse(await readFile(schedulesFile(), "utf8")) as Schedule[];

const list = (): Effect.Effect<ReadonlyArray<Schedule>, never, ScheduleStore> =>
  Effect.gen(function* () {
    return yield* (yield* ScheduleStore).list;
  });

const save = (schedule: Schedule): Effect.Effect<ReadonlyArray<Schedule>, MaaxError, ScheduleStore> =>
  Effect.gen(function* () {
    return yield* (yield* ScheduleStore).save(schedule);
  });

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
    const schedules = await run(save({ ...defaultSchedule("device-1", "plan-1"), enabled: true }));

    expect(schedules).toEqual([{ ...defaultSchedule("device-1", "plan-1"), enabled: true }]);
    await expect(stored()).resolves.toEqual(schedules);
    await expect(run(list())).resolves.toEqual(schedules);
  });

  it("matches normalizeSchedule and drops duplicate or invalid weekdays", async () => {
    const draft: Schedule = {
      deviceId: "device-1",
      enabled: true,
      time: "07:05",
      weekdays: [1, 1, 3, 9, -2, 2.5, 0],
    };

    const [saved] = await run(save(draft));

    expect(saved?.weekdays).toEqual([1, 3, 0]);
    expect(saved).toEqual(normalizeSchedule(draft));
  });

  it("rejects an invalid time with the user-visible message and writes nothing", async () => {
    for (const time of ["25:00", "9:00", "09:60", ""]) {
      await expect(run(save({ ...defaultSchedule("device-1"), time }))).rejects.toMatchObject({
        _tag: "MaaxError",
        message: "计划时间设置无效",
      });
    }

    await expect(run(list())).resolves.toEqual([]);
  });

  it("rejects a schedule without a usable weekday", async () => {
    await expect(run(save({ ...defaultSchedule("device-1"), weekdays: [] }))).rejects.toMatchObject({
      message: "计划时间设置无效",
    });
    await expect(run(save({ ...defaultSchedule("device-1"), weekdays: [9] }))).rejects.toMatchObject({
      message: "计划时间设置无效",
    });
  });

  it("replaces the entry of a device instead of appending another one", async () => {
    const schedules = await run(
      Effect.gen(function* () {
        const store = yield* ScheduleStore;
        yield* store.save({ ...defaultSchedule("device-1"), time: "08:00" });
        yield* store.save({ ...defaultSchedule("device-2"), time: "08:00" });
        return yield* store.save({ ...defaultSchedule("device-1"), time: "10:00" });
      }),
    );

    expect(schedules.map((item) => item.deviceId)).toEqual(["device-2", "device-1"]);
    expect(schedules.at(-1)?.time).toBe("10:00");
  });

  it("keeps the trigger state when the UI saves a draft captured earlier", async () => {
    const draft = { ...defaultSchedule("device-1"), enabled: true, time: "09:00" };

    const schedules = await run(
      Effect.gen(function* () {
        const store = yield* ScheduleStore;
        const first = { ...draft };
        yield* store.save(first);
        yield* store.markTriggered("device-1", MONDAY_0930.getTime(), "started", "已开始");
        // The window was open before the trigger, so the draft has no state.
        return yield* store.save({ ...draft, time: "09:30" });
      }),
    );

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
    const schedules = await run(
      Effect.gen(function* () {
        const store = yield* ScheduleStore;
        yield* store.save(defaultSchedule("device-1"));
        yield* store.save(defaultSchedule("device-2"));
        yield* store.markTriggered("device-1", at, "failed", "设备离线");
        return yield* store.list;
      }),
    );

    expect(schedules[0]).toMatchObject({ deviceId: "device-1", lastTriggeredAt: at, lastStatus: "failed" });
    expect(schedules[0]?.lastMessage).toBe("设备离线");
    expect(schedules[1]).not.toHaveProperty("lastTriggeredAt");
    await expect(stored()).resolves.toEqual(schedules);
  });

  it("ignores a trigger for a device without a schedule", async () => {
    const schedules = await run(
      Effect.gen(function* () {
        const store = yield* ScheduleStore;
        yield* store.save(defaultSchedule("device-1"));
        return yield* store.markTriggered("device-9", 1, "started");
      }),
    );

    expect(schedules).toEqual([defaultSchedule("device-1")]);
  });
});

describe("removing", () => {
  it("drops the schedule of one device", async () => {
    const schedules = await run(
      Effect.gen(function* () {
        const store = yield* ScheduleStore;
        yield* store.save(defaultSchedule("device-1"));
        yield* store.save(defaultSchedule("device-2"));
        return yield* store.remove("device-1");
      }),
    );

    expect(schedules.map((item) => item.deviceId)).toEqual(["device-2"]);
    await expect(stored()).resolves.toEqual(schedules);
  });
});

describe("due check", () => {
  it("stays consistent with the shared schedule helpers", async () => {
    const [saved] = await run(save({ ...defaultSchedule("device-1"), enabled: true, time: "09:00" }));
    expect(saved).toBeDefined();
    const now = MONDAY_0930.getTime();
    const todayAt9 = new Date(2024, 0, 1, 9, 0, 0, 0).getTime();

    expect(scheduleDue(saved!, now)).toEqual({ due: true, scheduledAt: todayAt9 });
    expect(nextScheduledAt(saved!, now)).toBe(todayAt9 + 24 * 3_600_000);
  });

  it("is suppressed once the run was marked as triggered", async () => {
    const scheduled = await run(
      Effect.gen(function* () {
        const store = yield* ScheduleStore;
        yield* store.save({ ...defaultSchedule("device-1"), enabled: true, time: "09:00" });
        yield* store.markTriggered("device-1", MONDAY_0930.getTime(), "started");
        return (yield* store.list)[0]!;
      }),
    );

    expect(scheduleDue(scheduled, MONDAY_0930.getTime()).due).toBe(false);
  });
});

describe("persistence", () => {
  it("survives a reopen from the same directory", async () => {
    await run(save({ ...defaultSchedule("device-1"), enabled: true, time: "06:45" }));

    const reopened = await run(list());

    expect(reopened).toHaveLength(1);
    expect(reopened[0]).toMatchObject({ deviceId: "device-1", enabled: true, time: "06:45" });
  });

  it("starts empty when the stored file is corrupt or not an array", async () => {
    for (const raw of ["{ broken", JSON.stringify({ deviceId: "device-1" }), JSON.stringify([{ deviceId: 1 }])]) {
      await mkdir(join(root, "config"), { recursive: true });
      await writeFile(schedulesFile(), raw, "utf8");
      await expect(run(list())).resolves.toEqual([]);
    }
  });
});
