import { Notifications, batch, computed, effect, setColorScheme, signal } from "nsh";
import { Desktop, Exports } from "maax-native";
import type {
  AppSettings,
  CoreInfo,
  DeviceProfile,
  RunHistoryEntry,
  RunTaskStatus,
  Schedule,
  TaskConfig,
  TaskPlan,
} from "../../src/shared/types";
import { runTaskStatusKey, t } from "../../src/shared/i18n";
import { buildMaaTaskParams, firstMissingField } from "../../src/shared/tasks";
import {
  formatCoreCallback,
  formatLogTime,
  type CoreCallback,
  type LogLine,
  type UiLogEntry,
} from "../../src/shared/log-format";
import { locale, tr } from "./locale";
import { flushRecognition, onRecognition } from "./recognition";
import { animate } from "./ui";

export { tr };
export type Page = "overview" | "tasks" | "copilot" | "tools" | "runs" | "devices" | "settings";
interface Workspace {
  devices: DeviceProfile[];
  plans: TaskPlan[];
}
interface Snapshot {
  root: string;
  cores: CoreInfo[];
  profile: { settings: AppSettings; workspace: Workspace; history: RunHistoryEntry[]; schedules: Schedule[] };
}
type Statuses = Record<string, RunTaskStatus>;
interface EventBatch {
  events: CoreCallback[];
  statuses?: Statuses;
  finished?: RunHistoryEntry;
  error?: string;
}

export const page = signal<Page>("overview");
export const ready = signal(false);
export const notice = signal("");
export const logs = signal<UiLogEntry[]>([]);
export const root = signal("");
export const cores = signal<CoreInfo[]>([]);
const config = signal<AppSettings>();
export const settings = () => config()!;
export const workspace = signal<Workspace>({ devices: [], plans: [] });
export const history = signal<RunHistoryEntry[]>([]);
export const historyReady = signal(false);
export const schedules = signal<Schedule[]>([]);
const selected = signal("");
const links = signal<string[]>([]);
const pending = signal<string[]>([]);
const active = signal(new Map<string, Statuses>());
function updateRun(id: string, statuses?: Statuses) {
  const next = new Map(active());
  if (statuses) next.set(id, statuses);
  else next.delete(id);
  active.set(next);
}
export function taskStatus(taskId: string) {
  const statuses = active().get(device()?.id);
  return statuses && Object.hasOwn(statuses, taskId) ? t(locale(), runTaskStatusKey(statuses[taskId])) : "";
}
const commands = signal<string[]>([]);
const polling = new Set<string>();
export const core = () => cores().find((c) => c.id === settings()?.activeCoreId && c.status === "ready");
export const device = () => workspace().devices.find((d) => d.id === selected()) ?? workspace().devices[0];
export const selectDevice = (id: string) => selected.set(id);
export const plan = () =>
  workspace().plans.find((p) => p.id === device()?.activePlanId) ??
  workspace().plans.find((p) => p.deviceId === device()?.id);
export const connected = (id: string) => links().includes(id);
export const connecting = (id: string) => pending().includes(id);
export const online = () => connected(device()?.id);
export const isRunning = (id: string) => active().has(id);
export const running = () => isRunning(device()?.id);
export const busy = () => commands().includes(device()?.id);
export const inUse = () => !!(active().size || pending().length || commands().length);
export const hasConnections = () => !!links().length;
export const coreBusy = signal(false);
export const maintaining = signal(false);

export function navigate(next: Page) {
  if (next !== page()) {
    animate();
    page.set(next);
  }
}

let seq = 0;
function logEntry(line: LogLine, deviceId?: string): UiLogEntry {
  const at = Date.now();
  return { ...line, id: ++seq, at, time: formatLogTime(at), deviceId };
}
function log(line: LogLine, deviceId?: string) {
  logs.update((rows) => [logEntry(line, deviceId), ...rows.slice(0, 499)]);
}
export const describe = (e: unknown) => (e instanceof Error ? e.message : String(e));
export function report(error: unknown) {
  const message = describe(error);
  notice.set(message);
  log({ level: "error", message });
}

