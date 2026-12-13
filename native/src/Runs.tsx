import { cleanup, computed, List, Scroll, signal, Text, View } from "nsh";
import { Desktop } from "maax-native";
import { runTaskStatusKey, t } from "../../src/shared/i18n";
import { locale } from "./locale";
import { localDayKey, summarizeRuns } from "../../src/shared/history";
import { defaultSchedule, isValidScheduleTime, nextScheduledAt, WEEKDAYS } from "../../src/shared/schedule";
import type { RunHistoryEntry, Schedule, TaskType } from "../../src/shared/types";
import { taskDisplayName } from "../../src/shared/tasks";
import {
  busy,
  device,
  history,
  historyReady,
  inUse,
  navigate,
  plan,
  refreshHistory,
  report,
  running,
  saveSchedule,
  schedules,
  start,
  tr,
  workspace,
} from "./store";
import { animate, Button, Card, confirmAction, Field, Heading, Select, Toggle } from "./ui";

const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function dateTime(at: number) {
  const date = new Date(at);
  const clock = [date.getHours(), date.getMinutes()].map((v) => String(v).padStart(2, "0")).join(":");
  return `${localDayKey(at).slice(5)} ${clock}`;
}

function duration(ms: number) {
  const minutes = Math.max(0, Math.round(ms / 60000));
  const hours = Math.floor(minutes / 60);
  return hours
    ? tr(`${hours} 小时 ${minutes % 60} 分`, `${hours} h ${minutes % 60} min`)
    : tr(`${minutes} 分钟`, `${minutes} min`);
}

function taskName(type: TaskType, customName?: string) {
  const name = taskDisplayName(type, customName);
  return tr(name.zh, name.en);
}

function runTitle(entry: RunHistoryEntry) {
  const first = entry.tasks[0];
  return entry.planName || (first ? taskName(first.type, first.name) : entry.id.slice(0, 8));
}

function lastResult(status: Schedule["lastStatus"]) {
  switch (status) {
    case "started":
      return tr("已启动", "Started");
    case "skipped":
      return tr("已跳过", "Skipped");
    case "failed":
      return tr("已失败", "Failed");
    default:
      return "—";
  }
}

