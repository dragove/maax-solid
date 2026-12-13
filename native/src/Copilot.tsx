import { List, Scroll, Text, View, cleanup, computed, effect, signal, untracked, type Signal } from "nsh";
import { CopilotFiles } from "maax-native";
import { copilotKindFromContent } from "../../src/shared/copilot-kind";
import {
  copilotItemActive,
  copilotItemModes,
  copilotModeLabelKey,
  copilotModes,
  copilotStageModes,
  mergeCopilotItems,
  normalizeCopilotItem,
  withSingleMode,
  type CopilotMode,
} from "../../src/shared/copilot-mode";
import type { CopilotItem, CopilotOptions, CopilotSetup } from "../../src/shared/types";
import { createCopilotRunTasks } from "../../src/shared/tasks";
import { busy, core, describe, device, persist, report, running, start, stop, tr } from "./store";
import { animate, Button, Card, confirmAction, Field, Heading, Modal, Select, Toggle } from "./ui";

interface Assignment {
  copilotId: number;
  stage: string;
  title: string;
  difficulty: number;
  sss: boolean;
}

interface Results {
  items: (Assignment & { uploader: string })[];
  hasNext: boolean;
}

const defaults: CopilotSetup = {
  items: [],
  options: {
    formation: true,
    addTrust: false,
    ignoreRequirements: false,
    useSanityPotion: false,
    supportUnitUsage: 0,
    loopTimes: 1,
    formationIndex: 0,
  },
};

const kindOf = (file: Assignment) => copilotKindFromContent(file.sss ? "SSS" : undefined, file.stage);

function assignment(file: Assignment & { filename: string }, mode?: CopilotMode): CopilotItem {
  const { copilotId, filename, title, stage } = file;
  const kind = kindOf(file);
  const item = { id: crypto.randomUUID(), copilotId, filename, title, stage, kind };
  if (kind !== "normal") return { ...item, enabled: true };
  const modes = copilotModes(file.difficulty || 1, stage);
  if (mode && !copilotStageModes(stage).includes(mode))
    throw new Error(tr("作业难度已改变，请重新搜索。", "Difficulty changed. Search again."));
  return {
    ...item,
    modes: {
      normal: mode ? mode === "normal" : modes.includes("normal"),
      raid: mode ? mode === "raid" : modes.includes("raid"),
    },
  };
}

function modeLabel(mode: CopilotMode, stage: string) {
  switch (copilotModeLabelKey(mode === "raid", stage)) {
    case "copilot.normal":
      return tr("普通", "Normal");
    case "copilot.tough":
      return tr("磨难", "Adverse");
    case "copilot.hazard":
      return tr("险地", "Hazard");
    case "copilot.raid":
      return tr("突袭", "Challenge");
  }
}

// Saves and imports can outlive the page when the user switches tabs.
const batch = signal<CopilotSetup>(defaults);
const pending = signal<"load" | "save" | "add" | null>(null);
const ready = signal(false);
const locked = () => !ready() || pending() !== null || running() || busy();

async function load() {
  if (ready() || pending()) return;
  pending.set("load");
  try {
    const saved: CopilotSetup | null = JSON.parse(await CopilotFiles.load());
    if (saved) batch.set({ ...saved, items: saved.items.map(normalizeCopilotItem) });
    ready.set(true);
  } catch (error) {
    report(error);
  } finally {
    pending.set(null);
  }
}

async function save(next: CopilotSetup) {
  const previous = batch();
  pending.set("save");
  animate();
  batch.set(next);
  try {
    return await persist(
      () => CopilotFiles.save(JSON.stringify(next)),
      () => {
        animate();
        batch.set(previous);
      },
    );
  } finally {
    pending.set(null);
  }
}

function changeOptions(patch: Partial<CopilotOptions>) {
  if (!locked()) void save({ ...batch(), options: { ...batch().options, ...patch } });
}

