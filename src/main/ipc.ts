import "../shared/ark";
import { type } from "arktype";
import { app, BrowserWindow, dialog, ipcMain } from "electron";
import {
  AppSettingsPatchSchema,
  CopilotItemSchema,
  DeviceDraftSchema,
  DeviceUpdateSchema,
  LogEntrySchema,
  ScheduleSchema,
  TaskPlanSchema,
  ToolKindSchema,
} from "../shared/schemas";
import { COMMANDS, IPC_CHANNELS, WINDOW_ACTIONS, type WindowAction } from "../shared/ipc";
import { bootTrace } from "./boot-trace";
import { describeError } from "./errors";
import type { EventBus } from "./events";
import type { ApplicationApi } from "./services/application";

const RootInputSchema = type({ root: "string >= 1" });
const DiscoverDevicesInputSchema = type({ "adbPath?": "string" });
const CoreIdInputSchema = type({ coreId: "string >= 1" });
const IdInputSchema = type({ id: "string >= 1" });
const RunInputSchema = type({
  deviceId: "string >= 1",
  planId: "string >= 1",
});
const CopilotOptionsPatchSchema = type({
  "formation?": "boolean",
  "addTrust?": "boolean",
  "ignoreRequirements?": "boolean",
  "useSanityPotion?": "boolean",
  "supportUnitUsage?": "number.integer",
  "loopTimes?": "number.integer",
  "formationIndex?": "number.integer",
});
const CopilotSearchInputSchema = type({
  "document?": "string",
  "operator?": "string",
  "uploaderId?": "string",
  "stage?": "string",
  "orderBy?": "'hot' | 'views' | 'upload_time'",
  "desc?": "boolean",
  "page?": "number",
  "limit?": "number",
  "language?": "'zh' | 'en'",
});
const CopilotSetSearchInputSchema = type({
  "keyword?": "string",
  "creatorId?": "string",
  "page?": "number",
  "limit?": "number",
});
/** One set can list up to 1000 assignments; asking for more is a bug. */
const CopilotSetItemsInputSchema = type({
  ids: type("number[] <= 1000").readonly(),
});
const RollbackInputSchema = type({
  coreId: "string >= 1",
  backupId: "string >= 1",
});
const ScheduleInputSchema = type({ schedule: ScheduleSchema });
const LogEntriesInputSchema = type({ entries: LogEntrySchema.array().readonly() });
const ToolInputSchema = type({
  deviceId: "string >= 1",
  kind: ToolKindSchema,
});
const PlanInputSchema = type({ plan: TaskPlanSchema });
const CreatePlanInputSchema = type({ deviceId: "string >= 1", name: "string" });
const DuplicatePlanInputSchema = type({ planId: "string >= 1", "name?": "string" });
const RenamePlanInputSchema = type({ planId: "string >= 1", name: "string" });
const DeviceIdInputSchema = type({ deviceId: "string >= 1" });
const PlanIdInputSchema = type({ planId: "string >= 1" });
const ResolveCopilotInputSchema = type({ input: "string" });
const CopilotDetailInputSchema = type({ filename: "string >= 1" });
const CopilotItemsInputSchema = type({ items: CopilotItemSchema.array().readonly() });
const StartCopilotInputSchema = type({ deviceId: "string >= 1", "itemId?": "string >= 1" });
const QueryInputSchema = type({ query: "string" });
const ThemeInputSchema = type({ theme: "string" });
const AvatarIdsInputSchema = type({ ids: type("string[]").readonly() });
const StopRunInputSchema = type({ deviceId: "string" });
const WindowActionSchema = type.enumerated(...Object.values(WINDOW_ACTIONS));

const decode = <A>(schema: { assert: (data: unknown) => A }, input: unknown): A => schema.assert(input);

/**
 * The renderer boundary: one IPC channel in, one envelope out.
 *
 * Payload validation happens at each call site *before* `envelope`, so a bad
 * payload rejects the IPC promise (the renderer reports "command: message")
 * instead of becoming an `ok: false` result. Only what the application does or
 * throws is wrapped.
 */