function ScheduleEditor(props: { schedule: Schedule; now: number }) {
  const time = signal<string>();
  const pending = signal<Schedule>();
  const feedback = signal<"weekday" | "saved" | "failed">();
  const current = () => pending() ?? props.schedule;
  const input = () => time() ?? current().time;
  const valid = () => isValidScheduleTime(input());
  const plans = computed(() => workspace().plans.filter((item) => item.deviceId === props.schedule.deviceId));
  const options = computed(() => [
    { title: tr("跟随当前计划", "Follow active plan"), value: "" },
    ...plans().map((item) => ({ title: item.name, value: item.id })),
  ]);
  const missingPlan = () => !!current().planId && !plans().some((item) => item.id === current().planId);
  const nextRun = () => {
    const next = props.schedule.enabled ? nextScheduledAt(props.schedule, props.now) : undefined;
    return next === undefined ? tr("未安排", "Not scheduled") : dateTime(next);
  };

  // Only the time field has a partial editing state. Merge every change with
  // the latest scheduler-owned trigger metadata, not a snapshot from page load.
  async function save(patch?: Partial<Pick<Schedule, "planId" | "enabled" | "weekdays">>) {
    if (pending() || (!valid() && patch?.enabled !== false) || (!patch && missingPlan())) return;
    const next = { ...props.schedule, ...patch, time: valid() ? input() : props.schedule.time };
    pending.set(next);
    feedback.set(undefined);
    try {
      if (await saveSchedule(next)) {
        time.set(undefined);
        if (!patch) feedback.set("saved");
      } else feedback.set("failed");
    } catch (error) {
      feedback.set("failed");
      report(error);
    } finally {
      pending.set(undefined);
    }
  }

  function toggleDay(day: number) {
    const days = current().weekdays;
    const weekdays = days.includes(day) ? days.filter((value) => value !== day) : [...days, day];
    if (!weekdays.length) {
      feedback.set("weekday");
      return;
    }
    void save({ weekdays });
  }

  return (
    <View class="gap-3">
      <Toggle
        label={tr("启用定时运行", "Enable scheduled runs")}
        checked={current().enabled}
        disabled={!!pending() || (!current().enabled && (!valid() || missingPlan()))}
        onChange={(enabled) => void save({ enabled })}
      />
      <View class="flex-row gap-3">
        <View class="w-32">
          <Field
            label={tr("运行时间", "Run time")}
            value={input()}
            placeholder="HH:mm"
            disabled={!!pending()}
            onChange={(value) => {
              feedback.set(undefined);
              time.set(value);
            }}
            onSubmit={() => void save()}
          />
        </View>
        <View class="min-w-0 flex-1">
          <Select
            label={tr("使用计划", "Plan")}
            items={options()}
            value={current().planId ?? ""}
            disabled={!!pending() || !valid()}
            onChange={(id) => void save({ planId: id || undefined })}
          />
        </View>
      </View>
      <View class="gap-1">
        <Text class="text-xs text-muted-foreground">{tr("重复日期", "Repeat on")}</Text>
        <View class="flex-row flex-wrap gap-1">
          <Each of={WEEKDAYS}>
            {(day) => (
              <Button
                testID={`runs-day-${day()}`}
                label={tr(`周${"日一二三四五六"[day()]}`, weekdays[day()])}
                selected={current().weekdays.includes(day())}
                disabled={!!pending() || !valid()}
                onPress={() => toggleDay(day())}
              />
            )}
          </Each>
        </View>
      </View>
      <If when={!valid() || missingPlan() || feedback()}>
        <Text
          class={
            feedback() === "saved" && valid() && !missingPlan() ? "text-xs text-primary" : "text-xs text-destructive"
          }
        >
          {!valid()
            ? tr("时间格式应为 HH:mm", "Use a 24-hour time (HH:mm).")
            : missingPlan()
              ? tr("所选计划已删除，请重新选择。", "This plan was deleted. Choose another plan.")
              : feedback() === "weekday"
                ? tr("至少选择一天", "Pick at least one day.")
                : feedback() === "failed"
                  ? tr("保存失败，请重试。", "Could not save. Try again.")
                  : tr("定时计划已保存", "Schedule saved")}
        </Text>
      </If>
      <View class="flex-row items-center gap-2">
        <View class="flex-1 gap-1">
          <Text class="text-xs text-muted-foreground">
            {tr("下次运行", "Next run")} · {nextRun()}
          </Text>
          <Text class="text-xs text-muted-foreground">
            {tr("上次结果", "Last result")} · {lastResult(props.schedule.lastStatus)}
          </Text>
        </View>
        <Button
          testID="runs-save"
          variant="primary"
          label={tr("保存计划", "Save schedule")}
          disabled={!!pending() || !valid() || missingPlan()}
          onPress={() => void save()}
        />
      </View>
    </View>
  );
}

function Metric(props: { label: string; value: string | number }) {
  return (
    <View class="flex-1 gap-1">
      <Text class="text-xs text-muted-foreground">{props.label}</Text>
      <Text class="text-base font-semibold tabular-nums text-foreground">{props.value}</Text>
    </View>
  );
}