function Options(props: { kind: string }) {
  const options = () => batch().options;
  const numbers = (first: number, count: number) =>
    Array.from({ length: count }, (_, i) => ({
      title: String(i + first),
      value: String(i + first),
    }));
  return (
    <Card fill>
      <Text class="text-base font-semibold text-foreground">{tr("运行选项", "Run options")}</Text>
      <Scroll class="flex-1 min-h-0" contentClass="gap-3">
        <If when={props.kind === "normal"}>
          <Toggle
            label={tr("自动编队", "Auto formation")}
            checked={options().formation}
            disabled={locked()}
            onChange={(formation) => changeOptions({ formation })}
          />
          <Toggle
            label={tr("补充信赖干员", "Add trust operators")}
            checked={options().addTrust}
            disabled={locked()}
            onChange={(addTrust) => changeOptions({ addTrust })}
          />
          <Toggle
            label={tr("忽略练度要求", "Ignore requirements")}
            checked={options().ignoreRequirements}
            disabled={locked()}
            onChange={(ignoreRequirements) => changeOptions({ ignoreRequirements })}
          />
          <Toggle
            label={tr("使用理智药", "Use sanity potions")}
            checked={options().useSanityPotion}
            disabled={locked()}
            onChange={(useSanityPotion) => changeOptions({ useSanityPotion })}
          />
          <Select
            label={tr("助战干员", "Support unit")}
            value={String(options().supportUnitUsage)}
            disabled={locked()}
            items={[
              tr("不使用", "Do not use"),
              tr("需要时使用", "When required"),
              tr("仅助战", "Support only"),
              tr("随机助战", "Random support"),
            ].map((title, i) => ({ title, value: String(i) }))}
            onChange={(v) => changeOptions({ supportUnitUsage: Number(v) })}
          />
          <Select
            label={tr("指定编队", "Squad")}
            value={String(options().formationIndex)}
            disabled={locked()}
            items={[{ title: tr("当前编队", "Current squad"), value: "0" }, ...numbers(1, 4)]}
            onChange={(v) => changeOptions({ formationIndex: Number(v) })}
          />
        </If>
        <If when={props.kind === "normal" || props.kind === "sss"}>
          <Select
            label={tr("循环次数", "Loops")}
            value={String(options().loopTimes)}
            items={numbers(1, 99)}
            searchable
            disabled={locked()}
            onChange={(v) => changeOptions({ loopTimes: Number(v) })}
          />
        </If>
        <If when={props.kind === "mixed" || props.kind === "paradox"}>
          <Text class="text-sm text-muted-foreground">
            {props.kind === "mixed"
              ? tr("请先选择同一类型的作业。", "Enable only one assignment type.")
              : tr("悖论模拟使用游戏内编队。", "Paradox uses your in-game squad.")}
          </Text>
        </If>
      </Scroll>
    </Card>
  );
}

interface EditorProps {
  items: readonly CopilotItem[];
  disabled: boolean;
  onChange: (items: readonly CopilotItem[]) => boolean | Promise<boolean>;
  standalone?: { singleId: Signal<string>; browsing: Signal<boolean> };
}

