import { Image, LayoutAnimation, reduceMotion, Text, View, type JSX } from "nsh";
import { AlertDialog, Button as Press, Dialog, Input, Select as Menu, Switch } from "nsh/base";
import {
  Activity,
  Camera,
  Check,
  ChevronDown,
  Clock,
  Cpu,
  Download,
  FolderOpen,
  LayoutDashboard,
  ListTodo,
  Minus,
  Moon,
  Play,
  Plus,
  RefreshCw,
  Settings,
  Smartphone,
  Square,
  Sun,
  Swords,
  Trash2,
  Wifi,
  WifiOff,
  Wrench,
  X,
  type IconNode,
} from "lucide";
import { tr } from "../locale";

const icons: Record<string, IconNode> = {
  activity: Activity,
  camera: Camera,
  check: Check,
  chevron: ChevronDown,
  clock: Clock,
  cpu: Cpu,
  dashboard: LayoutDashboard,
  download: Download,
  folder: FolderOpen,
  tasks: ListTodo,
  minus: Minus,
  moon: Moon,
  play: Play,
  plus: Plus,
  refresh: RefreshCw,
  settings: Settings,
  smartphone: Smartphone,
  square: Square,
  sun: Sun,
  swords: Swords,
  trash: Trash2,
  wifi: Wifi,
  offline: WifiOff,
  wrench: Wrench,
  x: X,
};

function source(name: string) {
  const shapes = icons[name]
    ?.map(([tag, attrs]) => {
      const attributes = Object.entries(attrs)
        .map(([k, v]) => k + '="' + String(v) + '"')
        .join(" ");
      return "<" + tag + " " + attributes + "/>";
    })
    .join("");
  return (
    "data:image/svg+xml," +
    encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" fill="none" stroke="black" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
        shapes +
        "</svg>",
    )
  );
}

export function Icon(props: { name: string; tint?: string; size?: number }) {
  return (
    <Image
      src={source(props.name)}
      class={props.tint ?? "tint-foreground"}
      style={{ width: props.size ?? 16, height: props.size ?? 16 }}
    />
  );
}

const fast = 120;
const normal = 160;
export const transition = () => (reduceMotion() ? "" : " transition-all duration-[" + fast + "ms] ease-out");
export function animate() {
  if (!reduceMotion())
    LayoutAnimation.configureNext({
      duration: normal,
      create: { type: "easeOut", property: "opacity" },
      update: { type: "easeOut" },
      delete: { type: "easeOut", duration: fast, property: "opacity" },
    });
}

interface ButtonProps {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  variant?: "primary" | "danger" | "ghost" | "default";
  selected?: boolean;
  testID?: string;
  icon?: string;
}
export function Button(p: ButtonProps) {
  const colors = () =>
    p.variant === "primary"
      ? "bg-primary hover:opacity-90"
      : p.selected
        ? "bg-primary/15 border border-primary/40"
        : p.variant === "ghost"
          ? "hover:bg-muted"
          : "bg-card border border-input hover:bg-muted";
  const ink = () =>
    p.variant === "primary"
      ? "primary-foreground"
      : p.variant === "danger"
        ? "destructive"
        : p.selected
          ? "primary"
          : "foreground";
  return (
    <Press
      testID={p.testID}
      disabled={p.disabled}
      onPress={() => p.onPress()}
      class={
        "h-8 shrink-0 flex-row gap-2 items-center justify-center rounded px-3 active:opacity-75 disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-ring " +
        colors() +
        transition()
      }
    >
      <If when={p.icon}>{(icon) => <Icon name={icon()} tint={"tint-" + ink()} />}</If>
      <If when={p.label}>
        <Text class={"text-sm font-medium text-" + ink()}>{p.label}</Text>
      </If>
    </Press>
  );
}

