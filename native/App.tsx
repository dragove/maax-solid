import { cleanup, colorScheme, effect, Image, mount, Notifications, signal, Text, View } from "nsh";
import { Application, currentWindow, Tray, Window } from "nsh/desktop";
import { Button as Press } from "nsh/base";
import { Desktop } from "maax-native";
import logo from "./assets/logo.png";
import trayIcon from "./assets/tray-icon.png";
import { t } from "../src/shared/i18n";
import { Overview, status } from "./src/Overview";
import { Tasks } from "./src/Tasks";
import { Copilot } from "./src/Copilot";
import { Tools } from "./src/Tools";
import { Runs } from "./src/Runs";
import { Devices } from "./src/Devices";
import { Settings } from "./src/Settings";
import { locale } from "./src/locale";
import {
  bootstrap,
  core,
  device,
  initialize,
  navigate,
  notice,
  online,
  page,
  ready,
  report,
  running,
  saveSettings,
  settings,
  shutdown,
  tr,
  type Page,
} from "./src/store";
import { Button, Icon, transition } from "./src/ui";

const pages = {
  overview: Overview,
  tasks: Tasks,
  copilot: Copilot,
  tools: Tools,
  runs: Runs,
  devices: Devices,
  settings: Settings,
};
const icons: Record<Page, string> = {
  overview: "dashboard",
  tasks: "tasks",
  copilot: "swords",
  tools: "wrench",
  runs: "clock",
  devices: "smartphone",
  settings: "settings",
};
const nav = Object.keys(pages) as Page[];
const title = (p: Page) => t(locale(), `nav.${p}`);

function Sidebar() {
  return (
    <View class="w-[216px] bg-chrome border-r border-border">
      <View desktop={{ windowDrag: true }} class="h-[52px] flex-row items-center gap-2 px-4">
        <Image src={logo} class="size-6" />
        <Text class="text-sm font-bold text-foreground tracking-wider">MAAX</Text>
      </View>
      <View class="flex-1 gap-1 px-2">
        <Each of={nav}>
          {(item) => (
            <Press
              testID={"nav-" + item()}
              onPress={() => navigate(item())}
              selected={page() === item()}
              class={
                "flex-row items-center gap-3 rounded h-8 px-3 hover:bg-muted selected:bg-muted active:opacity-80 border-l-2 border-transparent selected:border-primary" +
                transition()
              }
            >
              <Icon name={icons[item()]} tint={page() === item() ? "tint-primary" : "tint-foreground"} />
              <Text class="text-sm text-foreground">{title(item())}</Text>
            </Press>
          )}
        </Each>
      </View>
      <Press
        onPress={() => navigate("settings")}
        class="flex-row items-center gap-2 p-4 border-t border-border hover:bg-muted"
      >
        <View class="flex-1 gap-1">
          <Text class="text-xs text-muted-foreground">MaaCore</Text>
          <Text class="font-mono text-xs text-foreground">{core()?.version ?? t(locale(), "overview.noCore")}</Text>
        </View>
        <Text class="text-xs text-muted-foreground">
          {running() ? status() : online() ? tr("就绪", "Ready") : tr("未启动", "Idle")}
        </Text>
      </Press>
    </View>
  );
}

function Shell() {
  const win = currentWindow();
  const Content = () => {
    const Screen = pages[page()];
    return <Screen />;
  };
  return (
    <View class="flex-1 flex-row bg-background">
      <Sidebar />
      <View class="flex-1 min-w-0">
        <View
          class="h-11 bg-chrome border-b border-border flex-row gap-2 items-center pl-4"
          style={{ paddingRight: win.titleBar().right + 8 }}
        >
          <View desktop={{ windowDrag: true }} class="flex-1 h-full justify-center">
            <Text class="text-sm text-foreground">{title(page())}</Text>
          </View>
          <If
            when={device()}
            else={<Text class="text-sm text-muted-foreground">{t(locale(), "overview.noDevice")}</Text>}
          >
            <Button variant="ghost" label={device()?.name} onPress={() => navigate("devices")} />
          </If>
          <Icon
            name={online() ? "wifi" : "offline"}
            size={14}
            tint={online() ? "tint-success" : "tint-muted-foreground"}
          />
          <Text class="text-xs text-muted-foreground">{status()}</Text>
          <Button
            testID="toggle-theme"
            label=""
            icon={colorScheme() === "dark" ? "sun" : "moon"}
            variant="ghost"
            onPress={() => void saveSettings({ theme: colorScheme() === "dark" ? "light" : "dark" })}
          />
        </View>
        <If when={notice()}>
          <View testID="error" class="bg-destructive/10 flex-row items-center gap-3 px-4 py-2">
            <Text class="text-sm text-destructive flex-1 line-clamp-3">{notice()}</Text>
            <Button testID="dismiss-error" icon="x" variant="ghost" label="" onPress={() => notice.set("")} />
          </View>
        </If>
        <View class="flex-1 p-4" testID={"page-" + page()}>
          {Content()}
        </View>
      </View>
    </View>
  );
}

let quitting = false;
async function quit() {
  if (quitting) return;
  quitting = true;
  try {
    await shutdown();
  } catch (e) {
    report(e);
  } finally {
    Application.quit();
  }
}
function App() {
  const win = currentWindow();
  initialize();
  const show = () => {
    win.show();
    win.focus();
  };
  const tray = signal(false);
  effect(() => {
    const enabled = ready() && settings().closeToTray;
    Tray.set(
      enabled
        ? {
            icon: trayIcon,
            tooltip: "Maax",
            onClick: show,
            menu: [
              { label: tr("打开 Maax", "Open Maax"), onSelect: show },
              { type: "separator" },
              { label: tr("退出", "Quit"), onSelect: () => void quit() },
            ],
          }
        : null,
    );
    tray.set(enabled);
  });
  async function close() {
    if (!tray() || !(await Desktop.trayAvailable().catch(() => false))) {
      await quit();
      return;
    }
    win.hide();
    void Notifications.show({ id: "tray", title: "Maax", body: tr("已最小化到托盘", "Minimized to tray") }).catch(
      report,
    );
  }
  cleanup(win.on("closePress", () => void close()));
  cleanup(Application.on("quitRequest", () => void quit()));
  cleanup(Application.on("reopen", show));
  cleanup(() => Tray.set(null));
  return (
    <If
      when={ready()}
      else={
        <View class="flex-1 bg-background gap-4 p-8 justify-center items-center">
          <Text class="text-foreground text-base">{notice() || "MAAX"}</Text>
          <If when={notice()}>
            <Button label="重试 / Retry" onPress={() => void bootstrap()} />
          </If>
        </View>
      }
    >
      <Shell />
    </If>
  );
}
mount(() => (
  <Window id="main" closeOnPress={false}>
    {App}
  </Window>
));
