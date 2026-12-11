import { objectOnly } from "./ark";
import { type } from "arktype";

/**
 * Shared contracts between the Electron main process and the sandboxed
 * renderer. Everything that crosses the contextBridge boundary is decoded on
 * both sides; TypeScript types are derived from these schemas rather than
 * declared twice.
 */

/* -------------------------------------------------------------------------- */
/* Runtime + preferences                                                      */
/* -------------------------------------------------------------------------- */

export const RuntimeInfoSchema = type({
  app: {
    name: "string >= 1",
    version: "string >= 1",
    packaged: "boolean",
    locale: "string >= 1",
  },
  versions: {
    electron: "string >= 1",
    chromium: "string >= 1",
    node: "string >= 1",
    v8: "string >= 1",
  },
  system: {
    platform: "string >= 1",
    arch: "string >= 1",
    release: "string >= 1",
    cpuCount: "number.integer > 0",
    totalMemoryBytes: "number.integer > 0",
    timezone: "string >= 1",
  },
  security: {
    sandbox: "boolean",
    contextIsolation: "boolean",
    nodeIntegration: "boolean",
  },
});
export type RuntimeInfo = typeof RuntimeInfoSchema.infer;

export const ThemeSchema = type("'dark' | 'light' | 'system'");
export type Theme = typeof ThemeSchema.infer;

export const LocaleSchema = type("'zh-CN' | 'en-US'");
export type Locale = typeof LocaleSchema.infer;

export const ClientTypeSchema = type("'Official' | 'Bilibili' | 'txwy' | 'YoStarEN' | 'YoStarJP' | 'YoStarKR'");
export type ClientType = typeof ClientTypeSchema.infer;

export const TouchModeSchema = type("'minitouch' | 'maatouch' | 'adb'");
export type TouchMode = typeof TouchModeSchema.infer;

export const AppSettingsSchema = type({
  theme: ThemeSchema,
  locale: LocaleSchema,
  "activeCoreId?": "string",
  adbPath: "string",
  clientType: ClientTypeSchema,
  touchMode: TouchModeSchema,
  connectionConfig: "string",
  confirmBeforeDownload: "boolean",
  notifyOnComplete: "boolean",
  closeToTray: "boolean",
  developerMode: "boolean",
});
export type AppSettings = typeof AppSettingsSchema.infer;

export const AppSettingsPatchSchema = type({
  "theme?": ThemeSchema,
  "locale?": LocaleSchema,
  "activeCoreId?": "string | null",
  "adbPath?": "string",
  "clientType?": ClientTypeSchema,
  "touchMode?": TouchModeSchema,
  "connectionConfig?": "string",
  "confirmBeforeDownload?": "boolean",
  "notifyOnComplete?": "boolean",
  "closeToTray?": "boolean",
  "developerMode?": "boolean",
}).narrow(objectOnly);
export type AppSettingsPatch = typeof AppSettingsPatchSchema.infer;

export const DEFAULT_SETTINGS: AppSettings = {
  theme: "dark",
  locale: "zh-CN",
  adbPath: "",
  clientType: "Official",
  touchMode: "maatouch",
  connectionConfig: "General",
  confirmBeforeDownload: true,
  notifyOnComplete: true,
  closeToTray: true,
  developerMode: false,
};

/* -------------------------------------------------------------------------- */
/* Core versions                                                              */
/* -------------------------------------------------------------------------- */

export const CoreSourceSchema = type("'download' | 'import' | 'development'");
export type CoreSource = typeof CoreSourceSchema.infer;

export const CoreChannelSchema = type("'stable' | 'beta' | 'alpha' | 'local'");
export type CoreChannel = typeof CoreChannelSchema.infer;

export const CoreStatusSchema = type("'ready' | 'missing' | 'broken'");
export type CoreStatus = typeof CoreStatusSchema.infer;

export const CoreInfoSchema = type({
  id: "string >= 1",
  label: "string >= 1",
  version: "string",
  channel: CoreChannelSchema,
  source: CoreSourceSchema,
  root: "string >= 1",
  libPath: "string >= 1",
  resourcePath: "string >= 1",
  managed: "boolean",
  status: CoreStatusSchema,
  "sizeBytes?": "number",
  /** `resource/version.json` → `last_updated`, absent when unreadable. */
  "resourceStamp?": "string",
});
export type CoreInfo = typeof CoreInfoSchema.infer;

