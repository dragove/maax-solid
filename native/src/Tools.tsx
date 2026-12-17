import { Clipboard, computed, List, resource, Scroll, signal, Text, View } from "nsh";
import { Exports, ToolFiles } from "maax-native";
import { formatOperBox } from "../../src/shared/tools";
import { locale } from "./locale";
import { matchRecruitment, recruitmentTagLabel } from "../../src/shared/recruitment";
import type { OperBoxSnapshot, RecruitmentOperator } from "../../src/shared/types";
import { createTask } from "../../src/shared/tasks";
import { loadRecognition, recognition } from "./recognition";
import { OperatorAvatar } from "./OperatorAvatar";
import { busy, core, device, navigate, online, report, running, start, tr } from "./store";
import { animate, Button, Card, Field, Heading, Select } from "./ui";

type Tab = "Recruitment" | "OperBox" | "Depot";
type Catalogue = { tags: string[]; operators: RecruitmentOperator[] };

function OperatorName(props: { id: string; name: string; nameEn: string; rarity: number }) {
  return (
    <View class="flex-row items-center gap-2">
      <OperatorAvatar id={props.id} name={props.name} />
      <View class="flex-1 min-w-0">
        <Text class="text-sm font-semibold text-foreground">{tr(props.name, props.nameEn)}</Text>
        <Text class="text-xs text-muted-foreground">{tr(props.nameEn, props.name)}</Text>
      </View>
      <Text class="text-sm font-semibold text-primary">{props.rarity}★</Text>
    </View>
  );
}

function Recruitment(props: { data: Catalogue }) {
  const selected = signal<string[]>([]);
  const match = computed(() => matchRecruitment(selected(), props.data.operators));
  function change(tags: string[]) {
    animate();
    selected.set(tags);
  }
  function toggle(tag: string) {
    const tags = selected();
    if (tags.includes(tag)) change(tags.filter((value) => value !== tag));
    else if (tags.length < 5) change([...tags, tag]);
  }

  return (
    <Scroll class="flex-1" contentClass="gap-3">
      <View class="flex-row items-center gap-3">
        <Text class="flex-1 text-sm text-muted-foreground">
          {tr(
            "选择最多 5 个标签，查看保底稀有度与候选干员。",
            "Pick up to five tags to see the guaranteed rarity and matching operators.",
          )}
        </Text>
        <Text class="text-sm text-foreground">{selected().length}/5</Text>
        <Button
          variant="ghost"
          label={tr("清空标签", "Clear tags")}
          disabled={!selected().length}
          onPress={() => change([])}
        />
      </View>
      <View class="flex-row flex-wrap gap-2">
        <Each of={props.data.tags}>
          {(tag) => (
            <Button
              label={tr(tag(), recruitmentTagLabel(tag(), "en-US"))}
              selected={selected().includes(tag())}
              disabled={selected().length >= 5 && !selected().includes(tag())}
              onPress={() => toggle(tag())}
            />
          )}
        </Each>
      </View>
      <If
        when={!match().empty}
        else={
          <Text class="text-sm text-muted-foreground">
            {selected().length
              ? tr("这组标签没有匹配的干员", "No operator matches these tags")
              : tr("还没有选择标签", "No tags selected yet")}
          </Text>
        }
      >
        <View class="flex-row flex-wrap gap-4">
          <Text class="text-base font-semibold text-primary">
            {tr("保底稀有度", "Guaranteed rarity")} {match().guaranteedRarity}★
          </Text>
          <Text class="text-base text-foreground">
            {tr("最高稀有度", "Best rarity")} {match().topRarity}★
          </Text>
          <Text class="text-base text-foreground">
            {tr("候选干员", "Candidates")} {match().candidates.length}
          </Text>
        </View>
        <If when={match().guaranteedRarity < 4}>
          <Text class="text-sm text-muted-foreground">
            {tr(
              "低稀有度候选会降低保底，请确认这组标签是否值得招募。",
              "These tags can yield a low-rarity operator. Check the candidates before recruiting.",
            )}
          </Text>
        </If>
        <Text class="text-sm text-muted-foreground">
          {match()
            .rarityCounts.map(({ rarity, count }) => rarity + "★ × " + count)
            .join("    ")}
        </Text>
        <View class="flex-row flex-wrap gap-3">
          <Each of={match().candidates.slice(0, 48)} key={(operator) => operator.id}>
            {(operator) => (
              <View class="w-56">
                <OperatorName
                  id={operator().id}
                  name={operator().name}
                  nameEn={operator().nameEn}
                  rarity={operator().rarity}
                />
              </View>
            )}
          </Each>
        </View>
      </If>
    </Scroll>
  );
}