export async function refreshHistory() {
  // A completion or clear can race the blocking read. Never restore an older snapshot.
  while (ready()) {
    const before = history();
    const rows: RunHistoryEntry[] = JSON.parse(await Desktop.history());
    if (history() !== before) continue;
    history.set(rows);
    historyReady.set(true);
    return;
  }
}
function applySettings(s: AppSettings) {
  config.set(s);
  locale.set(s.locale);
  setColorScheme(s.theme);
}
export async function bootstrap() {
  try {
    const data: Snapshot = JSON.parse(await Desktop.snapshot());
    batch(() => {
      root.set(data.root);
      cores.set(data.cores);
      applySettings(data.profile.settings);
      workspace.set(data.profile.workspace);
      historyReady.set(false);
      history.set(data.profile.history);
      schedules.set(data.profile.schedules);
      notice.set("");
      ready.set(true);
    });
    void checkSchedules();
  } catch (e) {
    report(e);
  }
}

// Commit changes in edit order. A failed older edit may not roll back newer input.
let writes = Promise.resolve();
export async function exportPlan(id: string) {
  await writes;
  return Exports.exportPlan(id);
}
export async function exportLogs(diagnostics: boolean) {
  await writes;
  const entries = logs()
    .slice()
    .reverse()
    .map((row) => new Date(row.at).toISOString() + " [" + row.level.toUpperCase() + "] " + row.message);
  return Exports.logs(entries.join("\n") + "\n", diagnostics);
}
export function persist(action: () => Promise<unknown>, rollback: () => void) {
  const result = writes.then(action).then(
    () => true,
    (e: unknown) => {
      rollback();
      report(e);
      return false;
    },
  );
  writes = result.then(() => {});
  return result;
}
export function saveSettings(patch: Partial<AppSettings>) {
  const old = settings(),
    next = { ...old, ...patch };
  applySettings(next);
  return persist(
    () => Desktop.saveSettings(JSON.stringify(next)),
    () => {
      if (settings() === next) applySettings(old);
    },
  );
}
function validSchedules(rows: Schedule[], data: Workspace) {
  return rows
    .filter((s) => data.devices.some((d) => d.id === s.deviceId))
    .map((s) =>
      s.planId && !data.plans.some((p) => p.deviceId === s.deviceId && p.id === s.planId)
        ? { ...s, enabled: false, planId: undefined }
        : s,
    );
}
export function saveWorkspace(next: Workspace) {
  const old = workspace();
  workspace.set(next);
  return persist(
    async () => {
      await Desktop.saveWorkspace(JSON.stringify(next));
      const clean = validSchedules(schedules(), next);
      if (clean.length !== schedules().length || clean.some((s, i) => s !== schedules()[i])) {
        schedules.set(clean);
        try {
          await Desktop.saveSchedules(JSON.stringify(clean));
        } catch (e) {
          report(e);
        }
      }
    },
    () => {
      if (workspace() === next) workspace.set(old);
    },
  );
}
export function saveSchedule(next: Schedule) {
  const old = schedules();
  const rows = [...old.filter((s) => s.deviceId !== next.deviceId), next];
  schedules.set(rows);
  return persist(
    () => Desktop.saveSchedules(JSON.stringify(rows)),
    () => {
      if (schedules() === rows) schedules.set(old);
    },
  );
}

export async function coreAction(job: () => Promise<unknown>, exclusive = false) {
  if (coreBusy() || (exclusive && inUse())) return;
  coreBusy.set(true);
  maintaining.set(exclusive);
  try {
    if (exclusive) for (const id of links()) if (!(await disconnect(id))) return;
    await job();
    const installed: CoreInfo[] = JSON.parse(await Desktop.cores());
    const firstInstall = !cores().length && installed.length === 1;
    cores.set(installed);
    if (firstInstall && !settings().activeCoreId && installed[0].status === "ready") {
      await saveSettings({ activeCoreId: installed[0].id });
    }
  } catch (e) {
    report(e);
  } finally {
    coreBusy.set(false);
    maintaining.set(false);
  }
}