/* -------------------------------------------------------------------------- */
/* Resource updates                                                           */
/* -------------------------------------------------------------------------- */

export const CoreReleaseCheckSchema = type({
  "current?": "string",
  "latest?": "string",
  "publishedAt?": "number",
  "sizeBytes?": "number",
  available: "boolean",
});
export type CoreReleaseCheck = typeof CoreReleaseCheckSchema.infer;

export const ResourceBackupSchema = type({
  id: "string >= 1",
  stamp: "string",
  createdAt: "number",
  files: "number.integer",
  bytes: "number",
});
export type ResourceBackup = typeof ResourceBackupSchema.infer;

export const ResourceStatusSchema = type({
  coreId: "string >= 1",
  "stamp?": "string",
  backups: ResourceBackupSchema.array().readonly(),
});
export type ResourceStatus = typeof ResourceStatusSchema.infer;

export const ResourceCheckSchema = type({
  coreId: "string >= 1",
  "local?": "string",
  "remote?": "string",
  available: "boolean",
});
export type ResourceCheck = typeof ResourceCheckSchema.infer;

export const CopilotFileSchema = type({
  filename: "string >= 1",
  name: "string >= 1",
});
export type CopilotFile = typeof CopilotFileSchema.infer;

/** The three MaaCore copilot task families. */
export const CopilotKindSchema = type("'normal' | 'sss' | 'paradox'");
export type CopilotKind = typeof CopilotKindSchema.infer;

/** Which difficulties one batch row will attempt; both may be checked. */
export const CopilotModeSelectionSchema = type({
  normal: "boolean",
  raid: "boolean",
});
export type CopilotModeSelection = typeof CopilotModeSelectionSchema.infer;

/**
 * One entry of a copilot batch, one row per downloaded file.
 *
 * A normal assignment carries the difficulties it should run in; both unchecked
 * means the row is skipped. `isRaid` and `enabled` only exist so batches saved
 * before the two checkboxes still decode — the helpers in `copilot-mode` fold
 * them into `modes` and normalise the row on the way in.
 *
 * `kind` is optional so a batch saved before type detection still decodes as
 * a normal assignment. SSS and paradox rows keep the plain `enabled` switch.
 */
export const CopilotItemSchema = type({
  id: "string >= 1",
  copilotId: "number",
  filename: "string >= 1",
  stage: "string",
  title: "string",
  "modes?": CopilotModeSelectionSchema,
  /** Retired single-mode flag, folded into `modes`. */
  "isRaid?": "boolean",
  "kind?": CopilotKindSchema,
  /** SSS/paradox switch; a retired normal row uses it only for migration. */
  "enabled?": "boolean",
});
export type CopilotItem = typeof CopilotItemSchema.infer;

export const CopilotOperatorSchema = type({
  name: "string",
  role: "string",
  skill: "number.integer",
  "elite?": "number.integer",
  "level?": "number.integer",
  "module?": "number.integer",
  "potential?": "number.integer",
});
export type CopilotOperator = typeof CopilotOperatorSchema.infer;

/** An interchangeable operator group; any listed candidate satisfies it. */
export const CopilotGroupSchema = type({
  name: "string",
  operators: CopilotOperatorSchema.array().readonly(),
});
export type CopilotGroup = typeof CopilotGroupSchema.infer;

/**
 * What a downloaded assignment file carries besides its batch entry: the
 * author's notes, fixed operators, alternative groups and the minimum MaaCore
 * version. Kept separate from `CopilotSearchItem` because it comes from the
 * local JSON, not from a PRTS search response.
 */
export const CopilotDetailSchema = type({
  details: "string",
  operators: CopilotOperatorSchema.array().readonly(),
  groups: CopilotGroupSchema.array().readonly(),
  minimumRequired: "string",
});
export type CopilotDetail = typeof CopilotDetailSchema.infer;

