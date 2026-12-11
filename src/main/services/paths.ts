import { join } from "node:path";

export interface AppPathInfo {
  readonly userData: string;
  readonly configDir: string;
  readonly coresDir: string;
  readonly coresFile: string;
  readonly settingsFile: string;
  readonly workspaceFile: string;
  readonly logsDir: string;
  readonly maaDir: string;
  readonly cacheDir: string;
  readonly resourceBackupsDir: string;
  readonly copilotDir: string;
  readonly copilotSetupFile: string;
  readonly historyFile: string;
  readonly schedulesFile: string;
  readonly toolsFile: string;
}

/**
 * Derive every directory the app writes to from the Electron userData root.
 *
 * The Electron lookup stays at the composition root (`app.getPath("userData")`)
 * so this stays a pure function: tests pass a temp directory and nothing here
 * depends on Electron being available.
 */
export const createPaths = (userData: string): AppPathInfo => {
  const maaDir = join(userData, "maa");
  return {
    userData,
    configDir: join(userData, "config"),
    coresDir: join(userData, "cores"),
    coresFile: join(userData, "config", "cores.json"),
    settingsFile: join(userData, "config", "settings.json"),
    workspaceFile: join(userData, "config", "workspace.json"),
    logsDir: join(userData, "logs"),
    maaDir,
    cacheDir: join(userData, "cache"),
    resourceBackupsDir: join(userData, "resource-backups"),
    copilotDir: join(userData, "copilot"),
    copilotSetupFile: join(userData, "config", "copilot.json"),
    historyFile: join(userData, "config", "history.json"),
    schedulesFile: join(userData, "config", "schedules.json"),
    toolsFile: join(userData, "config", "tools.json"),
  };
};
