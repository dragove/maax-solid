import { cleanup, computed, resource, signal, View } from "nsh";
import { Desktop, ToolFiles } from "maax-native";
import { fileURLToPath } from "url";
import type { RoguelikeOperator } from "../../src/shared/types";
import { OperatorAvatar } from "./OperatorAvatar";
import { core, device, report, tr } from "./store";
import { Button, Field, Select } from "./ui";

interface EntryProps {
  label: string;
  value: string;
  placeholder?: string;
  disabled: boolean;
  onChange: (value: string) => void;
}

type Choice = { title: string; value: string; operatorId?: string };

// Keep the permanent list and manual input available while the catalogue loads or is offline.
export function stageChoices(required: boolean) {
  const activity = resource(
    () => device()?.clientType,
    async (client) => {
      const rows: Choice[] = JSON.parse(await Desktop.activityStages(client));
      return rows;
    },
  );
  return computed(() => permanentStages(required, activity.state() === "ready" ? (activity() ?? []) : []));
}

function permanentStages(required: boolean, activity: Choice[]): Choice[] {
  const chipLabels = [
    tr("术师/近卫芯片", "Caster/Guard chips"),
    tr("狙击/重装芯片", "Sniper/Defender chips"),
    tr("医疗/辅助芯片", "Medic/Supporter chips"),
    tr("先锋/特种芯片", "Vanguard/Specialist chips"),
  ];
  const stage = (value: string, tip?: string) => ({ value, title: tip ? value + " · " + tip : value });
  return [
    ...(required ? [] : [{ value: "", title: tr("当前 / 上次关卡", "Current / last stage") }]),
    ...activity,
    stage("1-7"),
    stage("R8-11"),
    stage("12-17-HARD"),
    stage("CE-6", tr("龙门币", "LMD")),
    stage("LS-6", tr("经验", "EXP")),
    stage("CA-5", tr("技能", "Skill summaries")),
    stage("AP-5", tr("采购凭证", "Purchase certificates")),
    stage("SK-5", tr("碳", "Carbon")),
    ...["A", "B", "C", "D"].flatMap((group, index) =>
      [1, 2].map((level) => stage(`PR-${group}-${level}`, chipLabels[index])),
    ),
    stage("Annihilation", tr("当前剿灭", "Current annihilation")),
    stage("Chernobog@Annihilation", tr("切尔诺伯格", "Chernobog")),
    stage("LungmenOutskirts@Annihilation", tr("龙门外环", "Lungmen Outskirts")),
    stage("LungmenDowntown@Annihilation", tr("龙门市区", "Lungmen Downtown")),
  ];
}

// One catalogue read for all three starting slots. Never offer a stale core's
// choices while the new one loads, or prevent manual edits if resources are absent.
export function operatorChoices(theme: () => string = () => "") {
  const data = resource(
    () => core() && { theme: theme() },
    async ({ theme }): Promise<RoguelikeOperator[]> => JSON.parse(await ToolFiles.operators(theme)),
  );
  return computed(() => {
    if (!core() || data.state() !== "ready") return [];
    return (data() ?? []).map(({ id, name, nameEn, rarity, recommended }) => ({
      title:
        (recommended ? tr("推荐 · ", "Suggested · ") : "") +
        rarity +
        "★ " +
        name +
        (nameEn && nameEn !== name ? " · " + nameEn : ""),
      value: name,
      operatorId: id,
    }));
  });
}

export function SuggestedField(props: EntryProps & { choices: Choice[]; suggestionLabel: string }) {
  return (
    <View class="flex-row items-end gap-2">
      <If when={props.choices[0]?.operatorId}>
        <OperatorAvatar id={props.choices.find((c) => c.value === props.value)?.operatorId} name={props.value} />
      </If>
      <View class="flex-1 min-w-0">
        <Field
          label={props.label}
          value={props.value}
          placeholder={props.placeholder}
          disabled={props.disabled}
          onChange={props.onChange}
        />
      </View>
      <If when={props.choices.length > 0}>
        <View class="flex-1 min-w-0">
          <Select
            searchable
            label={props.suggestionLabel}
            items={props.choices}
            disabled={props.disabled}
            value={props.value}
            onChange={props.onChange}
          />
        </View>
      </If>
    </View>
  );
}

export function VideoField(props: EntryProps) {
  const pending = signal(false);
  let disposed = false;
  cleanup(() => {
    disposed = true;
  });
  async function pick() {
    if (pending() || props.disabled) return;
    pending.set(true);
    try {
      const path = await Desktop.pickVideo();
      if (!disposed && path && !props.disabled) props.onChange(path);
    } catch (error) {
      report(error);
    } finally {
      if (!disposed) pending.set(false);
    }
  }
  return (
    <View
      class="flex-row items-end gap-2"
      onFileDrop={({ uris }) => {
        if (!uris[0] || props.disabled || pending()) return;
        try {
          props.onChange(fileURLToPath(uris[0]));
        } catch (error) {
          report(error);
        }
      }}
    >
      <View class="flex-1 min-w-0">
        <Field
          label={props.label}
          value={props.value}
          disabled={props.disabled || pending()}
          placeholder={tr("拖入文件或输入完整路径", "Drop a file or enter its full path")}
          onChange={props.onChange}
        />
      </View>
      <Button
        testID="task-pick-video"
        icon="folder"
        label={tr("选择视频", "Choose video")}
        disabled={props.disabled || pending()}
        onPress={() => void pick()}
      />
    </View>
  );
}