export const CopilotSearchItemSchema = type({
  id: "number",
  title: "string",
  details: "string",
  stage: "string",
  /** Display code from the level catalogue, empty when unknown. */
  stageCode: "string",
  difficulty: "number.integer",
  operators: CopilotOperatorSchema.array().readonly(),
  groups: CopilotGroupSchema.array().readonly(),
  uploader: "string",
  uploaderId: "string",
  views: "number",
  hotScore: "number",
  ratingLevel: "number.integer",
  minimumRequired: "string",
});
export type CopilotSearchItem = typeof CopilotSearchItemSchema.infer;

export const CopilotSearchResultSchema = type({
  page: "number.integer",
  total: "number.integer",
  hasNext: "boolean",
  items: CopilotSearchItemSchema.array().readonly(),
});
export type CopilotSearchResult = typeof CopilotSearchResultSchema.infer;

/** One PRTS copilot set; the ids are ordered and each is fetched separately. */
export const CopilotSetSchema = type({
  id: "number",
  name: "string",
  description: "string",
  creator: "string",
  creatorId: "string",
  copilotIds: type("number[]").readonly(),
  createTime: "string",
  updateTime: "string",
});
export type CopilotSet = typeof CopilotSetSchema.infer;

export const CopilotSetSearchResultSchema = type({
  total: "number.integer",
  hasNext: "boolean",
  items: CopilotSetSchema.array().readonly(),
});
export type CopilotSetSearchResult = typeof CopilotSetSearchResultSchema.infer;

export const OperatorEntrySchema = type({
  id: "string",
  /** Chinese name; this is what the PRTS `operator` filter expects. */
  name: "string",
  nameEn: "string",
  rarity: "number.integer",
  profession: "string",
});
export type OperatorEntry = typeof OperatorEntrySchema.infer;

/**
 * One operator offered by the Roguelike starting-operator picker: the catalogue
 * entry plus whether MAA recommends it for the current theme's opening.
 */
export const RoguelikeOperatorSchema = type({
  id: "string",
  name: "string",
  nameEn: "string",
  rarity: "number.integer",
  profession: "string",
  recommended: "boolean",
});
export type RoguelikeOperator = typeof RoguelikeOperatorSchema.infer;

/** A downscaled avatar from the active core's `resource/template/avatar`. */
export const OperatorAvatarSchema = type({
  id: "string",
  dataUrl: "string",
});
export type OperatorAvatar = typeof OperatorAvatarSchema.infer;

export const CopilotLevelSchema = type({
  stageId: "string >= 1",
  code: "string",
  name: "string",
  category: "string",
});
export type CopilotLevel = typeof CopilotLevelSchema.infer;

export const CopilotOptionsSchema = type({
  formation: "boolean",
  addTrust: "boolean",
  ignoreRequirements: "boolean",
  useSanityPotion: "boolean",
  supportUnitUsage: "number.integer",
  loopTimes: "number.integer",
  formationIndex: "number.integer",
});
export type CopilotOptions = typeof CopilotOptionsSchema.infer;

export const DEFAULT_COPILOT_OPTIONS: CopilotOptions = {
  formation: true,
  addTrust: false,
  ignoreRequirements: false,
  useSanityPotion: false,
  supportUnitUsage: 0,
  loopTimes: 1,
  formationIndex: 0,
};

export const CopilotSetupSchema = type({
  items: CopilotItemSchema.array().readonly(),
  options: CopilotOptionsSchema,
});
export type CopilotSetup = typeof CopilotSetupSchema.infer;

export const DEFAULT_COPILOT_SETUP: CopilotSetup = {
  items: [],
  options: DEFAULT_COPILOT_OPTIONS,
};

export const CopilotResolveResultSchema = type({
  kind: "'single' | 'set'",
  title: "string",
  items: CopilotItemSchema.array().readonly(),
});
export type CopilotResolveResult = typeof CopilotResolveResultSchema.infer;

export const ResourceApplyResultSchema = type({
  coreId: "string >= 1",
  stamp: "string",
  files: "number.integer",
  bytes: "number",
  "backupId?": "string",
});
export type ResourceApplyResult = typeof ResourceApplyResultSchema.infer;

/* -------------------------------------------------------------------------- */
/* Devices                                                                    */
/* -------------------------------------------------------------------------- */

