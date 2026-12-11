import { app, BrowserWindow, dialog, Menu, Notification, Tray, nativeImage, session, shell } from "electron";
import { closeToTray, setShellSync, shellLocale } from "./app-behavior";
import { join } from "node:path";
import appIcon from "../../build/icon.png?asset";
import trayIcon from "../../build/tray-icon.png?asset";
import { attachRendererBootTrace, bootTrace, bootTraceEnabled } from "./boot-trace";
import { createEventBus, type EventBus } from "./events";
import { registerIpcHandlers } from "./ipc";
import { primeAdbServer } from "./services/adb";
import { createApplication, type ApplicationApi } from "./services/application";
import { createCopilotSetup } from "./services/copilot-setup";
import { createCoreInstaller, type CoreInstallerHost } from "./services/core-installer";
import { createCoreRegistry } from "./services/core-registry";
import { createDownloader } from "./services/download";
import { createOperatorLibrary, type OperatorImageSource } from "./services/operator-library";
import { createPaths } from "./services/paths";
import { createPrtsLibrary } from "./services/prts-library";
import { createResourceUpdater } from "./services/resource-updater";
import { createRunHistory } from "./services/run-history";
import { createScheduleStore } from "./services/schedules";
import { createSettings } from "./services/settings";
import { createStageCatalogService } from "./services/stage-catalog-service";
import { createToolData } from "./services/tool-data";
import { createWorkspace } from "./services/workspace";

const isDevelopment = !app.isPackaged;

/** The main-process graph, built once on ready and torn down by `shutdown`. */
interface MainServices {
  readonly application: ApplicationApi;
  readonly bus: EventBus;
}

let mainWindow: BrowserWindow | null = null;
let services: MainServices | null = null;
let tray: Tray | null = null;
let quitting = false;
let trayHintShown = false;

app.setName("Maax");

if (bootTraceEnabled) {
  bootTrace("main-loaded", {
    isPackaged: app.isPackaged,
    execPath: process.execPath,
    resourcesPath: process.resourcesPath,
    userData: app.getPath("userData"),
    processStartedAt: Date.now() - process.uptime() * 1000,
    mainUptimeMs: Math.round(process.uptime() * 1000),
  });
}

if (isDevelopment) {
  app.commandLine.appendSwitch("remote-debugging-port", "9229");
}