export async function discover(adbPath: string): Promise<Pick<DeviceProfile, "address" | "config">[]> {
  return JSON.parse(await Desktop.discover(adbPath.trim() || settings().adbPath));
}
export async function capture(id: string): Promise<string> {
  return JSON.parse(await Desktop.capture(id));
}
export async function connect(id: string): Promise<boolean> {
  if (connected(id)) return true;
  if (connecting(id) || maintaining()) return false;
  pending.update((ids) => [...ids, id]);
  try {
    await writes;
    if (!ready()) return false;
    await Desktop.connect(id);
    if (!ready()) return false;
    links.update((ids) => [...ids, id]);
    log({ level: "success", message: tr("设备已连接", "Device connected") }, id);
    const data = workspace();
    await saveWorkspace({
      ...data,
      devices: data.devices.map((d) => (d.id === id ? { ...d, lastConnectedAt: Date.now() } : d)),
    });
    return true;
  } catch (e) {
    report(e);
    return false;
  } finally {
    pending.update((ids) => ids.filter((n) => n !== id));
  }
}
function offline(id: string) {
  links.update((ids) => ids.filter((n) => n !== id));
  updateRun(id);
}
export async function disconnect(id: string): Promise<boolean> {
  if (!connected(id)) return true;
  if (isRunning(id) || connecting(id)) return false;
  try {
    await Desktop.disconnect(id);
    offline(id);
    return true;
  } catch (e) {
    report(e);
    return false;
  }
}

async function launch(d: DeviceProfile, queue: readonly TaskConfig[], planId?: string) {
  const tasks = queue.filter((t) => t.enabled);
  const id = d.id;
  if (!tasks.length) throw new Error(tr("请先启用任务", "Enable a task first"));
  if (!core()) throw new Error(tr("请先安装并选择 MaaCore", "Install and select MaaCore first"));
  if (isRunning(id) || commands().includes(id) || connecting(id) || maintaining())
    throw new Error(tr("设备忙", "Device busy"));
  const batch = tasks.map((task) => {
    const field = firstMissingField(task);
    if (field) throw new Error(task.type + " · " + tr(field.zh, field.en));
    return { ...task, params: buildMaaTaskParams(task, { ...settings(), clientType: d.clientType }) };
  });
  if (!(await connect(id))) throw new Error(notice() || tr("连接失败", "Connection failed"));
  if (isRunning(id) || commands().includes(id)) throw new Error(tr("设备忙", "Device busy"));
  commands.update((ids) => [...ids, id]);
  try {
    await writes;
    if (!ready()) return;
    await Desktop.start(id, planId ?? null, JSON.stringify(batch));
    updateRun(id, Object.fromEntries(tasks.map((task) => [task.id, "pending"])));
    log({ level: "info", message: tr("任务已启动", "Queue started") }, id);
  } catch (e) {
    // A partial append can produce a late stop callback during rollback.
    await disconnect(id);
    await refreshHistory();
    throw e;
  } finally {
    commands.update((ids) => ids.filter((n) => n !== id));
  }
}
export async function start(tasks?: readonly TaskConfig[], planId?: string) {
  try {
    const d = device();
    if (!d) throw new Error(tr("请先添加设备", "Add a device first"));
    await launch(d, tasks ?? plan()?.tasks ?? [], tasks ? planId : plan()?.id);
  } catch (e) {
    report(e);
  }
}
function finish(entry: RunHistoryEntry) {
  updateRun(entry.deviceId);
  history.update((rows) => [entry, ...rows.filter((r) => r.id !== entry.id)].slice(0, 500));
  const failed = entry.status === "failed";
  const message = failed
    ? tr("任务失败", "Run failed")
    : entry.status === "stopped"
      ? tr("已停止", "Stopped")
      : tr("任务完成", "Run complete");
  log({ level: failed ? "error" : "info", message }, entry.deviceId);
  if (settings().notifyOnComplete && entry.status !== "stopped")
    void Notifications.show({ id: entry.id, title: entry.deviceName, body: message }).catch(report);
}
export async function stop() {
  const id = device()?.id;
  if (!isRunning(id) || busy()) return;
  commands.update((ids) => [...ids, id]);
  try {
    const entry: RunHistoryEntry | null = JSON.parse(await Desktop.stop(id));
    if (entry) finish(entry);
    // Retire the host: a late stop callback cannot finish a subsequent queue.
    await disconnect(id);
  } catch (e) {
    report(e);
  } finally {
    commands.update((ids) => ids.filter((n) => n !== id));
  }
}
async function poll(id: string) {
  if (polling.has(id) || commands().includes(id) || connecting(id)) return;
  polling.add(id);
  try {
    const batch: EventBatch = JSON.parse(await Desktop.poll(id));
    if (batch.error) {
      offline(id);
      report(batch.error);
      await refreshHistory();
      return;
    }
    if (batch.finished) finish(batch.finished);
    else if (batch.statuses && isRunning(id)) updateRun(id, batch.statuses);
    const lines: UiLogEntry[] = [];
    for (const event of batch.events) {
      if (event.msg === 20003) onRecognition(id, String(event.details.what), event.details.details);
      const line = formatCoreCallback(event, locale());
      if (line.level !== "debug" || settings().developerMode) lines.push(logEntry(line, id));
    }
    if (lines.length) logs.update((rows) => lines.reverse().concat(rows).slice(0, 500));
  } catch (e) {
    if (connected(id) && notice() !== describe(e)) report(e);
  } finally {
    polling.delete(id);
  }
}