export const DeviceProfileSchema = type({
  id: "string >= 1",
  name: "string >= 1",
  address: "string >= 1",
  adbPath: "string",
  config: "string",
  clientType: ClientTypeSchema,
  remark: "string",
  "uuid?": "string",
  "activePlanId?": "string",
  createdAt: "number",
  "lastConnectedAt?": "number",
});
export type DeviceProfile = typeof DeviceProfileSchema.infer;

export const DeviceDraftSchema = type({
  name: "string",
  address: "string >= 1",
  adbPath: "string",
  config: "string",
  clientType: ClientTypeSchema,
  remark: "string",
});
export type DeviceDraft = typeof DeviceDraftSchema.infer;

const DevicePatchSchema = type({
  "name?": "string",
  "address?": "string >= 1",
  "adbPath?": "string",
  "config?": "string",
  "clientType?": ClientTypeSchema,
  "remark?": "string",
}).narrow(objectOnly);

export const DeviceUpdateSchema = type({
  id: "string >= 1",
  patch: DevicePatchSchema,
});
export type DeviceUpdate = typeof DeviceUpdateSchema.infer;

export const DeviceStatusSchema = type("'offline' | 'connecting' | 'online' | 'running' | 'error'");
export type DeviceStatus = typeof DeviceStatusSchema.infer;

export const ResolutionSchema = type({
  width: "number.integer",
  height: "number.integer",
});

export const ScreencapCostSchema = type({
  min: "number",
  avg: "number",
  max: "number",
});
export type ScreencapCost = typeof ScreencapCostSchema.infer;
export type Resolution = typeof ResolutionSchema.infer;

export const DeviceViewSchema = type({
  profile: DeviceProfileSchema,
  status: DeviceStatusSchema,
  "engineVersion?": "string",
  "resolution?": ResolutionSchema,
  "screencapCost?": ScreencapCostSchema,
  "lastError?": "string",
});
export type DeviceView = typeof DeviceViewSchema.infer;

/**
 * Emulator family detected from the ADB serial. It only drives the suggested
 * MaaCore connection config; any ADB endpoint can still be added manually.
 */
export const EmulatorKindSchema = type("'mumu' | 'nox' | 'generic'");
export type EmulatorKind = typeof EmulatorKindSchema.infer;

export const DiscoveredDeviceSchema = type({
  serial: "string >= 1",
  state: "string",
  "model?": "string",
  name: "string",
  emulator: EmulatorKindSchema,
  config: "string",
});
export type DiscoveredDevice = typeof DiscoveredDeviceSchema.infer;

export const DeviceDiscoverySchema = type({
  adbPath: "string",
  devices: DiscoveredDeviceSchema.array().readonly(),
  "warning?": "string",
});
export type DeviceDiscovery = typeof DeviceDiscoverySchema.infer;

/* -------------------------------------------------------------------------- */
/* Task plans                                                                 */
/* -------------------------------------------------------------------------- */

export const TaskTypeSchema = type(
  "'StartUp' | 'Fight' | 'Recruit' | 'Infrast' | 'Mall' | 'Award' | 'Roguelike' | 'Reclamation' | 'Copilot' | 'SSSCopilot' | 'ParadoxCopilot' | 'Depot' | 'OperBox' | 'Custom' | 'SingleStep' | 'VideoRecognition' | 'CloseDown'",
);
export type TaskType = typeof TaskTypeSchema.infer;

export const TaskConfigSchema = type({
  id: "string >= 1",
  type: TaskTypeSchema,
  enabled: "boolean",
  name: "string",
  params: type("Record<string, unknown>").narrow(objectOnly),
  createdAt: "number",
});
export type TaskConfig = typeof TaskConfigSchema.infer;

export const TaskPlanSchema = type({
  id: "string >= 1",
  deviceId: "string >= 1",
  name: "string >= 1",
  tasks: TaskConfigSchema.array().readonly(),
  createdAt: "number",
  updatedAt: "number",
});
export type TaskPlan = typeof TaskPlanSchema.infer;

/* -------------------------------------------------------------------------- */
/* Engine + runs                                                              */
/* -------------------------------------------------------------------------- */