function AssignmentEditor(props: EditorProps) {
  const items = () => props.items;
  const active = computed(() => items().filter(copilotItemActive));
  const standalone = untracked(() => props.standalone);
  const singleId = standalone?.singleId ?? signal("");
  const single = computed(() => items().find((item) => item.id === singleId()));
  const browsing = standalone?.browsing ?? signal(false);
  const input = signal("");
  const adding = signal(false);
  const errorMessage = signal("");
  function showError(error: unknown) {
    if (standalone) report(error);
    else if (!disposed) errorMessage.set(describe(error));
  }
  const locked = () => props.disabled || adding();
  let disposed = false;
  cleanup(() => {
    disposed = true;
  });
  function setAdding(value: boolean) {
    adding.set(value);
    if (standalone) pending.set(value ? "add" : null);
  }
  const keyword = signal("");
  const searching = signal(false);
  const results = signal<Results | null>(null);
  const page = signal(1);
  const modes: CopilotMode[] = ["normal", "raid"];

  function move(index: number, delta: number) {
    if (locked()) return;
    const items = [...props.items];
    const to = index + delta;
    if (to < 0 || to >= items.length) return;
    const [item] = items.splice(index, 1);
    items.splice(to, 0, item);
    void props.onChange(items);
  }

  async function add(source?: string, mode?: CopilotMode) {
    if (locked()) return;
    errorMessage.set("");
    const commit = props.onChange;
    setAdding(true);
    try {
      if (source?.trim() === "") return;
      const files: (Assignment & { filename: string })[] = JSON.parse(
        source === undefined ? await CopilotFiles.pick() : await CopilotFiles.resolve(source),
      );
      if (!files.length || (!standalone && (disposed || running() || busy()))) return;
      if (!standalone && files.some((file) => kindOf(file) !== "normal")) {
        throw new Error(
          tr(
            "保全派驻和悖论模拟请使用对应的独立任务。",
            "Use the dedicated SSS or Paradox task for these assignments.",
          ),
        );
      }
      const incoming = files.map((file) => assignment(file, mode));
      // A revised PRTS upload has a new immutable file. Keep the checked modes
      // and row identity, but point at the version that was just imported.
      const merged = mergeCopilotItems(standalone ? batch().items : items(), incoming).map((row) => {
        if (!row.copilotId) return row;
        const file = incoming.find((item) => item.copilotId === row.copilotId);
        return file && file.filename !== row.filename
          ? normalizeCopilotItem({
              ...file,
              id: row.id,
              modes: row.modes,
            })
          : row;
      });
      if ((await commit(merged)) && !disposed && input() === source) input.set("");
    } catch (error) {
      showError(error);
    } finally {
      setAdding(false);
    }
  }

  function added(id: number, mode?: CopilotMode) {
    return items().some(
      (item) => item.copilotId === id && (mode ? copilotItemModes(item)[mode] : copilotItemActive(item)),
    );
  }

  async function search(next: number) {
    if (searching()) return;
    errorMessage.set("");
    searching.set(true);
    try {
      const data: Results = JSON.parse(await CopilotFiles.search(keyword().trim(), next));
      if (disposed) return;
      if (!standalone) data.items = data.items.filter((file) => kindOf(file) === "normal");
      animate();
      page.set(next);
      results.set(data);
    } catch (error) {
      if (!disposed) showError(error);
    } finally {
      searching.set(false);
    }
  }

  async function remove(item?: CopilotItem) {
    const label = item ? tr("移除", "Remove") : tr("清空", "Clear");
    if (
      locked() ||
      !(await confirmAction(
        item ? tr("移除作业？", "Remove assignment?") : tr("清空作业列表？", "Clear batch?"),
        item?.title ?? tr("所有作业将从列表中移除。", "All assignments will be removed from the batch."),
        label,
      )) ||
      disposed ||
      locked()
    )
      return;
    if (
      (await props.onChange(item ? items().filter((row) => row.id !== item.id) : [])) &&
      (!item || singleId() === item.id)
    )
      singleId.set("");
  }

  function edit(item: CopilotItem, patch: Partial<CopilotItem>) {
    if (!locked()) void props.onChange(items().map((row) => (row.id === item.id ? { ...row, ...patch } : row)));
  }

  return (
    <View class="flex-1 min-h-0 gap-3">
      <View class="flex-row items-center gap-2">
        <Text class="flex-1 text-base font-semibold text-foreground">
          {browsing() ? tr("搜索作业", "Search PRTS") : tr("作业列表", "Assignments") + " · " + items().length}
        </Text>
        <Button
          testID="copilot-browse"
          label={browsing() ? tr("返回列表", "Back to batch") : tr("搜索作业", "Search PRTS")}
          onPress={() => {
            animate();
            browsing.set(!browsing());
          }}
        />
      </View>
      <If when={errorMessage()}>
        <Text class="text-sm text-destructive line-clamp-2">{errorMessage()}</Text>
      </If>
      <If
        when={browsing()}
        else={
          <View class="flex-1 min-h-0 gap-3">
            <View class="flex-row items-end gap-2">
              <View class="flex-1 min-w-0">
                <Field
                  label={tr("作业编号、链接或 JSON", "PRTS code, link or JSON")}
                  placeholder="106833 / s42"
                  value={input()}
                  onChange={(v) => input.set(v)}
                  disabled={locked()}
                  onSubmit={() => void add(input())}
                />
              </View>
              <Button
                testID="copilot-add"
                label={adding() ? tr("添加中…", "Adding…") : tr("添加", "Add")}
                disabled={locked() || !input().trim()}
                onPress={() => void add(input())}
              />
              <Button
                testID="copilot-pick"
                label={tr("本地文件…", "Open JSON…")}
                disabled={locked()}
                onPress={() => void add()}
              />
            </View>
            <If when={standalone && !ready() && !pending()}>
              <Button label={tr("重新读取作业", "Retry loading")} onPress={() => void load()} />
            </If>
            <If when={(!standalone || ready()) && !items().length}>
              <Text class="text-sm text-muted-foreground">
                {tr("添加一份作业，或用 s 加编号导入作业集。", "Add an assignment or enter s followed by a set ID.")}
              </Text>
            </If>
            <List class="flex-1 min-h-0" each={items()} keyExtractor={(item) => item.id} estimatedItemSize={96}>
              {(item, index) => (
                <View class="gap-2 py-3 border-t border-border">
                  <View class="flex-row items-center gap-2">
                    <Text class="text-sm text-foreground">{index() + 1}.</Text>
                    <Text class="flex-1 text-sm font-semibold text-foreground line-clamp-2">
                      {item().title || item().stage}
                    </Text>
                    <Text class="max-w-40 text-xs text-muted-foreground line-clamp-1">{item().stage}</Text>
                  </View>
                  <View class="flex-row flex-wrap items-center gap-2">
                    <If
                      when={(item().kind ?? "normal") === "normal"}
                      else={
                        <Toggle
                          label={item().kind === "sss" ? tr("保全派驻", "SSS") : tr("悖论模拟", "Paradox")}
                          checked={item().enabled !== false}
                          disabled={locked()}
                          onChange={(enabled) => edit(item(), { enabled })}
                        />
                      }
                    >
                      <Each of={modes}>
                        {(mode) => (
                          <Button
                            testID={"copilot-" + mode() + "-" + index()}
                            label={modeLabel(mode(), item().stage)}
                            selected={copilotItemModes(item())[mode()]}
                            disabled={locked() || !copilotStageModes(item().stage).includes(mode())}
                            onPress={() => {
                              const current = copilotItemModes(item());
                              edit(item(), { modes: { ...current, [mode()]: !current[mode()] } });
                            }}
                          />
                        )}
                      </Each>
                      <If when={standalone}>
                        <Button
                          label={tr("单作业", "Single")}
                          selected={singleId() === item().id}
                          disabled={locked()}
                          onPress={() => {
                            animate();
                            singleId.set(singleId() === item().id ? "" : item().id);
                          }}
                        />
                      </If>
                    </If>
                    <View class="flex-1" />
                    <Button
                      label={tr("上移", "Up")}
                      variant="ghost"
                      disabled={locked() || index() === 0}
                      onPress={() => move(index(), -1)}
                    />
                    <Button
                      label={tr("下移", "Down")}
                      variant="ghost"
                      disabled={locked() || index() + 1 === items().length}
                      onPress={() => move(index(), 1)}
                    />
                    <Button
                      testID={"copilot-remove-" + index()}
                      label={tr("移除", "Remove")}
                      variant="ghost"
                      disabled={locked()}
                      onPress={() => void remove(item())}
                    />
                  </View>
                </View>
              )}
            </List>
            <If when={items().length > 0}>
              <View class="flex-row items-center gap-2">
                <Text class="flex-1 text-sm text-muted-foreground line-clamp-2">
                  {single()?.title ?? tr("已启用 " + active().length + " 份作业", active().length + " enabled")}
                </Text>
                <If when={single()}>
                  <Button
                    label={tr("取消单作业", "Use batch")}
                    disabled={locked()}
                    onPress={() => {
                      animate();
                      singleId.set("");
                    }}
                  />
                </If>
                <Button
                  variant="ghost"
                  label={tr("清空列表…", "Clear batch…")}
                  disabled={locked()}
                  onPress={() => void remove()}
                />
              </View>
            </If>
          </View>
        }
      >
        <View class="flex-1 min-h-0 gap-3">
          <View class="flex-row items-end gap-2">
            <View class="flex-1">
              <Field
                label={tr("关卡", "Stage")}
                placeholder="1-7"
                value={keyword()}
                disabled={searching()}
                onChange={(v) => {
                  keyword.set(v);
                  results.set(null);
                }}
                onSubmit={() => void search(1)}
              />
            </View>
            <Button
              testID="copilot-search"
              label={searching() ? tr("搜索中…", "Searching…") : tr("搜索", "Search")}
              disabled={searching()}
              onPress={() => void search(1)}
            />
          </View>
          <If when={results()}>
            {(data) => (
              <View class="flex-1 min-h-0 gap-2">
                <If when={!data().items.length}>
                  <Text class="text-sm text-muted-foreground">{tr("没有匹配的作业", "No matching assignments")}</Text>
                </If>
                <List
                  class="flex-1 min-h-0"
                  each={data().items}
                  keyExtractor={(file) => String(file.copilotId)}
                  estimatedItemSize={80}
                >
                  {(file) => (
                    <View class="gap-2 border-t border-border py-2">
                      <Text class="text-sm font-semibold text-foreground line-clamp-2">{file().title}</Text>
                      <View class="flex-row items-center gap-2">
                        <Text class="flex-1 text-xs text-muted-foreground line-clamp-1">
                          {file().stage} · {file().uploader} · {file().copilotId}
                        </Text>
                        <If
                          when={kindOf(file()) === "normal"}
                          else={
                            <Button
                              label={added(file().copilotId) ? tr("已添加", "Added") : tr("添加", "Add")}
                              selected={added(file().copilotId)}
                              disabled={locked() || added(file().copilotId)}
                              onPress={() => void add(String(file().copilotId))}
                            />
                          }
                        >
                          <Each of={copilotModes(file().difficulty, file().stage)}>
                            {(mode) => (
                              <Button
                                testID={"copilot-result-" + file().copilotId + "-" + mode()}
                                label={
                                  modeLabel(mode(), file().stage) +
                                  (added(file().copilotId, mode()) ? tr(" · 已添加", " · Added") : "")
                                }
                                selected={added(file().copilotId, mode())}
                                disabled={locked() || added(file().copilotId, mode())}
                                onPress={() => void add(String(file().copilotId), mode())}
                              />
                            )}
                          </Each>
                        </If>
                      </View>
                    </View>
                  )}
                </List>
                <View class="flex-row items-center justify-end gap-2">
                  <Button
                    label={tr("上一页", "Previous")}
                    disabled={searching() || page() <= 1}
                    onPress={() => void search(page() - 1)}
                  />
                  <Text class="text-sm text-foreground">{page()}</Text>
                  <Button
                    label={tr("下一页", "Next")}
                    disabled={searching() || !data().hasNext}
                    onPress={() => void search(page() + 1)}
                  />
                </View>
              </View>
            )}
          </If>
        </View>
      </If>
    </View>
  );
}

