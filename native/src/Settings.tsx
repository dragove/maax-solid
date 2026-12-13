import { cleanup, Scroll, signal, Text, View } from "nsh";
import { Desktop } from "maax-native";
import type { AppSettings, CoreInfo } from "../../src/shared/types";
import {
  bootstrap,
  coreAction,
  coreBusy,
  cores,
  exportLogs,
  hasConnections,
  inUse,
  report,
  root,
  saveSettings,
  settings,
  tr,
} from "./store";
import { Button, Card, confirmAction, Field, Heading, Select, Toggle } from "./ui";

function Working() {
  const progress = signal(Desktop.transfer());
  const timer = setInterval(() => progress.set(Desktop.transfer()), 350);
  cleanup(() => clearInterval(timer));
  function label() {
    const data = progress();
    if (!data) return tr("处理中…", "Working…");
    if (data.downloaded) return tr("正在校验并安装…", "Verifying and installing…");
    const mb = (bytes: number) => (bytes / 1048576).toFixed(1);
    return tr("正在下载 ", "Downloading ") + mb(data.received) + (data.total ? " / " + mb(data.total) : "") + " MiB";
  }
  return <Text class="text-sm text-primary">{label()}</Text>;
}

function CoreRow(p: { item: CoreInfo }) {
  const active = () => p.item.id === settings().activeCoreId;
  const available = () => p.item.status === "ready";
  const downloaded = () => p.item.managed && p.item.source === "download";
  const remote = signal("");
  async function repair() {
    const label = tr("重新下载并修复", "Download and repair");
    if (
      await confirmAction(
        label,
        p.item.root +
          "\n" +
          tr(
            "将断开设备并替换整个安装目录，包括本地修改。仅支持原目录中的最新稳定版。",
            "Disconnect devices and replace this entire folder, including local changes. Only the latest stable release in its original location can be repaired.",
          ),
        label,
      )
    ) {
      await coreAction(() => Desktop.repair(p.item.id), true);
      remote.set("");
    }
  }
  async function change(restore: boolean) {
    const label = restore ? tr("还原资源", "Restore resources") : tr("更新资源", "Update resources");
    if (
      !(await confirmAction(
        label,
        p.item.root +
          "\n" +
          tr("将断开设备并替换该目录中的资源。", "Devices will be disconnected and resources in this folder replaced."),
        label,
      ))
    )
      return;
    await coreAction(() => Desktop.updateResources(p.item.id, restore), true);
    remote.set("");
  }
  async function remove() {
    const label = tr("移除", "Remove");
    if (
      await confirmAction(
        label,
        tr("仅移除登记信息，保留核心目录。", "Keep installation files on disk.") + "\n" + p.item.root,
        label,
      )
    )
      await coreAction(() => Desktop.remove(p.item.id));
  }
  return (
    <View class="border-t border-border pt-3 gap-2">
      <View class="flex-row items-center gap-2">
        <Text class="text-foreground font-semibold text-base">{p.item.version}</Text>
        <Text class={available() ? "text-xs text-success" : "text-xs text-destructive"}>
          {available() ? (active() ? tr("使用中", "Active") : tr("就绪", "Ready")) : p.item.status}
        </Text>
        <Text class="flex-1 text-sm text-muted-foreground line-clamp-1">{p.item.root}</Text>
        <If when={downloaded()}>
          <Button disabled={coreBusy() || inUse()} label={tr("修复", "Repair")} onPress={() => void repair()} />
          <Button
            disabled={coreBusy() || inUse() || !available() || hasConnections()}
            label={tr("移动", "Move")}
            onPress={() => void coreAction(() => Desktop.relocate(p.item.id))}
          />
        </If>
        <Button
          selected={active()}
          disabled={coreBusy() || inUse() || (!available() && !active())}
          label={active() ? tr("停用", "Deactivate") : tr("切换", "Activate")}
          onPress={() => void coreAction(() => saveSettings({ activeCoreId: active() ? undefined : p.item.id }), true)}
        />
        <Button
          variant="ghost"
          disabled={coreBusy() || active()}
          label={tr("移除", "Remove")}
          onPress={() => void remove()}
        />
      </View>
      <If when={available()}>
        <View class="flex-row items-center gap-2 flex-wrap">
          <Text class="text-xs text-muted-foreground flex-1">
            {tr("资源版本", "Resources") + "  " + (p.item.resourceStamp ?? "—") + (remote() ? "  →  " + remote() : "")}
          </Text>
          <Button
            label={tr("检查资源", "Check resources")}
            disabled={coreBusy()}
            onPress={() => void coreAction(async () => remote.set(JSON.parse(await Desktop.checkResources(p.item.id))))}
          />
          <Button
            label={tr("更新资源", "Update resources")}
            disabled={coreBusy() || inUse()}
            onPress={() => void change(false)}
          />
          <Button
            label={tr("还原资源", "Restore backup")}
            disabled={coreBusy() || inUse()}
            onPress={() => void change(true)}
          />
        </View>
      </If>
    </View>
  );
}

