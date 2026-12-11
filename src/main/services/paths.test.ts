import { rm, stat } from "node:fs/promises";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createPaths, type AppPathInfo } from "./paths";

const created: string[] = [];

const info = (): AppPathInfo => {
  const base = mkdtempSync(join(tmpdir(), "maax-paths-"));
  created.push(base);
  return createPaths(base);
};

afterEach(async () => {
  await Promise.all(created.splice(0).map((base) => rm(base, { recursive: true, force: true })));
});

describe("app paths", () => {
  it("derives every path from the userData directory", () => {
    const paths = info();
    const base = paths.userData;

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

  it("is a pure function of the userData path", () => {
    const base = mkdtempSync(join(tmpdir(), "maax-paths-"));
    created.push(base);

    expect(createPaths(base)).toEqual(createPaths(base));
  });

  it("keeps every JSON store in the config directory", () => {
    const paths = info();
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

  it("keeps the writable app directories under userData", () => {
    const paths = info();
    const directories = [
      paths.configDir,
      paths.coresDir,
      paths.logsDir,
      paths.maaDir,
      paths.cacheDir,
      paths.resourceBackupsDir,
      paths.copilotDir,
    ];

    for (const directory of directories) expect(dirname(directory)).toBe(paths.userData);
  });

  it("does not create anything on disk while it is built", async () => {
    const base = mkdtempSync(join(tmpdir(), "maax-paths-"));
    created.push(base);
    const paths = createPaths(base);

    await expect(stat(paths.configDir)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
