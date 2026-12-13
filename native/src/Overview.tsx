import { computed, Scroll, Text, View } from "nsh";
import { Button as Press } from "nsh/base";
import { pick, runStatusKey, t } from "../../src/shared/i18n";
import { formatLogTime } from "../../src/shared/log-format";
import { taskDisplayName } from "../../src/shared/tasks";
import { locale } from "./locale";
import {
  busy,
  connect,
  connecting,
  core,
  device,
  history,
  logs,
  maintaining,
  navigate,
  online,
  plan,
  running,
  start,
  stop,
  taskStatus,
  tr,
  type Page,
} from "./store";
import { Button, Card, Heading, transition } from "./ui";

function Cell(p: { label: string; value: string; note: string; page: Page; first?: boolean }) {
  return (
    <Press
      onPress={() => navigate(p.page)}
      class={"flex-1 px-4 py-3 gap-1 hover:bg-muted border-border " + (p.first ? "" : "border-l") + transition()}
    >
      <Text class="text-xs text-muted-foreground">{p.label}</Text>
      <Text class="text-sm font-semibold text-foreground line-clamp-1">{p.value}</Text>
      <Text class="text-xs text-muted-foreground line-clamp-1">{p.note || "—"}</Text>
    </Press>
  );
}

export const status = () =>
  running()
    ? tr("运行中", "Running")
    : connecting(device()?.id)
      ? tr("连接中…", "Connecting…")
      : online()
        ? tr("已连接", "Connected")
        : tr("未连接", "Offline");

function Setup(props: { onConnect: () => void }) {
  const steps = [
    {
      title: "setup.step1",
      hint: "setup.step1Hint",
      action: "setup.import",
      done: core,
      press: () => navigate("settings"),
    },
    {
      title: "setup.step2",
      hint: "setup.step2Hint",
      action: "setup.addDevice",
      done: device,
      press: () => navigate("devices"),
    },
    { title: "setup.step3", hint: "setup.step3Hint", action: "setup.connect", done: online, press: props.onConnect },
  ] as const;
  return (
    <Card>
      <View class="gap-1">
        <Text class="text-base font-semibold text-foreground">{t(locale(), "setup.title")}</Text>
        <Text class="text-sm text-muted-foreground">{t(locale(), "setup.subtitle")}</Text>
      </View>
      <View class="flex-row gap-2">
        <Each of={steps}>
          {(step, index) => (
            <View class="flex-1 min-w-0 flex-row gap-2 items-center p-3 rounded border border-border bg-chrome">
              <View class="size-5 items-center justify-center rounded-full bg-muted">
                <Text class="text-xs text-foreground">{step().done() ? "✓" : index() + 1}</Text>
              </View>
              <View class="flex-1 min-w-0 gap-1">
                <Text class="truncate text-sm font-semibold text-foreground">{t(locale(), step().title)}</Text>
                <Text class="truncate text-xs text-muted-foreground">{t(locale(), step().hint)}</Text>
              </View>
              <Button
                testID={step().action}
                label={t(locale(), step().done() ? "setup.done" : step().action)}
                disabled={!!step().done()}
                onPress={() => step().press()}
              />
            </View>
          )}
        </Each>
      </View>
    </Card>
  );
}