export function registerIpcHandlers(
  application: ApplicationApi,
  getMainWindow: () => BrowserWindow | null,
  bus: EventBus,
): void {
  const envelope = async (call: () => unknown): Promise<unknown> => {
    try {
      return { ok: true, value: await call() };
    } catch (error) {
      return { ok: false, error: describeError(error) };
    }
  };

  ipcMain.handle(IPC_CHANNELS.command, async (_event, command: string, payload: unknown): Promise<unknown> => {
    switch (command) {
      case COMMANDS.bootstrap: {
        bootTrace("bootstrap-start");
        const result = await envelope(() => application.bootstrap());
        bootTrace("bootstrap-end");
        return result;
      }
      case COMMANDS.updateSettings: {
        const patch = decode(AppSettingsPatchSchema, payload);
        return envelope(() => application.updateSettings(patch));
      }
      case COMMANDS.pickAndAddCore: {
        const window = getMainWindow();
        const result = window
          ? await dialog.showOpenDialog(window, {
              title: "选择 MaaCore 目录",
              buttonLabel: "导入",
              properties: ["openDirectory"],
            })
          : await dialog.showOpenDialog({
              title: "选择 MaaCore 目录",
              buttonLabel: "导入",
              properties: ["openDirectory"],
            });
        if (result.canceled || !result.filePaths[0]) {
          return { ok: true, value: null };
        }
        return envelope(() => application.addCore(result.filePaths[0]!));
      }
      case COMMANDS.addCore: {
        const { root } = decode(RootInputSchema, payload);
        return envelope(() => application.addCore(root));
      }
      case COMMANDS.setActiveCore: {
        const { coreId } = decode(CoreIdInputSchema, payload);
        return envelope(() => application.setActiveCore(coreId));
      }
      case COMMANDS.removeCore: {
        const { coreId } = decode(CoreIdInputSchema, payload);
        return envelope(() => application.removeCore(coreId));
      }
      case COMMANDS.refreshCores:
        return envelope(() => application.refreshCores());
      case COMMANDS.downloadCore:
        return envelope(() => application.downloadCore());
      case COMMANDS.checkCoreUpdate:
        return envelope(() => application.checkCoreUpdate());
      case COMMANDS.repairCore: {
        const { coreId } = decode(CoreIdInputSchema, payload);
        return envelope(() => application.repairCore(coreId));
      }
      case COMMANDS.moveCore: {
        const { coreId } = decode(CoreIdInputSchema, payload);
        return envelope(() => application.moveCore(coreId));
      }
      case COMMANDS.resourceStatus: {
        const { coreId } = decode(CoreIdInputSchema, payload);
        return envelope(() => application.resourceStatus(coreId));
      }
      case COMMANDS.checkResourceUpdate: {
        const { coreId } = decode(CoreIdInputSchema, payload);
        return envelope(() => application.checkResourceUpdate(coreId));
      }
      case COMMANDS.updateResource: {
        const { coreId } = decode(CoreIdInputSchema, payload);
        return envelope(() => application.updateResource(coreId));
      }
      case COMMANDS.rollbackResource: {
        const { coreId, backupId } = decode(RollbackInputSchema, payload);
        return envelope(() => application.rollbackResource(coreId, backupId));
      }
      case COMMANDS.stageCatalog:
        return envelope(() => application.stageCatalog());
      case COMMANDS.discoverDevices: {
        const { adbPath } = decode(DiscoverDevicesInputSchema, payload);
        return envelope(() => application.discoverDevices(adbPath ?? ""));
      }
      case COMMANDS.addDevice: {
        const draft = decode(DeviceDraftSchema, payload);
        return envelope(() => application.addDevice(draft));
      }
      case COMMANDS.updateDevice: {
        const { id, patch } = decode(DeviceUpdateSchema, payload);
        return envelope(() => application.updateDevice(id, patch));
      }
      case COMMANDS.removeDevice: {
        const { id } = decode(IdInputSchema, payload);
        return envelope(() => application.removeDevice(id));
      }
      case COMMANDS.connectDevice: {
        const { id } = decode(IdInputSchema, payload);
        return envelope(() => application.connectDevice(id));
      }
      case COMMANDS.disconnectDevice: {
        const { id } = decode(IdInputSchema, payload);
        return envelope(() => application.disconnectDevice(id));
      }
      case COMMANDS.screenshotDevice: {
        const { id } = decode(IdInputSchema, payload);
        return envelope(() => application.screenshotDevice(id));
      }
      case COMMANDS.savePlan: {
        const { plan } = decode(PlanInputSchema, payload);
        return envelope(() => application.savePlan(plan));
      }
      case COMMANDS.removePlan: {
        const { id } = decode(IdInputSchema, payload);
        return envelope(() => application.removePlan(id));
      }
      case COMMANDS.createPlan: {
        const { deviceId, name } = decode(CreatePlanInputSchema, payload);
        return envelope(() => application.createPlan(deviceId, name));
      }
      case COMMANDS.duplicatePlan: {
        const { planId, name } = decode(DuplicatePlanInputSchema, payload);
        return envelope(() => application.duplicatePlan(planId, name));
      }
      case COMMANDS.renamePlan: {
        const { planId, name } = decode(RenamePlanInputSchema, payload);
        return envelope(() => application.renamePlan(planId, name));
      }
      case COMMANDS.importPlan: {
        const { deviceId } = decode(DeviceIdInputSchema, payload);
        return envelope(() => application.importPlan(deviceId));
      }
      case COMMANDS.exportPlan: {
        const { planId } = decode(PlanIdInputSchema, payload);
        return envelope(() => application.exportPlan(planId));
      }
      case COMMANDS.setActivePlan: {
        const { deviceId, planId } = decode(RunInputSchema, payload);
        return envelope(() => application.setActivePlan(deviceId, planId));
      }
      case COMMANDS.importCopilot:
        return envelope(() => application.importCopilotFile());
      case COMMANDS.pickVideo:
        return envelope(() => application.pickVideoFile());
      case COMMANDS.resolveCopilot: {
        const { input } = decode(ResolveCopilotInputSchema, payload);
        return envelope(() => application.resolveCopilot(input));
      }
      case COMMANDS.readCopilotDetail: {
        const { filename } = decode(CopilotDetailInputSchema, payload);
        return envelope(() => application.readCopilotDetail(filename));
      }
      case COMMANDS.searchCopilot: {
        const params = decode(CopilotSearchInputSchema, payload);
        return envelope(() => application.searchCopilot(params));
      }
      case COMMANDS.searchCopilotSets: {
        const params = decode(CopilotSetSearchInputSchema, payload);
        return envelope(() => application.copilotSetSearch(params));
      }
      case COMMANDS.copilotSetItems: {
        const { ids } = decode(CopilotSetItemsInputSchema, payload);
        return envelope(() => application.copilotSetItems(ids));
      }
      case COMMANDS.searchCopilotLevels: {
        const { query } = decode(QueryInputSchema, payload);
        return envelope(() => application.copilotLevels(query));
      }
      case COMMANDS.updateCopilotOptions: {
        const patch = decode(CopilotOptionsPatchSchema, payload);
        return envelope(() => application.updateCopilotOptions(patch));
      }
      case COMMANDS.setCopilotItems: {
        const { items } = decode(CopilotItemsInputSchema, payload);
        return envelope(() => application.setCopilotItems(items));
      }
      case COMMANDS.startCopilot: {
        const { deviceId, itemId } = decode(StartCopilotInputSchema, payload);
        return envelope(() => application.startCopilot(deviceId, itemId));
      }
      case COMMANDS.searchOperators: {
        const { query } = decode(QueryInputSchema, payload);
        return envelope(() => application.copilotOperators(query));
      }
      case COMMANDS.roguelikeOperators: {
        const { theme } = decode(ThemeInputSchema, payload);
        return envelope(() => application.roguelikeOperators(theme));
      }
      case COMMANDS.operatorAvatars: {
        const { ids } = decode(AvatarIdsInputSchema, payload);
        return envelope(() => application.operatorAvatars(ids));
      }
      case COMMANDS.startRun: {
        const { deviceId, planId } = decode(RunInputSchema, payload);
        return envelope(() => application.startRun(deviceId, planId));
      }
      case COMMANDS.stopRun: {
        const { deviceId } = decode(StopRunInputSchema, payload);
        return envelope(() => application.stopRun(deviceId));
      }
      case COMMANDS.runHistory:
        return envelope(() => application.runHistory());
      case COMMANDS.clearHistory:
        return envelope(() => application.clearHistory());
      case COMMANDS.saveSchedule: {
        const { schedule } = decode(ScheduleInputSchema, payload);
        return envelope(() => application.saveSchedule(schedule));
      }
      case COMMANDS.recruitmentData:
        return envelope(() => application.recruitmentData());
      case COMMANDS.startTool: {
        const { deviceId, kind } = decode(ToolInputSchema, payload);
        return envelope(() => application.startTool(deviceId, kind));
      }
      case COMMANDS.exportLogs: {
        const { entries } = decode(LogEntriesInputSchema, payload);
        return envelope(() => application.exportLogs(entries));
      }
      case COMMANDS.exportDiagnostics: {
        const { entries } = decode(LogEntriesInputSchema, payload);
        return envelope(() => application.exportDiagnostics(entries));
      }
      default:
        return {
          ok: false,
          error: { tag: "UnknownCommand", message: `Unknown command: ${command}` },
        };
    }
  });

  // Custom title bar (non-macOS): fire-and-forget frame actions plus the
  // maximize-state push, so the restore glyph follows window-manager changes.
  const isWindowAction = (action: unknown): action is WindowAction => WindowActionSchema.allows(action);
  ipcMain.on(IPC_CHANNELS.window, (_event, action: unknown) => {
    const window = getMainWindow();
    if (!window || !isWindowAction(action)) return;
    switch (action) {
      case WINDOW_ACTIONS.minimize:
        window.minimize();
        break;
      case WINDOW_ACTIONS.toggleMaximize:
        if (window.isMaximized()) window.unmaximize();
        else window.maximize();
        break;
      case WINDOW_ACTIONS.close:
        window.close();
        break;
    }
  });
  ipcMain.handle(IPC_CHANNELS.window, (_event, action: unknown): boolean => {
    if (!isWindowAction(action) || action !== WINDOW_ACTIONS.isMaximized) return false;
    return getMainWindow()?.isMaximized() ?? false;
  });
  app.on("browser-window-created", (_event, created) => {
    const pushState = (): void => {
      if (!created.isDestroyed()) created.webContents.send(IPC_CHANNELS.windowState, created.isMaximized());
    };
    created.on("maximize", pushState);
    created.on("unmaximize", pushState);
  });

  // One bus subscription fans every application event out to the live windows.
  // `bus.on` is synchronous, so the forwarder exists before this returns and no
  // event emitted during boot can be missed.
  bus.on((event) => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) {
        window.webContents.send(IPC_CHANNELS.event, event);
      }
    }
  });
}