export function Settings() {
  const adb = signal(settings().adbPath);
  const connection = signal(settings().connectionConfig);
  const latest = signal("");
  const exported = signal("");
  async function saveLogs(diagnostics: boolean) {
    try {
      exported.set(await exportLogs(diagnostics));
    } catch (error) {
      report(error);
    }
  }
  async function install() {
    if (
      settings().confirmBeforeDownload &&
      !(await confirmAction(
        tr("下载核心", "Download MaaCore"),
        tr(
          "从官方源安装适用于当前平台的稳定版。",
          "Install the stable release for this platform from the official source.",
        ),
        tr("下载", "Download"),
      ))
    )
      return;
    await coreAction(() => Desktop.install());
  }
  async function migrate() {
    if (
      !(await confirmAction(
        tr("导入 Electron 配置", "Import Electron profile"),
        tr(
          "仅可导入到空配置。复制设备、任务、设置、记录与定时计划，不改动原文件。请重新选择核心和 ADB。",
          "Only an empty profile can be imported into. Original files are unchanged. Select the core and ADB again.",
        ),
        tr("选择目录", "Choose folder"),
      ))
    )
      return;
    try {
      if (JSON.parse(await Desktop.importProfile())) {
        await bootstrap();
        adb.set(settings().adbPath);
        connection.set(settings().connectionConfig);
      }
    } catch (e) {
      report(e);
    }
  }
  const touch: AppSettings["touchMode"][] = ["maatouch", "minitouch", "adb"];
  const clients: AppSettings["clientType"][] = ["Official", "Bilibili", "txwy", "YoStarEN", "YoStarJP", "YoStarKR"];
  const option = (value: string) => ({ value, title: value });
  return (
    <View class="flex-1 gap-3">
      <Heading
        title={tr("设置", "Settings")}
        subtitle={tr("管理 MaaCore、连接和应用偏好。", "Manage MaaCore, connections and preferences.")}
      />
      <Scroll class="flex-1" contentClass="gap-3">
        <Card>
          <View class="flex-row items-center gap-2">
            <Text class="text-base text-foreground font-semibold flex-1">MaaCore</Text>
            <Text class="text-xs text-muted-foreground">{latest()}</Text>
            <Button
              testID="core-check"
              icon="refresh"
              label={tr("检查版本", "Check version")}
              disabled={coreBusy()}
              onPress={() => void coreAction(async () => latest.set(JSON.parse(await Desktop.latest())))}
            />
            <Button
              testID="core-folder"
              icon="folder"
              label={tr("导入目录", "Import folder")}
              disabled={coreBusy()}
              onPress={() => void coreAction(() => Desktop.importCore(true))}
            />
            <Button
              testID="core-archive"
              label={tr("导入压缩包", "Import archive")}
              disabled={coreBusy()}
              onPress={() => void coreAction(() => Desktop.importCore(false))}
            />
            <Button
              testID="core-download"
              icon="download"
              variant="primary"
              label={tr("下载稳定版", "Download stable")}
              disabled={coreBusy()}
              onPress={() => void install()}
            />
          </View>
          <If when={coreBusy()}>
            <Working />
          </If>
          <Text class="text-sm text-muted-foreground">
            {hasConnections()
              ? tr("切换核心或更新资源会断开设备。", "Changing core or resources disconnects devices.")
              : tr("请仅导入可信来源的目录、ZIP 或 TAR.GZ 文件。", "Only import trusted folders, ZIP or TAR.GZ files.")}
          </Text>
          <Each of={cores()} key={(item) => item.id}>
            {(item) => <CoreRow item={item()} />}
          </Each>
        </Card>
        <Card>
          <Text class="text-base font-semibold text-foreground">{tr("外观与语言", "Appearance and language")}</Text>
          <View class="flex-row gap-2 items-center">
            <Text class="text-sm text-foreground flex-1">{tr("主题", "Theme")}</Text>
            <Each of={["system", "light", "dark"] as const}>
              {(theme) => (
                <Button
                  testID={"theme-" + theme()}
                  selected={settings().theme === theme()}
                  label={
                    theme() === "system"
                      ? tr("跟随系统", "System")
                      : theme() === "dark"
                        ? tr("深色", "Dark")
                        : tr("浅色", "Light")
                  }
                  onPress={() => void saveSettings({ theme: theme() })}
                />
              )}
            </Each>
          </View>
          <View class="flex-row gap-2 items-center">
            <Text class="text-sm text-foreground flex-1">{tr("语言", "Language")}</Text>
            <Button
              testID="locale-zh"
              selected={settings().locale === "zh-CN"}
              label="简体中文"
              onPress={() => void saveSettings({ locale: "zh-CN" })}
            />
            <Button
              testID="locale-en"
              selected={settings().locale === "en-US"}
              label="English"
              onPress={() => void saveSettings({ locale: "en-US" })}
            />
          </View>
        </Card>
        <Card>
          <Text class="text-base font-semibold text-foreground">{tr("默认连接", "Connection defaults")}</Text>
          <View class="flex-row gap-3 items-end">
            <View class="flex-1">
              <Field
                label={tr("ADB 路径", "ADB path")}
                placeholder={tr("留空自动查找", "Leave blank to detect")}
                value={adb()}
                onChange={(v) => adb.set(v)}
              />
            </View>
            <View class="w-40">
              <Field
                label={tr("连接配置", "Connection profile")}
                value={connection()}
                onChange={(v) => connection.set(v)}
              />
            </View>
            <Button
              label={tr("保存", "Save")}
              disabled={adb() === settings().adbPath && connection() === settings().connectionConfig}
              onPress={() =>
                void saveSettings({ adbPath: adb().trim(), connectionConfig: connection().trim() || "General" })
              }
            />
          </View>
          <View class="flex-row gap-3">
            <View class="flex-1">
              <Select
                label={tr("客户端", "Client")}
                items={clients.map(option)}
                value={settings().clientType}
                onChange={(v) => void saveSettings({ clientType: clients.find((c) => c === v) ?? "Official" })}
              />
            </View>
            <View class="flex-1">
              <Select
                label={tr("触控模式", "Touch mode")}
                items={touch.map(option)}
                value={settings().touchMode}
                onChange={(v) => void saveSettings({ touchMode: touch.find((t) => t === v) ?? "maatouch" })}
              />
            </View>
          </View>
        </Card>
        <Card>
          <Text class="text-base font-semibold text-foreground">{tr("应用行为", "Application")}</Text>
          <Toggle
            checked={settings().confirmBeforeDownload}
            label={tr("下载前确认", "Confirm downloads")}
            onChange={(v) => void saveSettings({ confirmBeforeDownload: v })}
          />
          <Toggle
            checked={settings().notifyOnComplete}
            label={tr("任务完成时通知", "Notify when a run finishes")}
            onChange={(v) => void saveSettings({ notifyOnComplete: v })}
          />
          <Toggle
            checked={settings().closeToTray}
            label={tr("关闭到托盘", "Close to tray")}
            onChange={(v) => void saveSettings({ closeToTray: v })}
          />
          <Toggle
            checked={settings().developerMode}
            label={tr("显示调试日志", "Show debug logs")}
            onChange={(v) => void saveSettings({ developerMode: v })}
          />
        </Card>
        <Card>
          <View class="flex-row items-center gap-3">
            <View class="flex-1 gap-1">
              <Text class="text-base font-semibold text-foreground">{tr("独立配置目录", "Native profile")}</Text>
              <Text class="text-xs text-muted-foreground">{root()}</Text>
            </View>
            <Button
              testID="import-profile"
              label={tr("导入 Electron 配置", "Import Electron profile")}
              disabled={coreBusy() || hasConnections() || inUse()}
              onPress={() => void migrate()}
            />
          </View>
          <View class="flex-row gap-2 items-center">
            <Text class="flex-1 text-xs text-muted-foreground">
              {tr(
                "诊断包包含设备地址、配置与日志，仅写入本地，分享前请检查。",
                "Diagnostics include addresses, preferences and logs. Saved locally; review before sharing.",
              )}
            </Text>
            <Button testID="export-logs" label={tr("导出日志", "Export logs")} onPress={() => void saveLogs(false)} />
            <Button
              testID="export-diagnostics"
              label={tr("导出诊断包", "Export diagnostics")}
              onPress={() => void saveLogs(true)}
            />
          </View>
          <If when={exported()}>
            <Text class="text-xs text-success">{tr("已保存到：", "Saved to: ") + exported()}</Text>
          </If>
        </Card>
      </Scroll>
    </View>
  );
}
