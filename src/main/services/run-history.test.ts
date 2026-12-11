import { Effect, Layer } from "effect";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunHistoryEntry, RunHistoryTask } from "../../shared/schemas";
import { AppPaths, type AppPathInfo } from "./paths";
import { RunHistory, RunHistoryLive } from "./run-history";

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

const testLayer = (userData: string): Layer.Layer<RunHistory, never, never> =>
  RunHistoryLive.pipe(Layer.provideMerge(Layer.succeed(AppPaths, appPaths(userData))));

let root = "";

const run = <A, E>(effect: Effect.Effect<A, E, RunHistory>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(testLayer(root))));

const historyFile = (): string => join(root, "config", "history.json");

const storeRaw = async (value: unknown): Promise<void> => {
  await mkdir(join(root, "config"), { recursive: true });
  await writeFile(historyFile(), JSON.stringify(value), "utf8");
};

const stored = async (): Promise<RunHistoryEntry[]> =>
  JSON.parse(await readFile(historyFile(), "utf8")) as RunHistoryEntry[];

const task = (type: RunHistoryTask["type"], status: RunHistoryTask["status"]): RunHistoryTask => ({
  type,
  name: type,
  status,
});

const entry = (id: string, overrides: Partial<RunHistoryEntry> = {}): RunHistoryEntry => ({
  id,
  deviceId: "device-1",
  deviceName: "手机",
  status: "completed",
  startedAt: 1_000,
  endedAt: 2_000,
  tasks: [task("Fight", "completed")],
  ...overrides,
});

const result = (): Effect.Effect<import("../../shared/schemas").RunHistory, never, RunHistory> =>
  Effect.gen(function* () {
    return yield* (yield* RunHistory).result;
  });

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "maax-history-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("run history", () => {
  it("starts empty with zeroed stats", async () => {
    const history = await run(result());

    expect(history.entries).toEqual([]);
    expect(history.stats).toMatchObject({ total: 0, completed: 0, failed: 0, stopped: 0, today: 0 });
  });

  it("records one entry per run, newest first", async () => {
    const history = await run(
      Effect.gen(function* () {
        const store = yield* RunHistory;
        yield* store.add(entry("run-1"));
        return yield* store.add(entry("run-2"));
      }),
    );

    expect(history.entries.map((item) => item.id)).toEqual(["run-2", "run-1"]);
    expect(history.stats.total).toBe(2);
    expect((await stored()).map((item) => item.id)).toEqual(["run-2", "run-1"]);
  });

  it("replaces an entry added twice instead of duplicating it", async () => {
    const history = await run(
      Effect.gen(function* () {
        const store = yield* RunHistory;
        yield* store.add(entry("run-1"));
        yield* store.add(entry("run-2"));
        return yield* store.add(entry("run-1", { deviceName: "改名" }));
      }),
    );

    expect(history.entries.map((item) => item.id)).toEqual(["run-1", "run-2"]);
    expect(history.entries[0]?.deviceName).toBe("改名");
    expect(history.stats.total).toBe(2);
    expect(await stored()).toHaveLength(2);
  });

  it("aggregates statuses, duration and per-task totals", async () => {
    const history = await run(
      Effect.gen(function* () {
        const store = yield* RunHistory;
        yield* store.add(
          entry("run-1", {
            status: "completed",
            startedAt: 1_000,
            endedAt: 1_500,
            tasks: [task("Fight", "completed"), task("Recruit", "completed")],
          }),
        );
        yield* store.add(
          entry("run-2", {
            status: "failed",
            startedAt: 2_000,
            endedAt: 2_100,
            tasks: [task("Fight", "failed")],
          }),
        );
        return yield* store.add(
          entry("run-3", {
            status: "stopped",
            startedAt: 3_000,
            endedAt: 3_000,
            tasks: [task("Fight", "stopped")],
          }),
        );
      }),
    );

    expect(history.stats).toMatchObject({ total: 3, completed: 1, failed: 1, stopped: 1 });
    // 500 + 100 + 0 elapsed milliseconds.
    expect(history.stats.totalDurationMs).toBe(600);
    expect(history.stats.byTask).toEqual([
      { type: "Fight", total: 3, completed: 1, failed: 1 },
      { type: "Recruit", total: 1, completed: 1, failed: 0 },
    ]);
  });

  it("counts today's runs in the local day bucket", async () => {
    const now = Date.now();
    const history = await run(
      Effect.gen(function* () {
        const store = yield* RunHistory;
        yield* store.add(entry("today", { startedAt: now - 1_000, endedAt: now }));
        return yield* store.add(entry("old", { startedAt: now - 400 * 24 * 3_600_000, endedAt: now }));
      }),
    );

    expect(history.stats.today).toBe(1);
    expect(history.stats.byDay).toHaveLength(7);
    expect(history.stats.byDay.at(-1)?.total).toBe(1);
  });

  it("clears the entries, the stats and the file", async () => {
    const history = await run(
      Effect.gen(function* () {
        const store = yield* RunHistory;
        yield* store.add(entry("run-1"));
        return yield* store.clear;
      }),
    );

    expect(history.entries).toEqual([]);
    expect(history.stats.total).toBe(0);
    expect(await stored()).toEqual([]);
    await expect(run(result())).resolves.toMatchObject({ entries: [] });
  });

  it("keeps the newest 500 runs on disk and shows the newest 100", async () => {
    const seeded = Array.from({ length: 600 }, (_value, index) => entry(`run-${index}`));
    await storeRaw(seeded);

    const loaded = await run(result());
    expect(loaded.entries).toHaveLength(100);
    expect(loaded.stats.total).toBe(600);

    const trimmed = await run(
      Effect.gen(function* () {
        const store = yield* RunHistory;
        return yield* store.add(entry("run-new", { startedAt: 600_000, endedAt: 600_001 }));
      }),
    );

    expect(trimmed.entries).toHaveLength(100);
    expect(trimmed.stats.total).toBe(500);
    expect(await stored()).toHaveLength(500);
  });

  it("survives a reopen in the stored order", async () => {
    await run(
      Effect.gen(function* () {
        const store = yield* RunHistory;
        yield* store.add(entry("run-1"));
        yield* store.add(entry("run-2"));
      }),
    );

    const reopened = await run(result());
    expect(reopened.entries.map((item) => item.id)).toEqual(["run-2", "run-1"]);
  });

  it("starts empty when the stored file is corrupt or not an array", async () => {
    for (const raw of ["{ broken", JSON.stringify({ entries: [] }), JSON.stringify([{ id: 1 }])]) {
      await mkdir(join(root, "config"), { recursive: true });
      await writeFile(historyFile(), raw, "utf8");
      await expect(run(result())).resolves.toMatchObject({ entries: [] });
    }
  });
});