export const EnginePhaseSchema = type("'idle' | 'starting' | 'ready' | 'running' | 'crashed' | 'stopped'");
export type EnginePhase = typeof EnginePhaseSchema.infer;

export const EngineInfoSchema = type({
  phase: EnginePhaseSchema,
  "coreId?": "string",
  "coreVersion?": "string",
  sessionCount: "number.integer",
  "message?": "string",
});
export type EngineInfo = typeof EngineInfoSchema.infer;

export const DEFAULT_ENGINE_INFO: EngineInfo = {
  phase: "idle",
  sessionCount: 0,
};

export const RunStatusSchema = type("'idle' | 'preparing' | 'running' | 'completed' | 'stopped' | 'failed'");
export type RunStatus = typeof RunStatusSchema.infer;

export const RunTaskStatusSchema = type("'pending' | 'running' | 'completed' | 'stopped' | 'failed'");
export type RunTaskStatus = typeof RunTaskStatusSchema.infer;

export const RunTaskStateSchema = type({
  taskId: "number",
  configId: "string",
  type: TaskTypeSchema,
  name: "string",
  status: RunTaskStatusSchema,
  "startedAt?": "number",
  "endedAt?": "number",
  "message?": "string",
});
export type RunTaskState = typeof RunTaskStateSchema.infer;

export const RunSnapshotSchema = type({
  id: "string >= 1",
  deviceId: "string >= 1",
  /** Absent for a standalone run such as the copilot tab. */
  "planId?": "string >= 1",
  status: RunStatusSchema,
  startedAt: "number",
  "endedAt?": "number",
  tasks: RunTaskStateSchema.array().readonly(),
  "currentTaskId?": "number",
  "message?": "string",
});
export type RunSnapshot = typeof RunSnapshotSchema.infer;

/* -------------------------------------------------------------------------- */
/* Run history + schedules                                                     */
/* -------------------------------------------------------------------------- */

export const RunHistoryTaskSchema = type({
  type: TaskTypeSchema,
  name: "string",
  status: RunTaskStatusSchema,
  "startedAt?": "number",
  "endedAt?": "number",
});
export type RunHistoryTask = typeof RunHistoryTaskSchema.infer;

export const RunHistoryEntrySchema = type({
  id: "string >= 1",
  deviceId: "string >= 1",
  deviceName: "string",
  "planId?": "string >= 1",
  "planName?": "string",
  /** Terminal status only: completed, stopped or failed. */
  status: RunStatusSchema,
  startedAt: "number",
  endedAt: "number",
  tasks: RunHistoryTaskSchema.array().readonly(),
});
export type RunHistoryEntry = typeof RunHistoryEntrySchema.infer;

export const RunDayStatSchema = type({
  /** Local calendar day, YYYY-MM-DD. */
  date: "string",
  total: "number.integer",
  completed: "number.integer",
  failed: "number.integer",
});
export type RunDayStat = typeof RunDayStatSchema.infer;

export const RunTaskStatSchema = type({
  type: TaskTypeSchema,
  total: "number.integer",
  completed: "number.integer",
  failed: "number.integer",
});
export type RunTaskStat = typeof RunTaskStatSchema.infer;

export const RunStatsSchema = type({
  total: "number.integer",
  completed: "number.integer",
  failed: "number.integer",
  stopped: "number.integer",
  today: "number.integer",
  totalDurationMs: "number",
  byDay: RunDayStatSchema.array().readonly(),
  byTask: RunTaskStatSchema.array().readonly(),
});
export type RunStats = typeof RunStatsSchema.infer;

export const RunHistorySchema = type({
  entries: RunHistoryEntrySchema.array().readonly(),
  stats: RunStatsSchema,
});
export type RunHistory = typeof RunHistorySchema.infer;

/**
 * A daily schedule for one device. The main process checks it while it runs;
 * planId falls back to the device's active plan when absent.
 */
export const ScheduleSchema = type({
  deviceId: "string >= 1",
  "planId?": "string >= 1",
  enabled: "boolean",
  /** Local time in 24h HH:mm form. */
  time: "string",
  /** JavaScript weekday numbers: Sunday = 0. */
  weekdays: type("number.integer[]").readonly(),
  "lastTriggeredAt?": "number",
  "lastStatus?": "'started' | 'skipped' | 'failed'",
  "lastMessage?": "string",
});
export type Schedule = typeof ScheduleSchema.infer;