function Calculator() {
  const data = resource(
    () => core()?.id,
    async (): Promise<Catalogue> => JSON.parse(await ToolFiles.recruitment()),
  );
  return (
    <If
      when={core()}
      else={
        <Text class="text-sm text-muted-foreground">
          {tr("没有可用核心，无法读取招募数据", "Select a core to load recruitment data.")}
        </Text>
      }
    >
      <If when={data.loading()}>
        <Text class="text-sm text-muted-foreground">{tr("正在读取核心数据…", "Reading core data…")}</Text>
      </If>
      <If when={!data.loading() && data.error()}>
        <Text class="text-sm text-destructive">
          {tr("无法读取公开招募数据", "Could not load recruitment data")} · {String(data.error())}
        </Text>
        <View class="items-start">
          <Button label={tr("重试", "Retry")} onPress={() => data.refetch()} />
        </View>
      </If>
      <If when={data.loading() || data.error() ? undefined : data()}>
        {(catalogue) => <Recruitment data={catalogue()} />}
      </If>
    </If>
  );
}

type ExportResult = { scan: OperBoxSnapshot; copied: boolean } | undefined;

function OperBoxExport(props: { scan: OperBoxSnapshot; onExport: (result: ExportResult) => void }) {
  const format = signal("clipboard");
  const saving = signal(false);
  async function save() {
    const current = device();
    const active = core();
    const scan = props.scan;
    if (!current || !active || !scan.entries.length || saving()) return;
    const selected = format();
    saving.set(true);
    props.onExport(undefined);
    try {
      const catalogue = JSON.parse(await ToolFiles.roster(active.id, current.clientType));
      const content = formatOperBox(scan.entries, catalogue, selected, locale());
      if (selected === "clipboard") {
        if ((await Clipboard.writeText(content)) === "failed") throw new Error(tr("复制失败", "Copy failed"));
        props.onExport({ scan, copied: true });
      } else if (await Exports.operBox(selected, content)) {
        props.onExport({ scan, copied: false });
      }
    } catch (error) {
      report(error);
    } finally {
      saving.set(false);
    }
  }
  return (
    <View class="flex-row items-end gap-2">
      <View class="w-36">
        <Select
          label={tr("导出到", "Export to")}
          value={format()}
          disabled={saving()}
          items={[
            { title: tr("剪贴板", "Clipboard"), value: "clipboard" },
            { title: "JSON", value: "json" },
            { title: "Markdown", value: "md" },
            { title: "CSV", value: "csv" },
          ]}
          onChange={(value) => {
            format.set(value);
            props.onExport(undefined);
          }}
        />
      </View>
      <Button label={tr("导出", "Export")} disabled={saving() || !core()} onPress={() => void save()} />
    </View>
  );
}

