import type { Locale, RunStatus, RunTaskStatus } from "./types";
import type { LocalizedText } from "./tasks";

const zh = {
  "nav.overview": "总览",
  "nav.tasks": "任务",
  "nav.copilot": "自动战斗",
  "nav.devices": "设备",
  "nav.settings": "设置",
  "nav.tools": "工具",
  "nav.runs": "计划与记录",

  "overview.subtitle": "把日常交给 MAAX，把时间留给更重要的事。",
  "overview.connectingHint": "正在连接设备，请稍候…",
  "overview.noPlanHint": "先在任务页创建一个任务计划。",
  "overview.noEnabledHint": "先在任务页启用至少一个任务。",
  "overview.noDevice": "还没有设备",
  "overview.noDeviceHint": "添加模拟器或 ADB 设备后即可开始。",
  "overview.noCore": "未安装核心",
  "overview.noCoreHint": "导入本地核心或从官方源下载。",
  "overview.planSummary": "任务队列",
  "overview.activityEmpty": "连接设备并运行任务后，日志会显示在这里。",
  "overview.noRun": "还没有运行记录",
  "tasks.running": "运行中",
  "copilot.normal": "普通",
  "copilot.raid": "突袭",
  "copilot.tough": "磨难",
  "copilot.hazard": "险地",
  "log.copilotNavigation": "关卡导航未找到目标关卡：请确认已进入关卡地图界面，并检查关卡是否已解锁。",
  "tasks.noEnabled": "没有启用的任务。",
  "tasks.pending": "等待",
  "tasks.completed": "完成",
  "tasks.failed": "失败",
  "tasks.stopped": "已停止",
  "setup.title": "欢迎使用 MAAX",
  "setup.subtitle": "三步启动你的第一套自动化任务。",
  "setup.step1": "安装 MaaCore",
  "setup.step1Hint": "导入本地版本，或从官方 GitHub Release 下载。",
  "setup.step2": "添加设备",
  "setup.step2Hint": "填写 ADB 地址与连接配置。",
  "setup.step3": "开始任务",
  "setup.step3Hint": "连接设备后运行默认任务队列。",
  "setup.import": "导入核心",
  "setup.addDevice": "添加设备",
  "setup.connect": "连接设备",
  "setup.done": "已完成",
  "log.taskStart": "开始任务链",
  "log.taskDone": "任务链完成",
  "log.taskError": "任务链出错",
  "log.taskStopped": "任务链停止",
  "log.allDone": "任务队列结束",
  "log.connection": "连接信息",
  "log.screencapCost": "截图耗时统计",
  "log.screencapAverage": "平均",
  "log.screencapRange": "范围",
  "log.screencapFailures": "失败次数",
  "log.screencapCapture": "截图",
  "log.callbackFailed": "失败",
  "log.screencapMethod": "截图方式",
  "log.instanceDestroyed": "实例已销毁",
  "log.async": "异步调用",
  "log.subtask": "子任务",
  "log.raw": "原始事件",
  "log.recruitError": "公开招募出错",
  "log.dropError": "掉落识别出错",
  "log.startGameError": "启动客户端失败",
  "log.stopGameError": "关闭客户端失败",
  "log.depotError": "仓库模板加载失败",
  "log.copilotLoaded": "作业已加载",
  "log.copilotFileReadError": "作业文件无法被 MaaCore 解析：请检查干员练度/模组要求，或换一份作业",
  "log.copilotStageUnsupported": "作业关卡不受支持",
  "log.copilotUserAdditionalInvalid": "自定义干员无效",
  "log.copilotOperboxParseFailed": "干员数据解析失败，无法自动编队",
  "log.copilotMissingOperators": "缺少编队干员",
  "log.copilotOperMissing": "未拥有",
  "log.copilotOperUnchecked": "未选中",
  "log.copilotOperUnavailable": "不满足要求",
  "log.copilotChainError":
    "MaaCore 未返回具体原因：请确认已进入目标章节地图、关卡已开放，且普通/磨难/险地/突袭难度与作业一致；手动开始时请确认已停在编队界面",
  "log.unsupportedLevel": "不支持的关卡",
  "log.formationOperUnavailable": "干员不满足编队要求",
  "log.formationParseFailed": "编队数据解析失败",
  "log.detail.dropTotal": "本次掉落",
  "log.detail.noDrop": "无掉落",
  "log.detail.turns": "轮数",
  "log.detail.annihilation": "剿灭周进度",
  "log.detail.recruit": "公开招募",
} as const;

type MessageKey = keyof typeof zh;

