// UI projections of Rust data. The Rust profile and extension validate persisted values.

export type Theme = "dark" | "light" | "system";

export type Locale = "zh-CN" | "en-US";

export type ClientType = "Official" | "Bilibili" | "txwy" | "YoStarEN" | "YoStarJP" | "YoStarKR";

type TouchMode = "minitouch" | "maatouch" | "adb";

export interface AppSettings {
  theme: Theme;
  locale: Locale;
  activeCoreId?: string;
  adbPath: string;
  clientType: ClientType;
  touchMode: TouchMode;
  connectionConfig: string;
  confirmBeforeDownload: boolean;
  notifyOnComplete: boolean;
  closeToTray: boolean;
  developerMode: boolean;
}

type CoreChannel = "stable" | "beta" | "alpha" | "local";

type CoreSource = "download" | "import" | "development";

type CoreStatus = "ready" | "missing" | "broken";

export interface CoreInfo {
  id: string;
  label: string;
  version: string;
  channel: CoreChannel;
  source: CoreSource;
  root: string;
  libPath: string;
  resourcePath: string;
  managed: boolean;
  status: CoreStatus;
  sizeBytes?: number;
  /** `resource/version.json` → `last_updated`, absent when unreadable. */
  resourceStamp?: string;
}

export interface DeviceDraft {
  name: string;
  address: string;
  adbPath: string;
  config: string;
  clientType: ClientType;
  remark: string;
}

export interface DeviceProfile extends DeviceDraft {
  id: string;
  uuid?: string;
  activePlanId?: string;
  createdAt: number;
  lastConnectedAt?: number;
}

export type TaskType =
  | "StartUp"
  | "Fight"
  | "Recruit"
  | "Infrast"
  | "Mall"
  | "Award"
  | "Roguelike"
  | "Reclamation"
  | "Copilot"
  | "SSSCopilot"
  | "ParadoxCopilot"
  | "Depot"
  | "OperBox"
  | "Custom"
  | "SingleStep"
  | "VideoRecognition"
  | "CloseDown";

export interface TaskConfig {
  id: string;
  type: TaskType;
  enabled: boolean;
  name: string;
  params: Record<string, unknown>;
  createdAt: number;
}

export interface TaskPlan {
  id: string;
  deviceId: string;
  name: string;
  tasks: readonly TaskConfig[];
  createdAt: number;
  updatedAt: number;
}

export interface RoguelikeOperator {
  id: string;
  name: string;
  nameEn: string;
  rarity: number;
  profession: string;
  recommended: boolean;
}

export type CopilotKind = "normal" | "sss" | "paradox";

export interface CopilotModeSelection {
  readonly normal: boolean;
  readonly raid: boolean;
}

export interface CopilotItem {
  id: string;
  copilotId: number;
  filename: string;
  stage: string;
  title: string;
  modes?: CopilotModeSelection;
  /** Retired single-mode flag, folded into `modes`. */
  isRaid?: boolean;
  kind?: CopilotKind;
  /** SSS/paradox switch; a retired normal row uses it only for migration. */
  enabled?: boolean;
}

export interface CopilotOptions {
  formation: boolean;
  addTrust: boolean;
  ignoreRequirements: boolean;
  useSanityPotion: boolean;
  supportUnitUsage: number;
  loopTimes: number;
  formationIndex: number;
}

export interface CopilotSetup {
  items: readonly CopilotItem[];
  options: CopilotOptions;
}

export type RunStatus = "idle" | "preparing" | "running" | "completed" | "stopped" | "failed";

export type RunTaskStatus = "pending" | "running" | "completed" | "stopped" | "failed";

interface RunHistoryTask {
  type: TaskType;
  name: string;
  status: RunTaskStatus;
  startedAt?: number;
  endedAt?: number;
}

export interface RunHistoryEntry {
  id: string;
  deviceId: string;
  deviceName: string;
  planId?: string;
  planName?: string;
  /** Terminal status only: completed, stopped or failed. */
  status: RunStatus;
  startedAt: number;
  endedAt: number;
  tasks: readonly RunHistoryTask[];
}

interface RunDayStat {
  /** Local calendar day, YYYY-MM-DD. */
  date: string;
  total: number;
  completed: number;
  failed: number;
}

export interface RunTaskStat {
  type: TaskType;
  total: number;
  completed: number;
  failed: number;
}

export interface RunStats {
  total: number;
  completed: number;
  failed: number;
  stopped: number;
  today: number;
  totalDurationMs: number;
  byDay: readonly RunDayStat[];
  byTask: readonly RunTaskStat[];
}

export interface Schedule {
  deviceId: string;
  planId?: string;
  enabled: boolean;
  /** Local time in 24h HH:mm form. */
  time: string;
  /** JavaScript weekday numbers: Sunday = 0. */
  weekdays: readonly number[];
  lastTriggeredAt?: number;
  lastStatus?: "started" | "skipped" | "failed";
  lastMessage?: string;
}

export interface RecruitmentOperator {
  id: string;
  name: string;
  nameEn: string;
  rarity: number;
  tags: readonly string[];
}

export interface OperBoxEntry {
  id: string;
  name: string;
  nameEn: string;
  rarity: number;
  own: boolean;
  elite?: number;
  level?: number;
  potential?: number;
}

export interface OperBoxSnapshot {
  updatedAt: number;
  done: boolean;
  entries: readonly OperBoxEntry[];
}

export interface DepotItem {
  itemId: string;
  name: string;
  count: number;
  group: string;
}

export interface DepotSnapshot {
  updatedAt: number;
  done: boolean;
  items: readonly DepotItem[];
}

export interface ToolSnapshot {
  operbox?: OperBoxSnapshot;
  depot?: DepotSnapshot;
}

export type ToolsState = Record<string, ToolSnapshot>;