function Scan(props: { kind: "OperBox" | "Depot" }) {
  const exported = signal<ExportResult>(undefined);
  const query = signal("");
  const needle = computed(() => query().trim().toLowerCase());
  const loaded = resource(() => loadRecognition());
  const operators = () => props.kind === "OperBox";
  const snapshot = computed(() => recognition(device()?.id));
  const result = () => (operators() ? snapshot()?.operbox : snapshot()?.depot);
  const entries = () => snapshot()?.operbox?.entries ?? [];
  const items = () => snapshot()?.depot?.items ?? [];
  const count = () => (operators() ? entries().length : items().length);
  const filteredOperators = computed(() =>
    entries().filter(
      (entry) => entry.name.toLowerCase().includes(needle()) || entry.nameEn.toLowerCase().includes(needle()),
    ),
  );
  const filteredItems = computed(() =>
    items().filter(
      (item) => item.name.toLowerCase().includes(needle()) || item.itemId.toLowerCase().includes(needle()),
    ),
  );
  const canScan = () => !!device() && !!core() && !busy() && !running() && !loaded.error();
  const scan = () => {
    if (!canScan()) return;
    void start([createTask(props.kind)]).catch(report);
  };

  return (
    <View class="flex-1 min-h-0 gap-3">
      <View class="flex-row items-center gap-3">
        <Text class="flex-1 text-sm text-muted-foreground">
          {tr(
            "识别会在设备上打开游戏界面并滑动扫描，过程中不需要手动操作。",
            "Recognition opens the game screen and scrolls it; no manual input is needed.",
          )}
        </Text>
        <Button variant="primary" label={tr("开始识别", "Start recognition")} onPress={scan} disabled={!canScan()} />
      </View>
      <If when={!device()}>
        <Text class="text-sm text-muted-foreground">{tr("请先连接设备", "Connect a device first")}</Text>
      </If>
      <If when={device()}>
        <If when={!core()}>
          <Text class="text-sm text-muted-foreground">
            {tr("请先选择可用核心", "Select a core to start recognition.")}
          </Text>
        </If>
        <If when={loaded.error()}>
          <Text class="text-sm text-destructive">
            {tr("无法读取识别结果", "Could not load recognition results")} · {String(loaded.error())}
          </Text>
          <View class="items-start">
            <Button label={tr("重试", "Retry")} onPress={() => loaded.refetch()} />
          </View>
        </If>
        <If when={loaded.loading()}>
          <Text class="text-sm text-muted-foreground">{tr("正在读取识别结果…", "Loading recognition results…")}</Text>
        </If>
        <If when={result()}>
          {(last) => (
            <View class="flex-row flex-wrap items-center gap-3">
              <Text class="text-sm font-semibold text-foreground">
                {operators() ? tr("已拥有", "Owned") : tr("物品", "Items")} · {count()}
              </Text>
              <Text class="text-sm text-muted-foreground">
                {last().done ? tr("扫描完成", "Scan complete") : tr("部分结果", "Partial results")}
              </Text>
              <Text class="text-xs font-mono text-muted-foreground">{new Date(last().updatedAt).toLocaleString()}</Text>
              <If when={exported()?.scan === last()}>
                <Text class="text-xs text-success">
                  {exported()?.copied ? tr("已复制到剪贴板", "Copied to clipboard") : tr("已导出", "Exported")}
                </Text>
              </If>
            </View>
          )}
        </If>
        <If
          when={count() > 0}
          else={
            <If when={!loaded.loading() && !loaded.error()}>
              <Text class="text-sm text-muted-foreground">{tr("还没有识别结果", "No result yet")}</Text>
            </If>
          }
        >
          <View class="flex-row items-end gap-3">
            <View class="flex-1 min-w-0">
              <Field
                label={operators() ? tr("搜索干员", "Search operators") : tr("搜索物品", "Search items")}
                value={query()}
                onChange={(v) => query.set(v)}
              />
            </View>
            <If when={operators() ? snapshot()?.operbox : undefined}>
              {(scan) => <OperBoxExport scan={scan()} onExport={(value) => exported.set(value)} />}
            </If>
          </View>
          <If when={operators()}>
            <List
              class="flex-1"
              each={filteredOperators()}
              keyExtractor={(entry) => entry.id}
              numColumns={2}
              estimatedItemSize={80}
              empty={<Text class="text-sm text-muted-foreground">{tr("没有匹配的干员", "No matching operators")}</Text>}
            >
              {(entry) => (
                <View class="gap-1 py-2 pe-3">
                  <OperatorName id={entry().id} name={entry().name} nameEn={entry().nameEn} rarity={entry().rarity} />
                  <Text class="text-xs text-muted-foreground">
                    {tr("精英", "Elite")} {entry().elite ?? "—"} · {tr("等级", "Level")} {entry().level ?? "—"} ·{" "}
                    {tr("潜能", "Potential")} {entry().potential ?? "—"}
                  </Text>
                </View>
              )}
            </List>
          </If>
          <If when={!operators()}>
            <List
              class="flex-1"
              each={filteredItems()}
              keyExtractor={(item) => item.itemId}
              estimatedItemSize={52}
              empty={<Text class="text-sm text-muted-foreground">{tr("没有匹配的物品", "No matching items")}</Text>}
            >
              {(item) => (
                <View class="flex-row items-center gap-3 py-2">
                  <View class="flex-1 min-w-0">
                    <Text class="text-sm font-semibold text-foreground">{item().name}</Text>
                    <Text class="text-xs font-mono text-muted-foreground">#{item().itemId}</Text>
                  </View>
                  <Text class="text-xs text-muted-foreground">{item().group}</Text>
                  <Text class="w-32 text-sm tabular-nums text-right text-foreground">
                    {tr("数量", "Count")} {item().count}
                  </Text>
                </View>
              )}
            </List>
          </If>
        </If>
      </If>
    </View>
  );
}

/** Recruitment calculator and recognition snapshots for the current device. */
export function Tools() {
  const tab = signal<Tab>("Recruitment");
  const choose = (next: Tab) => {
    if (tab() === next) return;
    animate();
    tab.set(next);
  };
  return (
    <View class="flex-1 min-h-0 gap-3">
      <Heading
        title={tr("工具箱", "Toolbox")}
        subtitle={tr(
          "公开招募计算、干员识别与仓库识别。",
          "Recruitment calculator, operator box and depot recognition.",
        )}
      >
        <Button
          label={
            device()
              ? device()?.name +
                " · " +
                (running() ? tr("运行中", "Running") : online() ? tr("在线", "Online") : tr("离线", "Offline"))
              : tr("连接设备", "Connect device")
          }
          onPress={() => navigate("devices")}
        />
      </Heading>
      <View class="flex-row gap-2">
        <Button
          selected={tab() === "Recruitment"}
          label={tr("公开招募", "Recruitment")}
          onPress={() => choose("Recruitment")}
        />
        <Button
          selected={tab() === "OperBox"}
          label={tr("干员识别", "Operator box")}
          onPress={() => choose("OperBox")}
        />
        <Button selected={tab() === "Depot"} label={tr("仓库识别", "Depot")} onPress={() => choose("Depot")} />
      </View>
      <Card fill>
        <If when={tab() === "Recruitment"}>
          <Calculator />
        </If>
        <If when={tab() === "OperBox"}>
          <Scan kind="OperBox" />
        </If>
        <If when={tab() === "Depot"}>
          <Scan kind="Depot" />
        </If>
      </Card>
    </View>
  );
}
