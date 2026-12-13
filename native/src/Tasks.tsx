import { computed, List, reduceMotion, Scroll, signal, Text, View, type ListRef } from "nsh";
import { Exports } from "maax-native";
import type { TaskConfig, TaskPlan, TaskType } from "../../src/shared/types";
import {
  createDefaultPlanTasks,
  createTask,
  fieldOptions,
  firstMissingField,
  TASK_DEFINITIONS,
  TASK_PALETTE_ORDER,
  taskDisplayName,
  withTaskParam,
} from "../../src/shared/tasks";
import {
  busy,
  connecting,
  core,
  device,
  exportPlan,
  logs,
  navigate,
  online,
  plan,
  report,
  running,
  saveWorkspace,
  schedules,
  start,
  stop,
  taskStatus,
  tr,
  workspace,
} from "./store";
import { localize, TaskFields } from "./TaskFields";
import { animate, Button, Card, confirmAction, Field, Heading, Modal, Select, Toggle } from "./ui";

function taskName(task: TaskConfig) {
  return localize(taskDisplayName(task.type, task.name));
}

function summary(task: TaskConfig) {
  const { type, params } = task;
  const definition = TASK_DEFINITIONS[type];
  switch (type) {
    case "Fight":
      return typeof params.stage === "string" && params.stage ? params.stage : tr("当前关卡", "Current stage");
    case "StartUp":
      return params.start_game_enabled === false ? tr("仅连接", "Attach only") : tr("启动客户端", "Launch client");
    case "Recruit":
      if (Array.isArray(params.select) && params.select.length) return params.select.join(" / ") + "★";
      break;
    case "Custom":
      if (Array.isArray(params.task_names)) return params.task_names.join(", ");
      break;
    case "Roguelike":
    case "Reclamation":
    case "Infrast":
    case "SingleStep":
      return (
        definition.fields
          .filter((f) => ["theme", "mode", "subtask"].includes(f.key))
          .flatMap((f) => {
            const option = fieldOptions(f, params).find((o) => String(o.value) === String(params[f.key]));
            return option ? [localize(option.label)] : [];
          })
          .join(" · ") || localize(definition.description)
      );
  }
  if (typeof params.filename === "string" && params.filename) return params.filename.split(/[\\/]/u).pop();
  return localize(definition.description);
}

function RunLog() {
  const entries = computed(() => logs().filter((line) => !line.deviceId || line.deviceId === device()?.id));
  return (
    <List
      class="flex-1 min-h-0"
      each={entries()}
      keyExtractor={(line) => String(line.id)}
      estimatedItemSize={52}
      empty={
        <Text class="text-sm text-muted-foreground">{tr("等待任务开始…", "Waiting for the queue to start…")}</Text>
      }
    >
      {(line) => (
        <View class="gap-1 py-2 border-b border-border">
          <Text class="font-mono text-xs text-muted-foreground">{line().time}</Text>
          <Text class={line().level === "error" ? "text-sm text-destructive" : "text-sm text-foreground"}>
            {line().message}
          </Text>
          <If when={line().detail}>{(detail) => <Text class="text-xs text-muted-foreground">{detail()}</Text>}</If>
        </View>
      )}
    </List>
  );
}