export function Overview() {
  const tasks = computed(() => plan()?.tasks.filter((t) => t.enabled) ?? []);
  const last = () => history().find((row) => row.deviceId === device()?.id);
  const count = () => tasks().length + tr(" 项已启用", " enabled");
  const action = () =>
    !core()
      ? t(locale(), "setup.import")
      : !device()
        ? tr("添加设备", "Add device")
        : running()
          ? tr("停止任务", "Stop")
          : connecting(device().id)
            ? status()
            : !online()
              ? tr("连接设备", "Connect device")
              : !tasks().length
                ? tr("配置任务", "Configure tasks")
                : tr("开始任务", "Start tasks");
  const hint = () => {
    if (!core()) return t(locale(), "overview.noCoreHint");
    if (!device()) return t(locale(), "overview.noDeviceHint");
    if (connecting(device().id)) return t(locale(), "overview.connectingHint");
    if (online() && !plan()) return t(locale(), "overview.noPlanHint");
    if (online() && !tasks().length) return t(locale(), "overview.noEnabledHint");
    return "";
  };
  function primary() {
    if (!core()) navigate("settings");
    else if (!device()) navigate("devices");
    else if (running()) void stop();
    else if (!online()) void connect(device().id);
    else if (!tasks().length) navigate("tasks");
    else void start();
  }
  return (
    <View class="flex-1 gap-3">
      <Heading title={tr("总览", "Overview")} subtitle={t(locale(), "overview.subtitle")}>
        <View class="items-end gap-1">
          <Button
            testID="quick-action"
            label={action()}
            icon={!core() || !device() ? "plus" : running() ? "square" : online() ? "play" : "wifi"}
            variant={running() ? "danger" : "primary"}
            disabled={busy() || connecting(device()?.id) || maintaining()}
            onPress={primary}
          />
          <If when={hint()}>{(text) => <Text class="text-xs text-muted-foreground">{text()}</Text>}</If>
        </View>
      </Heading>
      <View class="flex-row rounded-lg border border-border bg-card overflow-hidden">
        <Cell
          first
          page="devices"
          label={tr("当前设备", "Current device")}
          value={device()?.name ?? tr("还没有设备", "No devices yet")}
          note={device()?.address ?? t(locale(), "overview.noDeviceHint")}
        />
        <Cell
          page="settings"
          label="MaaCore"
          value={core()?.version ?? tr("未安装核心", "Not installed")}
          note={online() ? status() : tr("未启动", "Idle")}
        />
        <Cell
          page="tasks"
          label={t(locale(), "overview.planSummary")}
          value={plan()?.name ?? t(locale(), "overview.noRun")}
          note={count()}
        />
        <Cell
          page="runs"
          label={tr("最近一次运行", "Last run")}
          value={
            running() ? status() : last() ? t(locale(), runStatusKey(last()!.status)) : t(locale(), "overview.noRun")
          }
          note={running() ? count() : last() ? formatLogTime(last()!.endedAt) : ""}
        />
      </View>
      <If when={!core() || !device()}>
        <Setup onConnect={primary} />
      </If>
      <View class="flex-1 min-h-0 flex-row gap-3">
        <View class="flex-1 rounded-lg border border-border bg-card">
          <View class="flex-row items-center px-4 py-3 gap-2 border-b border-border">
            <View class="flex-1 gap-1">
              <Text class="text-base font-semibold text-foreground">
                {plan()?.name ?? t(locale(), "overview.planSummary")}
              </Text>
              <Text class="text-xs text-muted-foreground">{count()}</Text>
            </View>
            <Button variant="ghost" label={tr("添加任务  ›", "Add task  ›")} onPress={() => navigate("tasks")} />
          </View>
          <Scroll class="flex-1">
            <If when={!tasks().length}>
              <Text class="text-muted-foreground text-sm p-4">{t(locale(), "tasks.noEnabled")}</Text>
            </If>
            <Each of={tasks()} key={(task) => task.id}>
              {(task, index) => (
                <View class="h-9 px-4 gap-4 flex-row items-center border-b border-border">
                  <Text class="text-xs font-mono text-muted-foreground">{String(index() + 1).padStart(2, "0")}</Text>
                  <Text class="text-sm flex-1 text-foreground">
                    {pick(locale(), taskDisplayName(task().type, task().name))}
                  </Text>
                  <If when={taskStatus(task().id)}>{(label) => <Text class="text-xs text-primary">{label()}</Text>}</If>
                  <Text class="text-xs text-muted-foreground font-mono">{task().type}</Text>
                </View>
              )}
            </Each>
          </Scroll>
        </View>
        <View class="w-[30%] max-w-[360px] bg-card rounded-lg border border-border">
          <View class="px-4 py-3 gap-1 border-b border-border">
            <Text class="text-base text-foreground font-semibold">{tr("实时动态", "Activity")}</Text>
            <Text class="text-xs text-muted-foreground">{status()}</Text>
          </View>
          <Scroll class="flex-1" contentClass="gap-3 p-3">
            <If when={!logs().length}>
              <Text class="text-sm text-muted-foreground">{t(locale(), "overview.activityEmpty")}</Text>
            </If>
            <Each of={logs().slice(0, 100)} key={(row) => row.id}>
              {(row) => (
                <View class="gap-1">
                  <Text class="text-xs text-muted-foreground font-mono">{row().time}</Text>
                  <Text
                    class={
                      "text-sm " +
                      (row().level === "error"
                        ? "text-destructive"
                        : row().level === "success"
                          ? "text-success"
                          : row().level === "warn"
                            ? "text-warning"
                            : "text-foreground")
                    }
                  >
                    {row().message}
                  </Text>
                </View>
              )}
            </Each>
          </Scroll>
        </View>
      </View>
    </View>
  );
}