/* -------------------------------------------------------------------------- */
/* Tools: recruitment, operator box and depot                                 */
/* -------------------------------------------------------------------------- */

export const RecruitmentTagSchema = type({
  /** Chinese tag as stored in recruitment.json; also the key the game uses. */
  name: "string",
  nameEn: "string",
});
export type RecruitmentTag = typeof RecruitmentTagSchema.infer;

export const RecruitmentOperatorSchema = type({
  id: "string",
  name: "string",
  nameEn: "string",
  rarity: "number.integer",
  tags: type("string[]").readonly(),
});
export type RecruitmentOperator = typeof RecruitmentOperatorSchema.infer;

export const RecruitmentDataSchema = type({
  coreId: "string >= 1",
  tags: RecruitmentTagSchema.array().readonly(),
  operators: RecruitmentOperatorSchema.array().readonly(),
  updatedAt: "number",
});
export type RecruitmentData = typeof RecruitmentDataSchema.infer;

export const OperBoxEntrySchema = type({
  id: "string",
  name: "string",
  nameEn: "string",
  rarity: "number.integer",
  own: "boolean",
  "elite?": "number.integer",
  "level?": "number.integer",
  "potential?": "number.integer",
});
export type OperBoxEntry = typeof OperBoxEntrySchema.infer;

export const OperBoxSnapshotSchema = type({
  updatedAt: "number",
  done: "boolean",
  entries: OperBoxEntrySchema.array().readonly(),
});
export type OperBoxSnapshot = typeof OperBoxSnapshotSchema.infer;

export const DepotItemSchema = type({
  itemId: "string",
  name: "string",
  count: "number.integer",
  group: "string",
});
export type DepotItem = typeof DepotItemSchema.infer;

export const DepotSnapshotSchema = type({
  updatedAt: "number",
  done: "boolean",
  items: DepotItemSchema.array().readonly(),
});
export type DepotSnapshot = typeof DepotSnapshotSchema.infer;

export const ToolSnapshotSchema = type({
  "operbox?": OperBoxSnapshotSchema,
  "depot?": DepotSnapshotSchema,
}).narrow(objectOnly);
export type ToolSnapshot = typeof ToolSnapshotSchema.infer;

export const ToolsStateSchema = type({ "[string]": ToolSnapshotSchema }).narrow(objectOnly);
export type ToolsState = typeof ToolsStateSchema.infer;

export const ToolKindSchema = type("'operbox' | 'depot'");
export type ToolKind = typeof ToolKindSchema.infer;

/* -------------------------------------------------------------------------- */
/* Logs + diagnostics                                                         */
/* -------------------------------------------------------------------------- */

export const LogEntrySchema = type({
  at: "number",
  level: "'debug' | 'info' | 'warn' | 'error' | 'success'",
  message: "string",
});
export type LogEntry = typeof LogEntrySchema.infer;

/* -------------------------------------------------------------------------- */
/* Bootstrap + live events                                                    */
/* -------------------------------------------------------------------------- */

export const BootstrapSchema = type({
  runtime: RuntimeInfoSchema,
  settings: AppSettingsSchema,
  cores: CoreInfoSchema.array().readonly(),
  devices: DeviceViewSchema.array().readonly(),
  plans: TaskPlanSchema.array().readonly(),
  engine: EngineInfoSchema,
  copilot: CopilotSetupSchema,
  history: RunHistorySchema,
  schedules: ScheduleSchema.array().readonly(),
  tools: ToolsStateSchema,
});
export type Bootstrap = typeof BootstrapSchema.infer;

export const CoreCallbackEventSchema = type({
  _tag: "'core-callback'",
  sessionId: "string",
  deviceId: "string",
  msg: "number.integer",
  payload: "unknown",
  raw: "string",
  at: "number",
});
export type CoreCallbackEvent = typeof CoreCallbackEventSchema.infer;