/** Daily tasks write through the caller, never through the standalone setup. */
export function TaskAssignments(props: {
  items: readonly CopilotItem[];
  onChange: (items: readonly CopilotItem[]) => void;
}) {
  const open = signal(false);
  const enabled = computed(() => props.items.filter(copilotItemActive));
  const disabled = () => busy() || running();
  function update(items: readonly CopilotItem[]) {
    if (!open() || disabled()) return false;
    animate();
    props.onChange(items);
    return true;
  }
  return (
    <View class="gap-2">
      <View class="flex-row items-center gap-2">
        <Text class="flex-1 text-sm font-semibold text-foreground">
          {tr("作业列表", "Assignments")} · {enabled().length}/{props.items.length} {tr("已启用", "enabled")}
        </Text>
        <Button
          testID="task-assignments"
          label={tr("管理作业…", "Manage assignments…")}
          onPress={() => open.set(true)}
        />
      </View>
      <If when={props.items.length > 0}>
        <Text class="text-sm text-muted-foreground line-clamp-2">
          {props.items.map((item) => item.title || item.stage).join(" · ")}
        </Text>
      </If>
      <Modal open={open()} title={tr("任务作业", "Task assignments")} onClose={() => open.set(false)}>
        <If when={open()}>
          <View class="h-96 gap-2">
            <AssignmentEditor items={props.items} disabled={disabled()} onChange={update} />
            <View class="flex-row justify-end">
              <Button testID="task-assignments-done" label={tr("完成", "Done")} onPress={() => open.set(false)} />
            </View>
          </View>
        </If>
      </Modal>
    </View>
  );
}