let checking = false;
async function checkSchedules() {
  if (!ready() || checking || !schedules().some((s) => s.enabled)) return;
  checking = true;
  try {
    await writes;
    const due: Schedule[] = JSON.parse(await Desktop.due());
    for (const item of due) {
      if (!ready()) return;
      const s = schedules().find((s) => s.deviceId === item.deviceId);
      if (!s?.enabled || s.time !== item.time || s.planId !== item.planId || s.lastTriggeredAt !== item.lastTriggeredAt)
        continue;
      const d = workspace().devices.find((d) => d.id === s.deviceId);
      const p = workspace().plans.find((p) => p.deviceId === s.deviceId && p.id === (s.planId ?? d?.activePlanId));
      const skip = !d || !p || isRunning(s.deviceId) || connecting(s.deviceId) || commands().includes(s.deviceId);
      // Persist the claim before any asynchronous connection or execution.
      const claim: Schedule = {
        ...s,
        lastTriggeredAt: Date.now(),
        lastStatus: "skipped",
        lastMessage: skip ? tr("设备忙或计划不可用", "Busy or missing plan") : undefined,
      };
      if (!(await saveSchedule(claim)) || skip) continue;
      let result: Schedule;
      try {
        await launch(d, p.tasks, p.id);
        result = { ...claim, lastStatus: "started" };
      } catch (e) {
        result = { ...claim, lastStatus: "failed", lastMessage: describe(e) };
        report(e);
      }
      if (schedules().includes(claim)) await saveSchedule(result);
    }
  } catch (e) {
    report(e);
  } finally {
    checking = false;
  }
}
export async function shutdown() {
  ready.set(false);
  maintaining.set(true);
  await writes;
  await Desktop.shutdown();
  await flushRecognition();
}
export function initialize() {
  void bootstrap();
  const runningCount = computed(() => active().size);
  effect(() => {
    if (!ready() || !runningCount()) return;
    const timer = setInterval(() => {
      for (const id of active().keys()) void poll(id);
    }, 500);
    return () => clearInterval(timer);
  });
  effect(() => {
    if (!ready() || links().length <= runningCount()) return;
    // Idle hosts still need a liveness check, but not at the run callback rate.
    const timer = setInterval(() => {
      for (const id of links()) if (!isRunning(id)) void poll(id);
    }, 5000);
    return () => clearInterval(timer);
  });
  const scheduled = computed(() => schedules().some((s) => s.enabled));
  effect(() => {
    if (!ready() || !scheduled()) return;
    const timer = setInterval(() => void checkSchedules(), 30000);
    return () => clearInterval(timer);
  });
}