export const RunUpdatedEventSchema = type({
  _tag: "'run-updated'",
  run: RunSnapshotSchema,
});
export const DeviceUpdatedEventSchema = type({
  _tag: "'device-updated'",
  device: DeviceViewSchema,
});
export const EngineUpdatedEventSchema = type({
  _tag: "'engine-updated'",
  engine: EngineInfoSchema,
});
export const CoresUpdatedEventSchema = type({
  _tag: "'cores-updated'",
  cores: CoreInfoSchema.array().readonly(),
});
export const PlansUpdatedEventSchema = type({
  _tag: "'plans-updated'",
  plans: TaskPlanSchema.array().readonly(),
});
export const CopilotUpdatedEventSchema = type({
  _tag: "'copilot-updated'",
  copilot: CopilotSetupSchema,
});
export const SettingsUpdatedEventSchema = type({
  _tag: "'settings-updated'",
  settings: AppSettingsSchema,
});
export const HistoryUpdatedEventSchema = type({
  _tag: "'history-updated'",
  history: RunHistorySchema,
});
export const SchedulesUpdatedEventSchema = type({
  _tag: "'schedules-updated'",
  schedules: ScheduleSchema.array().readonly(),
});
export const ToolsUpdatedEventSchema = type({
  _tag: "'tools-updated'",
  deviceId: "string >= 1",
  snapshot: ToolSnapshotSchema,
});
export const LogEventSchema = type({
  _tag: "'log'",
  level: "'debug' | 'info' | 'warn' | 'error'",
  message: "string",
  at: "number",
});
export const ToastEventSchema = type({
  _tag: "'toast'",
  kind: "'info' | 'success' | 'warning' | 'error'",
  title: "string",
  "message?": "string",
});
export const DownloadProgressEventSchema = type({
  _tag: "'download-progress'",
  phase: "'metadata' | 'downloading' | 'extracting' | 'installing' | 'done' | 'failed'",
  received: "number",
  total: "number",
  "message?": "string",
  /** Which operation the bar belongs to; the renderer keeps two bars. */
  "source?": "'core' | 'resource'",
});

export type DownloadProgress = typeof DownloadProgressEventSchema.infer;

export const MaaxEventSchema = CoreCallbackEventSchema.or(RunUpdatedEventSchema)
  .or(DeviceUpdatedEventSchema)
  .or(EngineUpdatedEventSchema)
  .or(CoresUpdatedEventSchema)
  .or(PlansUpdatedEventSchema)
  .or(CopilotUpdatedEventSchema)
  .or(SettingsUpdatedEventSchema)
  .or(HistoryUpdatedEventSchema)
  .or(SchedulesUpdatedEventSchema)
  .or(ToolsUpdatedEventSchema)
  .or(LogEventSchema)
  .or(ToastEventSchema)
  .or(DownloadProgressEventSchema);
export type MaaxEvent = typeof MaaxEventSchema.infer;

/* -------------------------------------------------------------------------- */
/* IPC envelope                                                               */
/* -------------------------------------------------------------------------- */

export const IpcErrorSchema = type({
  tag: "string",
  message: "string",
  "detail?": "string",
});
export type IpcError = typeof IpcErrorSchema.infer;

export const IpcSuccessSchema = type({
  ok: "true",
  value: "unknown",
});

export const IpcFailureSchema = type({
  ok: "false",
  error: IpcErrorSchema,
});

export const IpcEnvelopeSchema = IpcSuccessSchema.or(IpcFailureSchema);
export type IpcEnvelope = typeof IpcEnvelopeSchema.infer;

export const StageCatalogEntrySchema = type({
  value: "string",
  label: "string",
  group: "string",
  groupLabel: "string",
  "tip?": "string",
});
export type StageCatalogEntry = typeof StageCatalogEntrySchema.infer;

export const StageCatalogSchema = type({
  entries: StageCatalogEntrySchema.array().readonly(),
  updatedAt: "number",
  "warning?": "string",
});
export type StageCatalog = typeof StageCatalogSchema.infer;

export const ScreenshotSchema = type({
  png: "Uint8Array",
  width: "number.integer",
  height: "number.integer",
  durationMs: "number",
});
export type Screenshot = typeof ScreenshotSchema.infer;