/** A standalone batch, independent of the device's daily task plan. */
export function Copilot() {
  const singleId = signal("");
  const items = () => batch().items;
  const single = computed(() => items().find((item) => item.id === singleId()));
  const active = computed(() => items().filter(copilotItemActive));
  const kind = computed(() => {
    if (single()) return "normal";
    const kinds = new Set(active().map((item) => item.kind ?? "normal"));
    return kinds.size > 1 ? "mixed" : (active()[0]?.kind ?? "normal");
  });
  const browsing = signal(false);
  effect(() => {
    untracked(() => void load());
  });

  const hint = () => {
    if (pending() === "load") return tr("正在读取作业…", "Loading assignments…");
    if (pending() === "add") return tr("正在导入作业…", "Importing assignments…");
    if (browsing())
      return tr(
        "按关卡搜索，选择难度即可加入列表。",
        "Search by stage and select a difficulty to add it to the batch.",
      );
    if (!core()) return tr("运行前请在设置中选择内核。", "Select a core in Settings before running.");
    if (single())
      return (
        tr(
          "先进入所选关卡的编队界面。单作业不会自动导航或切换难度。",
          "Open the selected stage’s formation screen. Single runs skip navigation and difficulty selection.",
        ) +
        " · " +
        single()?.title
      );
    if (items().length && !active().length) return tr("请至少启用一份作业。", "Enable at least one assignment.");
    switch (kind()) {
      case "mixed":
        return tr(
          "不同类型的作业需要分别运行，请关闭其他类型。",
          "These assignments start on different screens. Enable one type at a time.",
        );
      case "sss":
        return tr(
          "请进入有“开始部署”按钮的保全派驻准备界面。",
          "Open the SSS preparation screen with Start Deployment.",
        );
      case "paradox":
        return tr(
          "请选好技能并进入有“开始模拟”按钮的编队界面。",
          "Select the skill and open the formation screen with Start Simulation.",
        );
      default:
        return tr("开始前，请手动进入目标关卡所在章节的地图。", "Open the target chapter’s map before starting.");
    }
  };

  const canStart = () =>
    !locked() && !browsing() && !!device() && !!core() && kind() !== "mixed" && (!!single() || active().length > 0);
  function run() {
    if (running()) {
      void stop();
      return;
    }
    if (!canStart()) return;
    const target = single();
    const setup = target ? { ...batch(), items: [withSingleMode(target)] } : batch();
    const tasks = createCopilotRunTasks(setup, crypto.randomUUID(), !!target);
    if (tasks.length) void start(tasks);
  }

  return (
    <View class="flex-1 min-h-0 gap-3">
      <Heading
        title={tr("自动战斗", "Copilot")}
        subtitle={tr("按作业通关，不进入日常任务队列。", "Run assignments outside your daily plan.")}
      >
        <Text class="max-w-48 text-sm text-muted-foreground line-clamp-1">
          {device()?.name ?? tr("未选择设备", "No device")}
        </Text>
        <Button
          testID="copilot-run"
          label={
            running() ? tr("停止", "Stop") : single() ? tr("开始单作业", "Start single") : tr("开始作业", "Start batch")
          }
          variant={running() ? "danger" : "primary"}
          disabled={running() ? busy() : !canStart()}
          onPress={run}
        />
      </Heading>
      <Text class="text-sm text-muted-foreground line-clamp-2">{hint()}</Text>
      <View class="flex-row flex-1 min-h-0 gap-3">
        <View class="flex-1 min-w-0">
          <Card fill>
            <AssignmentEditor
              items={items()}
              disabled={locked()}
              onChange={(next) => save({ ...batch(), items: next })}
              standalone={{ singleId, browsing }}
            />
          </Card>
        </View>
        <View class="w-64">
          <Options kind={kind()} />
        </View>
      </View>
    </View>
  );
}