/** Bring the workbench back from the tray or a minimized state. */
function showMainWindow(): void {
  if (!mainWindow) {
    if (app.isReady()) void createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function trayMenu(): Menu {
  const zh = shellLocale() === "zh-CN";
  return Menu.buildFromTemplate([
    { label: zh ? "显示 MAAX" : "Show MAAX", click: showMainWindow },
    { type: "separator" },
    {
      label: zh ? "退出 MAAX" : "Quit MAAX",
      click: () => {
        void shutdown();
      },
    },
  ]);
}

function createTray(): void {
  if (tray) return;
  try {
    // The full artwork is a detailed illustration that turns into an
    // unreadable blob at tray size, so the tray ships a tight face crop.
    const image = nativeImage.createFromPath(trayIcon);
    tray = new Tray(image.isEmpty() ? trayIcon : image.resize({ width: 22, height: 22 }));
    tray.setToolTip("Maax");
    tray.setContextMenu(trayMenu());
    tray.on("click", showMainWindow);
    tray.on("double-click", showMainWindow);
  } catch (error) {
    // A desktop without a tray host must not break the window lifecycle; the
    // close handler checks tray before hiding the window.
    console.warn("Tray unavailable", error);
    tray = null;
  }
}

/**
 * Keeps the tray in step with the behavior mirror: the icon exists only while
 * close-to-tray is on, and its menu is rebuilt when the app locale changes.
 */
function syncTray(): void {
  if (!closeToTray()) {
    tray?.destroy();
    tray = null;
    return;
  }
  if (tray) tray.setContextMenu(trayMenu());
  else createTray();
}

setShellSync(syncTray);

function openExternalUrl(url: string): void {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return;
    void shell.openExternal(parsed.toString());
  } catch {
    // Invalid or unsupported URLs are ignored rather than handed to the OS.
  }
}

function hardenWindow(window: BrowserWindow): void {
  window.webContents.setWindowOpenHandler(({ url }) => {
    openExternalUrl(url);
    return { action: "deny" };
  });

  window.webContents.on("will-navigate", (event, url) => {
    if (url !== window.webContents.getURL()) {
      event.preventDefault();
    }
  });

  window.webContents.on("will-attach-webview", (event) => {
    event.preventDefault();
  });

  if (isDevelopment) {
    window.webContents.on("before-input-event", (event, input) => {
      const isDevToolsShortcut =
        input.key === "F12" ||
        (input.control && input.shift && input.key.toLowerCase() === "i") ||
        (input.meta && input.alt && input.key.toLowerCase() === "i");

      if (isDevToolsShortcut) {
        window.webContents.toggleDevTools();
        event.preventDefault();
      }
    });
  }
}

async function createWindow(): Promise<void> {
  const window = new BrowserWindow({
    width: 1400,
    height: 940,
    minWidth: 960,
    minHeight: 640,
    show: false,
    title: "Maax",
    // VSCode-style custom frame on Windows/Linux: the renderer draws its own
    // title bar (drag region + window controls). macOS keeps native traffic lights.
    ...(process.platform === "darwin" ? {} : { frame: false }),
    backgroundColor: "#1b1b1b",
    autoHideMenuBar: true,
    // Set the window icon on Windows too: the frameless window must not fall
    // back to the stock Electron logo when no AUMID shortcut supplies an icon
    // (dev runs and the unpacked build).
    ...(process.platform === "darwin" ? {} : { icon: appIcon }),
    webPreferences: {
      preload: join(__dirname, "../preload/index.js"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      // The startup benchmark must receive frame callbacks even if the window
      // opens behind another one; normal runs keep Chromium's throttling.
      backgroundThrottling: !bootTraceEnabled,
      spellcheck: false,
    },
  });

  mainWindow = window;

  bootTrace("window-created");
  attachRendererBootTrace(window.webContents);
  window.webContents.on("dom-ready", () => bootTrace("dom-ready"));
  window.webContents.on("did-finish-load", () => bootTrace("did-finish-load"));
  window.once("ready-to-show", () => bootTrace("ready-to-show"));

  window.on("close", (event) => {
    if (quitting || !closeToTray() || tray === null) return;
    event.preventDefault();
    window.hide();
    if (!trayHintShown && Notification.isSupported()) {
      trayHintShown = true;
      const zh = shellLocale() === "zh-CN";
      new Notification({
        title: zh ? "MAAX 仍在运行" : "MAAX is still running",
        body: zh
          ? "定时任务会继续执行；从托盘图标可以重新打开窗口。"
          : "Scheduled runs continue. Reopen the window from the tray icon.",
      }).show();
    }
  });

  window.on("closed", () => {
    if (mainWindow === window) mainWindow = null;
  });

  hardenWindow(window);

  if (isDevelopment) {
    window.webContents.on("console-message", (event) => {
      console.log(`[renderer:${event.level}] ${event.message} (${event.sourceId}:${event.lineNumber})`);
    });
  }

  const rendererUrl = process.env.ELECTRON_RENDERER_URL;
  bootTrace("load-start", { url: isDevelopment && rendererUrl ? rendererUrl : "file:index.html" });

  if (isDevelopment && rendererUrl) {
    await window.loadURL(rendererUrl);
  } else {
    await window.loadFile(
      join(__dirname, "../renderer/index.html"),
      bootTraceEnabled ? { query: { bootTrace: "1" } } : undefined,
    );
  }

  bootTrace("load-resolved");

  // Showing on did-finish-load instead of ready-to-show removes a compositor
  // round trip: hidden windows throttle frame production, so ready-to-show can
  // lag the first paint by >100ms on Wayland. The window background already
  // matches the app shell, so there is no white flash.
  window.show();
  bootTrace("window-shown");
}

/**
 * Electron capabilities the services take as data, which is what lets every one
 * of them run in a plain node test. The copy and the button order stay inside
 * `core-installer`; only the window attachment lives here.
 */
const coreInstallerHost: CoreInstallerHost = {
  // Read once: only a packaged build ignores the MAAX_* download overrides.
  isPackaged: app.isPackaged,
  showMessageBox: async (options) => {
    const window = BrowserWindow.getFocusedWindow();
    return window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options);
  },
};

/** `nativeImage` decoding for `operator-library`; services do not import Electron. */
const operatorImages: OperatorImageSource = {
  avatar: (path) => {
    const image = nativeImage.createFromPath(path);
    return image.isEmpty() ? undefined : image.resize({ width: 40, height: 40 }).toDataURL();
  },
};

/**
 * The main-process composition root: every service is created once, in
 * dependency order, and wired by argument. This function *is* the object graph,
 * so a test can build the same one over a temp directory.
 *
 * Building it starts the application's schedule timers, which is why it runs on
 * ready and after `primeAdbServer`: nothing may own the ADB daemon yet.
 */
async function createServices(): Promise<MainServices> {
  const paths = createPaths(app.getPath("userData"));
  const bus = createEventBus();
  const settings = await createSettings({ paths, bus });
  const registry = await createCoreRegistry({ paths });
  const downloader = createDownloader();
  const installer = await createCoreInstaller({
    paths,
    registry,
    settings,
    bus,
    downloader,
    host: coreInstallerHost,
  });
  const workspace = await createWorkspace({ paths });
  const history = await createRunHistory({ paths });
  const schedules = await createScheduleStore({ paths });
  const copilotSetup = await createCopilotSetup({ paths });
  const toolData = await createToolData({ paths, registry, settings });
  const resourceUpdater = await createResourceUpdater({ paths, downloader });
  const prts = createPrtsLibrary({ paths });
  const operators = createOperatorLibrary({ settings, registry, images: operatorImages });
  const stages = createStageCatalogService({ settings });
  const application = await createApplication({
    paths,
    bus,
    settings,
    registry,
    installer,
    workspace,
    history,
    schedules,
    copilotSetup,
    toolData,
    resourceUpdater,
    prts,
    operators,
    stages,
  });
  return { application, bus };
}

async function shutdown(): Promise<void> {
  if (quitting) return;
  quitting = true;
  try {
    // Stopping every core host (and releasing the ADB server this app started)
    // is the whole teardown: there is no runtime left to dispose.
    await services?.application.shutdown();
  } catch (error) {
    console.error("Failed to shut down cleanly", error);
  } finally {
    tray?.destroy();
    tray = null;
    app.quit();
  }
}

const hasSingleInstanceLock = app.requestSingleInstanceLock();

if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    showMainWindow();
  });

  void app
    .whenReady()
    .then(async () => {
      bootTrace("app-ready");
      // Decide ADB daemon ownership before anything — a core host included —
      // can start one; see `makeAdbServerTracker`.
      primeAdbServer();
      // Only the installed build owns the packaged AppUserModelID. A dev run
      // uses the stock electron.exe; claiming the production AUMID there makes
      // Windows pair its Start Menu "Electron" shortcut with the installed app,
      // and the taskbar then shows that shortcut's Electron icon.
      if (app.isPackaged) app.setAppUserModelId("app.maax.desktop");
      services = await createServices();
      bootTrace("services-created");
      registerIpcHandlers(services.application, () => mainWindow, services.bus);
      bootTrace("ipc-registered");

      session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
      session.defaultSession.setPermissionCheckHandler(() => false);

      await createWindow();

      app.on("activate", () => {
        if (BrowserWindow.getAllWindows().length === 0) {
          void createWindow();
        } else {
          showMainWindow();
        }
      });
    })
    .catch((cause: unknown) => {
      console.error("Failed to start Maax:", cause);
      app.quit();
    });
}

app.on("web-contents-created", (_event, contents) => {
  contents.on("will-attach-webview", (event) => {
    event.preventDefault();
  });
});

app.on("before-quit", (event) => {
  if (quitting) return;
  event.preventDefault();
  void shutdown();
});

// A dev run is stopped with Ctrl+C (SIGINT) or by the supervising process
// (SIGTERM), and neither raises "before-quit". Route them through the same
// shutdown so cleanup such as stopping the ADB server this app started runs.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    // A second signal means the first cleanup stalled; do not trap the run in
    // the shutdown path, where `before-quit` no longer fires either.
    if (quitting) {
      app.exit(1);
      return;
    }
    void shutdown();
  });
}

app.on("window-all-closed", () => {
  // A destroyed window is not a quit request while tray mode is enabled; the
  // tray can recreate it. Window-manager closes are prevented in the close
  // handler, so this covers programmatic closes too.
  if (closeToTray() && tray !== null) return;
  if (process.platform !== "darwin") {
    app.quit();
  }
});