function Statistics(props: { now: number }) {
  const day = computed(() => new Date(props.now).setHours(0, 0, 0, 0));
  const stats = computed(() => summarizeRuns(history(), day()));
  const successRate = () => {
    const { completed, failed } = stats();
    return completed + failed ? `${Math.round((completed * 100) / (completed + failed))}%` : "—";
  };
  const maxDay = computed(() => Math.max(1, ...stats().byDay.map((item) => item.total)));
  return (
    <Card>
      <Text class="text-base font-semibold text-foreground">{tr("统计", "Statistics")}</Text>
      <View class="flex-row gap-2">
        <Metric label={tr("总运行", "Total runs")} value={stats().total} />
        <Metric label={tr("成功率", "Success rate")} value={successRate()} />
        <Metric label={tr("今天", "Today")} value={stats().today} />
        <Metric label={tr("累计时长", "Total time")} value={duration(stats().totalDurationMs)} />
      </View>
      <Text class="text-xs text-muted-foreground">{tr("近 7 天", "Last 7 days")}</Text>
      <View class="flex-row gap-1">
        <Each of={stats().byDay} key={(item) => item.date}>
          {(item) => (
            <View class="flex-1 items-center gap-1">
              <View class="h-16 w-5 justify-end overflow-hidden rounded-sm bg-muted">
                <View class="bg-primary" style={{ height: `${(item().total * 100) / maxDay()}%` }} />
              </View>
              <Text class="text-xs tabular-nums text-muted-foreground">{item().date.slice(5)}</Text>
              <Text class="text-xs font-semibold text-foreground">{item().total}</Text>
            </View>
          )}
        </Each>
      </View>
      <If when={stats().byTask.length > 0}>
        <Text class="text-xs text-muted-foreground">{tr("任务完成情况", "Task completion")}</Text>
        <Each of={stats().byTask.slice(0, 6)} key={(item) => item.type}>
          {(task) => (
            <View class="flex-row items-center gap-2">
              <Text class="w-32 truncate text-sm text-foreground">{taskName(task().type)}</Text>
              <View class="h-2 flex-1 overflow-hidden rounded-sm bg-muted">
                <View class="h-full bg-primary" style={{ width: `${(task().completed * 100) / task().total}%` }} />
              </View>
              <Text class="w-16 text-right text-xs tabular-nums text-muted-foreground">
                {task().completed}/{task().total}
              </Text>
            </View>
          )}
        </Each>
      </If>
    </Card>
  );
}

function Timeline() {
  const deviceOnly = signal(true);
  const expanded = signal("");
  const clearing = signal(false);
  async function clear() {
    if (
      !(await confirmAction(
        tr("清空所有设备的历史？", "Clear history for all devices?"),
        tr("同时清空统计数据，不影响定时计划。", "Statistics will be reset. Schedules will be kept."),
        tr("清空", "Clear"),
      )) ||
      inUse()
    )
      return;
    clearing.set(true);
    try {
      const previous = new Set(history().map((row) => row.id));
      await Desktop.clearHistory();
      history.update((rows) => rows.filter((row) => !previous.has(row.id)));
    } catch (error) {
      report(error);
    } finally {
      clearing.set(false);
    }
  }
  const entries = computed(() => {
    const id = deviceOnly() && device()?.id;
    return id ? history().filter((entry) => entry.deviceId === id) : history();
  });
  return (
    <Card fill>
      <View class="flex-row gap-2 items-center">
        <Text class="flex-1 text-base font-semibold text-foreground">{tr("运行历史", "Run history")}</Text>
        <Button
          testID="runs-clear"
          label={tr("清空全部", "Clear all")}
          variant="ghost"
          icon="trash"
          disabled={!history().length || clearing() || inUse()}
          onPress={() => void clear()}
        />
      </View>
      <Toggle
        label={tr("只显示当前设备", "Current device only")}
        checked={!!device() && deviceOnly()}
        disabled={!device()}
        onChange={(value) => {
          animate();
          deviceOnly.set(value);
        }}
      />
      <List
        testID="runs-history"
        each={entries()}
        keyExtractor={(entry) => entry.id}
        estimatedItemSize={76}
        class="min-h-0 flex-1"
        empty={
          <Text class="py-4 text-sm text-muted-foreground">
            {tr(
              "还没有运行记录。连接设备并开始任务后，这里会保留最近的结果。",
              "No runs yet. Connect a device and start a plan to see recent results.",
            )}
          </Text>
        }
      >
        {(entry) => (
          <View testID={`runs-entry-${entry().id}`} class="gap-1 border-b border-border py-3">
            <View class="flex-row items-center gap-2">
              <Text class="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">{runTitle(entry())}</Text>
              <Text
                class={
                  entry().status === "failed"
                    ? "text-xs text-destructive"
                    : entry().status === "completed"
                      ? "text-xs text-primary"
                      : "text-xs text-muted-foreground"
                }
              >
                {entry().status === "completed"
                  ? tr("已完成", "Completed")
                  : entry().status === "failed"
                    ? tr("失败", "Failed")
                    : tr("已停止", "Stopped")}
              </Text>
            </View>
            <View class="flex-row gap-2 items-center">
              <Text class="truncate flex-1 text-xs text-muted-foreground">{entry().deviceName}</Text>
              <Button
                testID={"runs-details-" + entry().id}
                variant="ghost"
                label={expanded() === entry().id ? tr("收起", "Hide") : tr("任务详情", "Details")}
                onPress={() => {
                  animate();
                  expanded.set(expanded() === entry().id ? "" : entry().id);
                }}
              />
            </View>
            <Text class="text-xs tabular-nums text-muted-foreground">
              {dateTime(entry().startedAt)} · {duration(entry().endedAt - entry().startedAt)} · {entry().tasks.length}{" "}
              {tr("任务", "tasks")}
            </Text>
            <If when={expanded() === entry().id}>
              <Each of={entry().tasks}>
                {(task) => (
                  <View class="flex-row gap-2 items-center py-1">
                    <Text class="flex-1 truncate text-sm text-foreground">
                      {taskName(task().type, task().name === task().type ? "" : task().name)}
                    </Text>
                    <Text
                      class={task().status === "failed" ? "text-xs text-destructive" : "text-xs text-muted-foreground"}
                    >
                      {t(locale(), runTaskStatusKey(task().status))}
                    </Text>
                  </View>
                )}
              </Each>
            </If>
          </View>
        )}
      </List>
    </Card>
  );
}

