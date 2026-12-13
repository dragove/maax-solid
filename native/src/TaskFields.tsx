import { batch, cleanup, computed, signal, Text, View } from "nsh";
import { CopilotFiles } from "maax-native";
import { readCopilotBatch } from "../../src/shared/copilot-mode";
import type { TaskConfig } from "../../src/shared/types";
import {
  fieldOptions,
  readStartingOpers,
  ROGUELIKE_STARTING_OPERS,
  TASK_DEFINITIONS,
  type LocalizedText,
  type StartingOper,
  type TaskField,
} from "../../src/shared/tasks";
import { report, running, tr } from "./store";
import { operatorChoices, stageChoices, SuggestedField, VideoField } from "./TaskPickers";
import { TaskAssignments } from "./Copilot";
import { animate, Button, Field, Select, Toggle } from "./ui";

export const localize = (text: LocalizedText) => tr(text.zh, text.en);

function fieldText(value: unknown) {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? String(value) : "";
}

interface FieldProps {
  field: TaskField;
  params: TaskConfig["params"];
  onChange: (next: unknown) => void;
}

const slots = Array.from({ length: ROGUELIKE_STARTING_OPERS }, (_, i) => i);

function StartingOperators(props: FieldProps) {
  const choices = operatorChoices(() => fieldText(props.params.theme) || "Phantom");
  const rows = computed(() => {
    const list = readStartingOpers(props.params[props.field.key]);
    const legacy = props.params.core_char;
    return !list.length && typeof legacy === "string" && legacy.trim()
      ? [{ name: legacy, useSupport: props.params.use_support === true }]
      : list;
  });
  function edit(index: number, patch: Partial<StartingOper>) {
    const next = [...rows()];
    next[index] = { ...(next[index] ?? { name: "", useSupport: false }), ...patch };
    // A gap would silently move all later recruits to earlier slots in MaaCore.
    props.onChange(next[index].name.trim() ? next : next.slice(0, index));
  }
  return (
    <View class="gap-2">
      <Each of={slots}>
        {(i) => (
          <View class="flex-row items-end gap-3">
            <View class="flex-1 min-w-0">
              <SuggestedField
                label={localize(props.field.label) + " " + (i() + 1)}
                choices={choices()}
                suggestionLabel={tr("搜索干员", "Find operator") + " " + (i() + 1)}
                value={rows()[i()]?.name ?? ""}
                disabled={running() || i() > rows().length}
                onChange={(name) => edit(i(), { name })}
              />
            </View>
            <Toggle
              label={tr("助战", "Support")}
              checked={rows()[i()]?.useSupport ?? false}
              disabled={running() || !rows()[i()]?.name.trim()}
              onChange={(useSupport) => edit(i(), { useSupport })}
            />
          </View>
        )}
      </Each>
    </View>
  );
}

function AssignmentFile(props: FieldProps) {
  const filename = () => fieldText(props.params[props.field.key]);
  const pending = signal(false);
  let disposed = false;
  cleanup(() => {
    disposed = true;
  });
  async function pick() {
    if (pending() || running()) return;
    pending.set(true);
    try {
      const files: { filename: string }[] = JSON.parse(await CopilotFiles.pick());
      if (disposed || !files.length || running()) return;
      if (files.length !== 1) throw new Error(tr("每个任务只能选择一个作业文件。", "Choose one assignment per task."));
      props.onChange(files[0].filename);
    } catch (error) {
      report(error);
    } finally {
      if (!disposed) pending.set(false);
    }
  }
  return (
    <View class="gap-1">
      <Text class="text-xs text-muted-foreground">{localize(props.field.label)}</Text>
      <View class="flex-row items-center gap-2">
        <Text class="flex-1 text-sm text-foreground line-clamp-1">
          {filename().split(/[\\/]/u).pop() || tr("未选择作业", "No copilot file")}
        </Text>
        <Button
          icon="folder"
          label={tr("选择文件", "Choose file")}
          disabled={pending() || running()}
          onPress={() => void pick()}
        />
        <If when={filename()}>
          <Button
            variant="ghost"
            label={tr("清除", "Clear")}
            disabled={pending() || running()}
            onPress={() => props.onChange("")}
          />
        </If>
      </View>
    </View>
  );
}