export function Toggle(p: { label: string; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return (
    <Switch
      checked={p.checked}
      disabled={p.disabled}
      onChange={(e) => p.onChange(e.checked)}
      class="flex-row items-center gap-2 min-h-8 disabled:opacity-50"
      trackClass={"w-9 rounded-full p-0.5 bg-input checked:bg-primary" + transition()}
      thumbClass={"size-4 rounded-full bg-thumb checked:translate-x-4" + transition()}
    >
      <Text class="text-sm text-foreground">{p.label}</Text>
    </Switch>
  );
}

const control =
  "h-8 px-2 rounded border border-input bg-background text-sm text-foreground focus:border-ring disabled:opacity-50";
export function Field(p: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  onSubmit?: () => void;
  disabled?: boolean;
}) {
  return (
    <View class="gap-1 min-w-0">
      <If when={p.label}>
        <Text class="text-xs text-muted-foreground">{p.label}</Text>
      </If>
      <Input
        testID={p.label}
        accessibilityLabel={p.label}
        value={p.value}
        autoCorrect={false}
        placeholder={p.placeholder}
        disabled={p.disabled}
        onChange={({ value }) => p.onChange(value)}
        onSubmit={() => p.onSubmit?.()}
        class={control}
      />
    </View>
  );
}

export function Select(p: {
  label: string;
  value: string;
  items: { title: string; value: string }[];
  onChange: (v: string) => void;
  disabled?: boolean;
  searchable?: boolean;
}) {
  return (
    <View class="gap-1 min-w-0">
      <If when={p.label}>
        <Text class="text-xs text-muted-foreground">{p.label}</Text>
      </If>
      <Menu
        items={p.items}
        value={p.value}
        searchable={p.searchable}
        disabled={p.disabled}
        accessibilityLabel={p.label}
        offset={4}
        onChange={({ value }) => {
          if (value !== null) p.onChange(value);
        }}
        popupClass={"w-0 max-h-80 bg-popover rounded-lg p-1 border border-border shadow-lg" + transition()}
        popupStartingClass="opacity-0 scale-95"
        popupEndingClass="opacity-0 scale-95"
        searchClass={control}
        searchPlaceholder={tr("搜索", "Search")}
        itemClass="px-2 py-2 text-sm text-foreground rounded focus:bg-accent focus:text-accent-foreground selected:text-primary disabled:opacity-50"
        trigger={
          <View class={control + " flex-row items-center gap-2 hover:border-ring"}>
            <Text class="flex-1 line-clamp-1 text-foreground text-sm">
              {p.items.find((i) => i.value === p.value)?.title ?? (p.value || "—")}
            </Text>
            <Icon name="chevron" tint="tint-muted-foreground" />
          </View>
        }
      />
    </View>
  );
}

export function Card(p: { children: JSX.Element; fill?: boolean }) {
  return (
    <View class={"min-w-0 rounded-lg bg-card p-4 border border-border gap-3 " + (p.fill ? "flex-1" : "")}>
      {p.children}
    </View>
  );
}
export function Heading(p: { title: string; subtitle?: string; children?: JSX.Element }) {
  return (
    <View class="flex-row gap-3 items-center">
      <View class="flex-1 gap-1">
        <Text class="text-xl font-bold text-foreground">{p.title}</Text>
        <If when={p.subtitle}>
          <Text class="text-sm text-muted-foreground">{p.subtitle}</Text>
        </If>
      </View>
      {p.children}
    </View>
  );
}
export function Modal(p: { open: boolean; title: string; onClose: () => void; children: JSX.Element }) {
  return (
    <Dialog
      open={p.open}
      onOpenChange={(e) => {
        if (!e.open) p.onClose();
      }}
      animation={reduceMotion() ? "none" : "fade"}
      class="m-auto w-[620px] max-w-[92%] max-h-[90%] rounded-xl bg-card border border-input shadow-xl p-5 gap-4"
      backdropClass="bg-scrim/50"
    >
      <View class="flex-row items-center gap-2">
        <Text class="flex-1 text-lg font-semibold text-foreground">{p.title}</Text>
        <Button label="" icon="x" variant="ghost" onPress={p.onClose} />
      </View>
      {p.children}
    </Dialog>
  );
}
export async function confirmAction(title: string, message: string, label: string) {
  const { action } = await AlertDialog.show({
    title,
    description: message,
    closeOnEscape: true,
    actions: [
      { id: "cancel", role: "cancel", label: tr("取消", "Cancel") },
      { id: "confirm", role: "destructive", label },
    ],
  });
  return action === "confirm";
}
