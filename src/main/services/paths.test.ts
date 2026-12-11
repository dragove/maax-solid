import { Effect } from "effect";
import { rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppPaths, AppPathsLive, type AppPathInfo } from "./paths";

// The layer reads `app.getPath` while `paths.ts` is imported, so the mock has to
// hand out a real directory before anything else runs.
const asked = vi.hoisted(() => [] as string[]);

vi.mock("electron", async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const userData = mkdtempSync(join(tmpdir(), "maax-paths-"));
  return {
    app: {
      getPath: (name: string) => {
        asked.push(name);
        return userData;
      },
    },
  };
});

const run = <A, E>(effect: Effect.Effect<A, E, AppPaths>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(AppPathsLive)));

let base = "";

const info = async (): Promise<AppPathInfo> => {
  const paths = await run(Effect.service(AppPaths));
  base = paths.userData;
  return paths;
};

afterEach(async () => {
  if (base !== "") await rm(base, { recursive: true, force: true });
});

describe("app paths", () => {
  it("derives every path from the Electron userData directory", async () => {
    const paths = await info();

    expect(paths.userData).toBe(base);
    expect(paths).toEqual({
      userData: base,
      configDir: join(base, "config"),
      coresDir: join(base, "cores"),
      coresFile: join(base, "config", "cores.json"),
      settingsFile: join(base, "config", "settings.json"),
      workspaceFile: join(base, "config", "workspace.json"),
      logsDir: join(base, "logs"),
      maaDir: join(base, "maa"),
      cacheDir: join(base, "cache"),
      resourceBackupsDir: join(base, "resource-backups"),
      copilotDir: join(base, "copilot"),
      copilotSetupFile: join(base, "config", "copilot.json"),
      historyFile: join(base, "config", "history.json"),
      schedulesFile: join(base, "config", "schedules.json"),
      toolsFile: join(base, "config", "tools.json"),
    });
  });

  it("reads the userData location once from Electron", async () => {
    await info();

    expect(asked).toEqual(["userData"]);
  });

  it("keeps every JSON store in the config directory", async () => {
    const paths = await info();
    const files = [
      paths.coresFile,
      paths.settingsFile,
      paths.workspaceFile,
      paths.copilotSetupFile,
      paths.historyFile,
      paths.schedulesFile,
      paths.toolsFile,
    ];

    for (const file of files) expect(dirname(file)).toBe(paths.configDir);
    expect(new Set(files).size).toBe(files.length);
  });

  it("keeps the writable app directories under userData", async () => {
    const paths = await info();
    const directories = [
      paths.configDir,
      paths.coresDir,
      paths.logsDir,
      paths.maaDir,
      paths.cacheDir,
      paths.resourceBackupsDir,
      paths.copilotDir,
    ];

    for (const directory of directories) expect(dirname(directory)).toBe(base);
  });

  it("does not create anything on disk while it is built", async () => {
    const paths = await info();

    await expect(stat(paths.configDir)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(paths.userData)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