export function Runs() {
  if (!historyReady()) void refreshHistory().catch(report);
  const now = signal(Date.now());
  const timer = setInterval(() => now.set(Date.now()), 60000);
  cleanup(() => clearInterval(timer));
  const id = computed(() => device()?.id ?? "");
  const schedule = computed(() => schedules().find((item) => item.deviceId === id()) ?? defaultSchedule(id()));
  const selected = computed(() =>
    schedule().planId
      ? workspace().plans.find((item) => item.deviceId === id() && item.id === schedule().planId)
      : plan(),
  );
  return (
    <View class="min-h-0 flex-1 gap-3">
      <Heading
        title={tr("计划与记录", "Schedules & history")}
        subtitle={tr(
          "为每台设备安排每日自动运行，并回顾任务历史与成功率。",
          "Schedule daily runs for each device and review results.",
        )}
      >
        <Button
          testID="runs-now"
          label={tr("立即运行", "Run now")}
          disabled={!id() || busy() || running() || !selected()?.tasks.some((task) => task.enabled)}
          onPress={() => {
            const target = selected();
            if (target) void start(target.tasks, target.id);
          }}
        />
      </Heading>
      <View class="min-h-0 flex-1 flex-row gap-3">
        <Scroll class="min-w-0 flex-1" contentClass="gap-3" testID="runs-schedule">
          <Card>
            <Text class="truncate text-base font-semibold text-foreground">
              {tr("每日定时", "Daily schedule")}
              {device() ? ` · ${device()?.name}` : ""}
            </Text>
            <If
              when={id()}
              else={
                <Button
                  testID="runs-add-device"
                  label={tr("添加设备", "Add device")}
                  onPress={() => navigate("devices")}
                />
              }
            >
              <Text class="text-xs text-muted-foreground">
                {tr(
                  "按本地时间运行，仅在应用运行时触发。",
                  "Uses local time. Scheduled runs only start while the app is open.",
                )}
              </Text>
              <Each of={[id()]}>{() => <ScheduleEditor schedule={schedule()} now={now()} />}</Each>
            </If>
          </Card>
          <If when={historyReady()}>
            <Statistics now={now()} />
          </If>
        </Scroll>
        <View class="min-w-0 flex-1">
          <If when={historyReady()}>
            <Timeline />
          </If>
        </View>
      </View>
    </View>
  );
}