export function Tasks() {
  const expanded = signal("");
  const advanced = signal(false);
  const adding = signal(false);
  const renameId = signal("");
  const draft = signal("");
  const wide = signal(false);
  const showLogs = signal(false);
  const waiting = () => connecting(device()?.id);
  const plans = computed(() => workspace().plans.filter((p) => p.deviceId === device()?.id));
  const queue = computed<readonly TaskConfig[]>(() => plan()?.tasks ?? []);
  const enabled = computed(() => queue().filter((t) => t.enabled).length);
  const locked = () => busy() || running();
  let list: ListRef | undefined;

  function expand(id: string) {
    animate();
    expanded.set(id);
    advanced.set(false);
  }

  function runQueue() {
    if (running()) return void stop();
    const index = queue().findIndex((task) => task.enabled && firstMissingField(task));
    if (index < 0) return void start();
    expand(queue()[index].id);
    list?.scrollToIndex({ index, animated: !reduceMotion() });
  }

  function activate(id: string, next = workspace().plans) {
    const profile = device();
    if (!profile || locked() || !next.some((p) => p.id === id && p.deviceId === profile.id)) return;
    expand("");
    void saveWorkspace({
      ...workspace(),
      plans: next,
      devices: workspace().devices.map((d) => (d.id === profile.id ? { ...d, activePlanId: id } : d)),
    });
    if (queue().length) list?.scrollToIndex({ index: 0, animated: false });
  }

  async function importPlan() {
    const id = device()?.id;
    try {
      const data: Pick<TaskPlan, "name" | "tasks"> | null = JSON.parse(await Exports.importPlan());
      if (data && id === device()?.id) createPlan(data, data.name);
    } catch (error) {
      report(error);
    }
  }

  function createPlan(source?: Pick<TaskPlan, "name" | "tasks">, importedName?: string) {
    const profile = device();
    if (!profile || locked()) return;
    const base = importedName ?? (source ? source.name + tr(" 副本", " copy") : tr("新计划", "New plan"));
    const taken = new Set(plans().map((p) => p.name));
    let name = base;
    for (let suffix = 2; taken.has(name); suffix++) name = base + " " + suffix;
    const now = Date.now();
    const created: TaskPlan = {
      id: crypto.randomUUID(),
      deviceId: profile.id,
      name,
      createdAt: now,
      updatedAt: now,
      tasks: source
        ? source.tasks.map((task) => ({ ...task, id: crypto.randomUUID(), params: { ...task.params } }))
        : [...createDefaultPlanTasks()],
    };
    activate(created.id, [...workspace().plans, created]);
  }

  async function deletePlan() {
    const current = plan();
    if (!current) return;
    const affected = schedules().some((s) => s.enabled && s.planId === current.id);
    const message =
      current.name + (affected ? tr(" 的定时任务也会停用。", " — its schedule will also be disabled.") : "");
    if (!(await confirmAction(tr("删除这个任务计划？", "Delete this task plan?"), message, tr("删除", "Delete"))))
      return;
    const other = plans().find((p) => p.id !== current.id);
    if (other && plan()?.id === current.id)
      activate(
        other.id,
        workspace().plans.filter((p) => p.id !== current.id),
      );
  }

  function update(change: (current: TaskPlan) => Partial<TaskPlan>) {
    const current = plan();
    if (!current || running()) return;
    const next = { ...current, ...change(current), updatedAt: Date.now() };
    void saveWorkspace({ ...workspace(), plans: workspace().plans.map((p) => (p.id === next.id ? next : p)) });
  }

  function rename() {
    const name = draft().trim();
    if (!name || locked() || renameId() !== plan()?.id) return;
    update(() => ({ name }));
    renameId.set("");
  }

  function edit(id: string, change: (task: TaskConfig) => TaskConfig) {
    update(({ tasks }) => ({ tasks: tasks.map((task) => (task.id === id ? change(task) : task)) }));
  }

  function add(type: TaskType) {
    if (running() || !plan()) return;
    const task = createTask(type);
    adding.set(false);
    expand(task.id);
    update(({ tasks }) => ({ tasks: [...tasks, task] }));
    list?.scrollToIndex({ index: queue().length - 1, animated: !reduceMotion() });
  }

  function move(id: string, step: number) {
    const tasks = [...queue()];
    const i = tasks.findIndex((task) => task.id === id);
    const to = i + step;
    if (i < 0 || !tasks[to]) return;
    [tasks[i], tasks[to]] = [tasks[to], tasks[i]];
    animate();
    update(() => ({ tasks }));
    list?.scrollToIndex({ index: to, viewPosition: 0.5, animated: !reduceMotion() });
  }

  async function remove(task: TaskConfig) {
    const planId = plan()?.id;
    if (
      !(await confirmAction(tr("删除任务？", "Delete task?"), taskName(task), tr("删除", "Delete"))) ||
      plan()?.id !== planId
    )
      return;
    animate();
    if (expanded() === task.id) expanded.set("");
    update(({ tasks }) => ({ tasks: tasks.filter((t) => t.id !== task.id) }));
  }

  return (
    <View class="flex-1 min-h-0 gap-3" onLayout={({ bounds }) => wide.set(bounds.size.width >= 960)}>
      <Heading
        title={tr("任务队列", "Task queue")}
        subtitle={
          device()
            ? [
                device()?.name,
                device()?.clientType,
                running() ? tr("运行中", "Running") : online() ? tr("在线", "Online") : tr("离线", "Offline"),
                tr(`已启用 ${enabled()} / ${queue().length}`, `${enabled()} / ${queue().length} enabled`),
              ]
                .filter(Boolean)
                .join(" · ")
            : tr("添加设备后即可配置任务。", "Add a device to configure tasks.")
        }
      >
        <If
          when={device()}
          else={<Button label={tr("添加设备", "Add device")} variant="primary" onPress={() => navigate("devices")} />}
        >
          <If when={!wide()}>
            <Button label={tr("运行日志", "Run log")} icon="activity" onPress={() => showLogs.set(true)} />
          </If>
          <Button
            testID="tasks-run"
            icon={running() ? "square" : "play"}
            variant={running() ? "danger" : "primary"}
            label={
              running() ? tr("停止", "Stop") : waiting() ? tr("连接中…", "Connecting…") : tr("开始任务", "Start queue")
            }
            disabled={busy() || (!running() && (waiting() || !core() || !enabled()))}
            onPress={runQueue}
          />
        </If>
      </Heading>
      <If when={device()}>
        <Card>
          <View class="flex-row items-end gap-2 flex-wrap">
            <View class="flex-1 min-w-40">
              <Select
                label={tr("任务计划", "Plan")}
                items={plans().map((p) => ({ title: p.name, value: p.id }))}
                value={plan()?.id ?? ""}
                disabled={locked() || !plans().length}
                onChange={(id) => activate(id)}
              />
            </View>
            <Button
              testID="plan-rename"
              label={tr("重命名", "Rename")}
              variant="ghost"
              disabled={locked() || !plan()}
              onPress={() => {
                draft.set(plan()?.name ?? "");
                renameId.set(plan()?.id ?? "");
              }}
            />
            <Button
              testID="plan-new"
              label={tr("新建", "New")}
              variant="ghost"
              disabled={locked()}
              onPress={() => createPlan()}
            />
            <Button
              testID="plan-duplicate"
              label={tr("复制", "Duplicate")}
              variant="ghost"
              disabled={locked() || !plan()}
              onPress={() => createPlan(plan())}
            />
            <Button
              testID="plan-import"
              label={tr("导入", "Import")}
              variant="ghost"
              disabled={locked()}
              onPress={() => void importPlan()}
            />
            <Button
              testID="plan-export"
              label={tr("导出", "Export")}
              variant="ghost"
              disabled={!plan()}
              onPress={() => {
                const p = plan();
                if (p) void exportPlan(p.id).catch(report);
              }}
            />
            <Button
              testID="plan-delete"
              label={tr("删除计划", "Delete plan")}
              variant="ghost"
              disabled={locked() || !plan() || plans().length < 2}
              onPress={() => void deletePlan()}
            />
            <Button
              testID="task-add"
              icon={adding() ? "minus" : "plus"}
              label={tr("添加任务", "Add task")}
              disabled={running() || !plan()}
              selected={adding()}
              onPress={() => {
                animate();
                adding.update((v) => !v);
              }}
            />
          </View>
        </Card>
        <If when={!core() && !running()}>
          <View class="flex-row items-center gap-2">
            <Text class="text-sm text-muted-foreground">
              {tr("启动任务前请选择内核。", "Choose a core before starting the queue.")}
            </Text>
            <Button variant="ghost" label={tr("设置", "Settings")} onPress={() => navigate("settings")} />
          </View>
        </If>
        <If when={adding()}>
          <Scroll class="h-56" contentClass="gap-2">
            <Card>
              <Each of={TASK_PALETTE_ORDER}>
                {(type) => (
                  <View class="flex-row gap-3 items-center">
                    <View class="w-48">
                      <Button
                        label={localize(TASK_DEFINITIONS[type()].name)}
                        testID={"task-add-" + type()}
                        disabled={running()}
                        onPress={() => add(type())}
                      />
                    </View>
                    <Text class="flex-1 text-xs text-muted-foreground">
                      {localize(TASK_DEFINITIONS[type()].description)}
                    </Text>
                  </View>
                )}
              </Each>
            </Card>
          </Scroll>
        </If>
        <View class="flex-row flex-1 min-h-0 gap-3">
          <List
            ref={(node) => {
              list = node;
            }}
            class="flex-1 min-h-0 min-w-0"
            contentClass="gap-2"
            each={queue()}
            keyExtractor={(t) => t.id}
            estimatedItemSize={76}
            empty={
              <Text class="text-sm text-muted-foreground py-4">
                {plan()
                  ? tr("队列是空的，请添加任务。", "Your queue is empty. Add a task to get started.")
                  : tr("还没有任务计划，请新建计划。", "Create a plan to get started.")}
              </Text>
            }
          >
            {(task, index) => {
              const open = () => expanded() === task().id;
              const missing = computed(() => firstMissingField(task()));
              return (
                <Card>
                  <View class="flex-row flex-wrap items-center gap-2">
                    <Text class="text-xs font-mono text-muted-foreground">{index() + 1}</Text>
                    <View class="flex-1 min-w-32 gap-1">
                      <Text class="text-sm font-semibold text-foreground line-clamp-1">{taskName(task())}</Text>
                      <If
                        when={missing()}
                        else={<Text class="text-xs text-muted-foreground line-clamp-1">{summary(task())}</Text>}
                      >
                        {(field) => (
                          <Text class="text-xs text-destructive">{tr("必填：", "Required: ") + localize(field())}</Text>
                        )}
                      </If>
                    </View>
                    <If when={taskStatus(task().id)}>
                      {(label) => <Text class="text-xs text-primary">{label()}</Text>}
                    </If>
                    <Toggle
                      label={tr("启用", "Enabled")}
                      checked={task().enabled}
                      disabled={running()}
                      onChange={(enabled) => edit(task().id, (t) => ({ ...t, enabled }))}
                    />
                    <Button
                      testID={"task-up-" + task().id}
                      label={tr("上移", "Move up")}
                      variant="ghost"
                      disabled={running() || index() === 0}
                      onPress={() => move(task().id, -1)}
                    />
                    <Button
                      testID={"task-down-" + task().id}
                      label={tr("下移", "Move down")}
                      variant="ghost"
                      disabled={running() || index() === queue().length - 1}
                      onPress={() => move(task().id, 1)}
                    />
                    <Button
                      testID={"task-delete-" + task().id}
                      label={tr("删除", "Delete")}
                      variant="ghost"
                      disabled={running()}
                      onPress={() => void remove(task())}
                    />
                    <Button
                      testID={"task-edit-" + task().id}
                      label={open() ? tr("收起", "Collapse") : tr("配置", "Configure")}
                      selected={open()}
                      onPress={() => expand(open() ? "" : task().id)}
                    />
                  </View>
                  <If when={open()}>
                    <TaskFields
                      task={task()}
                      advanced={advanced()}
                      onAdvanced={() => {
                        animate();
                        advanced.update((v) => !v);
                      }}
                      onName={(name) => edit(task().id, (t) => ({ ...t, name }))}
                      onParam={(key, value) =>
                        edit(task().id, (t) => ({ ...t, params: withTaskParam(t.type, t.params, key, value) }))
                      }
                    />
                  </If>
                </Card>
              );
            }}
          </List>
          <If when={wide()}>
            <View class="w-64">
              <Card fill>
                <Text class="text-base font-semibold text-foreground">{tr("运行日志", "Run log")}</Text>
                <RunLog />
              </Card>
            </View>
          </If>
        </View>
      </If>
      <Modal open={showLogs()} title={tr("运行日志", "Run log")} onClose={() => showLogs.set(false)}>
        <View class="h-80">
          <RunLog />
        </View>
      </Modal>
      <Modal open={!!renameId()} title={tr("重命名计划", "Rename plan")} onClose={() => renameId.set("")}>
        <Field label={tr("计划名称", "Plan name")} value={draft()} onChange={(v) => draft.set(v)} onSubmit={rename} />
        <View class="flex-row justify-end gap-2">
          <Button label={tr("取消", "Cancel")} onPress={() => renameId.set("")} />
          <Button
            testID="plan-save"
            label={tr("保存", "Save")}
            variant="primary"
            disabled={!draft().trim() || locked()}
            onPress={rename}
          />
        </View>
      </Modal>
    </View>
  );
}