function Control(props: FieldProps) {
  // Field rows are keyed by definition, so only their values and choices change.
  const field = props.field;
  const label = () => localize(field.label);
  const value = () => props.params[field.key];
  const options = () => fieldOptions(field, props.params);
  const placeholder = () => field.placeholder && localize(field.placeholder);
  switch (field.kind) {
    case "switch":
      return <Toggle label={label()} checked={value() === true} disabled={running()} onChange={props.onChange} />;
    case "select":
      return (
        <Select
          label={label()}
          value={fieldText(value() ?? options()[0]?.value)}
          items={options().map((o) => ({ title: localize(o.label), value: String(o.value) }))}
          disabled={running()}
          onChange={(v) => {
            const selected = options().find((o) => String(o.value) === v);
            if (selected) props.onChange(selected.value);
          }}
        />
      );
    case "multi-select": {
      const selected = (): unknown[] => {
        const stored = value();
        return Array.isArray(stored) ? stored : [];
      };
      return (
        <View class="gap-1">
          <Text class="text-sm text-foreground">{label()}</Text>
          <View class="flex-row flex-wrap gap-1">
            <Each of={options()} key={(option) => option.value}>
              {(option) => {
                const index = () => selected().findIndex((v) => String(v) === String(option().value));
                return (
                  <Button
                    variant="ghost"
                    selected={index() >= 0}
                    disabled={running()}
                    label={
                      (field.key === "blackflow_start_reward_priority" && index() >= 0 ? index() + 1 + ". " : "") +
                      localize(option().label)
                    }
                    onPress={() =>
                      props.onChange(
                        index() < 0 ? [...selected(), option().value] : selected().filter((_, i) => i !== index()),
                      )
                    }
                  />
                );
              }}
            </Each>
          </View>
        </View>
      );
    }
    case "opers":
      return <StartingOperators field={field} params={props.params} onChange={props.onChange} />;
    case "number":
    case "tags": {
      // Keep a trailing decimal point or comma while the user types. A rollback
      // from the store invalidates the draft rather than masking the saved value.
      const saved = () => {
        const v = value();
        return Array.isArray(v) ? v.join(", ") : fieldText(v);
      };
      const draft = signal<{ raw: string; saved: string; invalid: boolean }>();
      const current = () => (draft()?.saved === saved() ? draft() : undefined);
      function write(raw: string) {
        if (field.kind === "tags") {
          const tags = raw
            .split(/[,，]/u)
            .map((s) => s.trim())
            .filter(Boolean);
          draft.set({ raw, saved: tags.join(", "), invalid: false });
          props.onChange(tags);
          return;
        }
        const n = Number(raw);
        const valid =
          raw.trim() !== "" &&
          Number.isFinite(n) &&
          n >= (field.min ?? 0) &&
          n <= (field.max ?? Infinity) &&
          (field.step !== 1 || Number.isInteger(n));
        draft.set({ raw, saved: valid ? String(n) : saved(), invalid: !valid });
        if (valid) props.onChange(n);
      }
      return (
        <View class="gap-1">
          <Field
            label={label()}
            value={current()?.raw ?? saved()}
            placeholder={placeholder()}
            disabled={running()}
            onChange={(raw) => batch(() => write(raw))}
            onSubmit={() => draft.set(undefined)}
          />
          <If when={current()?.invalid}>
            <Text class="text-xs text-destructive">
              {tr(
                `请输入 ${field.min}–${field.max} 范围内的数值，当前仍使用 ${saved()}。`,
                `Enter a value from ${field.min} to ${field.max}. Still using ${saved()}.`,
              )}
            </Text>
          </If>
        </View>
      );
    }
    case "file":
      if (field.accept !== "video")
        return <AssignmentFile field={field} params={props.params} onChange={props.onChange} />;
      return <VideoField label={label()} value={fieldText(value())} disabled={running()} onChange={props.onChange} />;
    case "stage": {
      const choices = stageChoices(!!field.required);
      return (
        <SuggestedField
          label={label()}
          value={fieldText(value())}
          placeholder={placeholder()}
          disabled={running()}
          choices={choices()}
          suggestionLabel={tr("推荐关卡", "Suggested stages")}
          onChange={props.onChange}
        />
      );
    }
    case "text":
      if (field.key === "name") {
        const choices = operatorChoices();
        return (
          <SuggestedField
            label={label()}
            value={fieldText(value())}
            placeholder={placeholder()}
            disabled={running()}
            choices={choices()}
            suggestionLabel={tr("搜索干员", "Find operator")}
            onChange={props.onChange}
          />
        );
      }
      return (
        <Field
          label={label()}
          value={fieldText(value())}
          disabled={running()}
          placeholder={placeholder()}
          onChange={props.onChange}
        />
      );
  }
}

export function TaskFields(props: {
  task: TaskConfig;
  advanced: boolean;
  onAdvanced: () => void;
  onParam: (key: string, value: unknown) => void;
  onName: (name: string) => void;
}) {
  const fields = computed(() =>
    TASK_DEFINITIONS[props.task.type].fields.filter((field) => field.visibleWhen?.(props.task.params) ?? true),
  );
  const assignments = computed(() => readCopilotBatch(props.task.params.copilot_list));
  return (
    <View class="gap-3 border-t border-border pt-3">
      <Field
        label={tr("任务名称", "Task name")}
        value={props.task.name}
        disabled={running()}
        placeholder={localize(TASK_DEFINITIONS[props.task.type].name)}
        onChange={props.onName}
      />
      <If when={props.task.type === "Copilot"}>
        <TaskAssignments items={assignments()} onChange={(items) => props.onParam("copilot_list", items)} />
      </If>
      <Each of={[false, true]}>
        {(advanced) => (
          <If when={!advanced() || fields().some((f) => f.advanced)}>
            <If when={advanced()}>
              <View class="items-start">
                <Button
                  variant="ghost"
                  testID="task-advanced"
                  selected={props.advanced}
                  label={props.advanced ? tr("收起高级设置", "Hide advanced") : tr("高级设置", "Advanced")}
                  onPress={props.onAdvanced}
                />
              </View>
            </If>
            <If when={!advanced() || props.advanced}>
              <Each of={fields().filter((f) => !!f.advanced === advanced())}>
                {(field) => (
                  <View class="gap-1">
                    <Control
                      field={field()}
                      params={props.task.params}
                      onChange={(v) => {
                        if (field().kind === "select" || field().kind === "switch") animate();
                        props.onParam(field().key, v);
                      }}
                    />
                    <If when={field().description}>
                      {(description) => <Text class="text-xs text-muted-foreground">{localize(description())}</Text>}
                    </If>
                  </View>
                )}
              </Each>
            </If>
          </If>
        )}
      </Each>
    </View>
  );
}