const en: Record<MessageKey, string> = {
  "nav.overview": "Overview",
  "nav.tasks": "Tasks",
  "nav.copilot": "Copilot",
  "nav.devices": "Devices",
  "nav.settings": "Settings",
  "nav.tools": "Tools",
  "nav.runs": "Schedules & history",

  "overview.subtitle": "Let MAAX handle the routine and keep your time for what matters.",
  "overview.connectingHint": "Connecting to the device…",
  "overview.noPlanHint": "Create a task plan on the Tasks page first.",
  "overview.noEnabledHint": "Enable at least one task on the Tasks page first.",
  "overview.noDevice": "No devices yet",
  "overview.noDeviceHint": "Add an emulator or ADB device to begin.",
  "overview.noCore": "No core installed",
  "overview.noCoreHint": "Import a local core or download one from the official source.",
  "overview.planSummary": "Task queue",
  "overview.activityEmpty": "Logs from connected devices will appear here.",
  "overview.noRun": "No runs yet",
  "tasks.running": "Running",
  "copilot.normal": "Normal",
  "copilot.raid": "Raid",
  "copilot.tough": "Adverse",
  "copilot.hazard": "Hazard",
  "log.copilotNavigation":
    "Stage navigation could not find the target stage. Confirm you are on the stage map and that the stage is unlocked.",
  "tasks.noEnabled": "No tasks are enabled.",
  "tasks.pending": "Pending",
  "tasks.completed": "Completed",
  "tasks.failed": "Failed",
  "tasks.stopped": "Stopped",
  "setup.title": "Welcome to MAAX",
  "setup.subtitle": "Three steps to your first automated queue.",
  "setup.step1": "Install MaaCore",
  "setup.step1Hint": "Import a local build or download one from the official GitHub release.",
  "setup.step2": "Add a device",
  "setup.step2Hint": "Enter an ADB address and connection profile.",
  "setup.step3": "Start the queue",
  "setup.step3Hint": "Connect the device, then run the default plan.",
  "setup.import": "Import core",
  "setup.addDevice": "Add device",
  "setup.connect": "Connect device",
  "setup.done": "Done",
  "log.taskStart": "Task chain started",
  "log.taskDone": "Task chain completed",
  "log.taskError": "Task chain error",
  "log.taskStopped": "Task chain stopped",
  "log.allDone": "Task queue finished",
  "log.connection": "Connection",
  "log.screencapCost": "Capture timing",
  "log.screencapAverage": "Average",
  "log.screencapRange": "Range",
  "log.screencapFailures": "Failures",
  "log.screencapCapture": "Capture",
  "log.callbackFailed": "Failed",
  "log.screencapMethod": "Screencap method",
  "log.instanceDestroyed": "Instance destroyed",
  "log.async": "Async call",
  "log.subtask": "Subtask",
  "log.raw": "Raw event",
  "log.recruitError": "Recruitment failed",
  "log.dropError": "Drop recognition failed",
  "log.startGameError": "Failed to start the game",
  "log.stopGameError": "Failed to close the game",
  "log.depotError": "Depot template failed to load",
  "log.copilotLoaded": "Assignment loaded",
  "log.copilotFileReadError":
    "MaaCore could not parse the assignment file. Check its operator requirements or use another assignment.",
  "log.copilotStageUnsupported": "Unsupported assignment stage",
  "log.copilotUserAdditionalInvalid": "Invalid custom operator",
  "log.copilotOperboxParseFailed": "Operator data could not be parsed for auto formation",
  "log.copilotMissingOperators": "Formation operators missing",
  "log.copilotOperMissing": "not owned",
  "log.copilotOperUnchecked": "not selected",
  "log.copilotOperUnavailable": "requirements not met",
  "log.copilotChainError":
    "MaaCore reported no reason: check the target chapter map, an unlocked stage, and a normal/adverse/hazard/raid difficulty that matches the assignment; with manual start, check that you are on the formation screen",
  "log.unsupportedLevel": "Unsupported stage",
  "log.formationOperUnavailable": "Operator does not meet formation requirements",
  "log.formationParseFailed": "Formation data could not be parsed",
  "log.detail.dropTotal": "Total drops",
  "log.detail.noDrop": "No drops",
  "log.detail.turns": "Runs",
  "log.detail.annihilation": "Weekly Annihilation",
  "log.detail.recruit": "Recruitment",
};

export function t(locale: Locale, key: MessageKey): string {
  return locale === "en-US" ? en[key] : zh[key];
}

export function pick(locale: Locale, value: LocalizedText): string {
  return locale === "en-US" ? value.en : value.zh;
}

export const runStatusKey = (status: RunStatus): MessageKey => {
  switch (status) {
    case "preparing":
    case "idle":
      return "tasks.pending";
    case "running":
      return "tasks.running";
    case "completed":
      return "tasks.completed";
    case "stopped":
      return "tasks.stopped";
    case "failed":
      return "tasks.failed";
    default:
      return "tasks.pending";
  }
};

export const runTaskStatusKey = (status: RunTaskStatus): MessageKey => {
  switch (status) {
    case "running":
      return "tasks.running";
    case "completed":
      return "tasks.completed";
    case "failed":
      return "tasks.failed";
    case "stopped":
      return "tasks.stopped";
    default:
      return "tasks.pending";
  }
};
