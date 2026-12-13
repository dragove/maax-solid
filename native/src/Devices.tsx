import { Image, Scroll, Text, View, batch, signal } from "nsh";
import type { ClientType, DeviceDraft, DeviceProfile } from "../../src/shared/types";
import { createDefaultPlanTasks } from "../../src/shared/tasks";
import { Button, Card, Field, Heading, Modal, Select, animate, confirmAction } from "./ui";
import {
  busy,
  capture,
  connect,
  connected,
  connecting,
  core,
  device,
  disconnect,
  discover,
  isRunning,
  navigate,
  report,
  saveWorkspace,
  selectDevice,
  settings,
  tr,
  workspace,
} from "./store";

const clients: ClientType[] = ["Official", "Bilibili", "txwy", "YoStarEN", "YoStarJP", "YoStarKR"];
const profiles = ["General", "MuMuEmulator12", "LDPlayer", "Nox", "BlueStacks", "XYAZ", "WSA", "Androws"];
const option = (value: string) => ({ title: value, value });
const locked = (id: string) => connecting(id) || isRunning(id);

function changedConnection(profile: DeviceProfile, draft: DeviceDraft) {
  return (
    profile.address !== draft.address ||
    profile.adbPath !== draft.adbPath ||
    profile.config !== draft.config ||
    profile.clientType !== draft.clientType
  );
}

async function releaseDevice(id: string) {
  if (locked(id)) return false;
  if (connected(id) && !(await disconnect(id))) return false;
  return !locked(id);
}

async function saveDevice(id: string | undefined, draft: DeviceDraft) {
  if (!id) {
    const now = Date.now();
    const profile = { ...draft, id: crypto.randomUUID(), activePlanId: crypto.randomUUID(), createdAt: now };
    const plan = {
      id: profile.activePlanId,
      deviceId: profile.id,
      name: "Default",
      tasks: createDefaultPlanTasks(),
      createdAt: now,
      updatedAt: now,
    };
    const current = workspace();
    animate();
    if (
      !(await saveWorkspace({
        ...current,
        devices: [...current.devices, profile],
        plans: [...current.plans, plan],
      }))
    )
      return false;
    selectDevice(profile.id);
    return true;
  }

  const original = workspace().devices.find((row) => row.id === id);
  if (!original || locked(id)) return false;
  const changed = changedConnection(original, draft);
  if (changed && !(await releaseDevice(id))) return false;
  const current = workspace();
  return saveWorkspace({
    ...current,
    devices: current.devices.map((row) => {
      if (row.id !== id) return row;
      const next = { ...row, ...draft };
      if (changed) {
        delete next.uuid;
        delete next.lastConnectedAt;
      }
      return next;
    }),
  });
}

async function removeDevice(profile: DeviceProfile) {
  if (
    locked(profile.id) ||
    !(await confirmAction(
      tr(`移除“${profile.name}”？`, `Remove “${profile.name}”?`),
      tr("此设备的任务计划和定时任务也将被删除。", "This also deletes the device’s plans and schedules."),
      tr("移除", "Remove"),
    ))
  )
    return;
  if (!(await releaseDevice(profile.id))) return;
  const current = workspace();
  const devices = current.devices.filter((row) => row.id !== profile.id);
  animate();
  if (
    await saveWorkspace({
      ...current,
      devices,
      plans: current.plans.filter((plan) => plan.deviceId !== profile.id),
    })
  ) {
    if (devices[0] && (!device() || device()?.id === profile.id)) selectDevice(devices[0].id);
  }
}

function DeviceForm(props: {
  profile?: DeviceProfile;
  saving: boolean;
  onSave: (draft: DeviceDraft) => void;
  onClose: () => void;
}) {
  // Take one snapshot per dialog opening; workspace refreshes must not overwrite edits.
  const initial = props.profile;
  const name = signal(initial?.name ?? "");
  const address = signal(initial?.address ?? "");
  const adbPath = signal(initial?.adbPath ?? "");
  const config = signal(initial?.config ?? settings().connectionConfig);
  const client = signal(initial?.clientType ?? settings().clientType);
  const remark = signal(initial?.remark ?? "");
  const scanning = signal(false);
  const found = signal<Pick<DeviceProfile, "address" | "config">[]>();
  const disabled = () => props.saving || (!!initial && locked(initial.id));
  const invalid = () => !address().trim() || address().trim().startsWith("-");

  function choose(serial: string) {
    const result = found()?.find((device) => device.address === serial);
    if (!result) return;
    address.set(serial);
    config.set(result.config);
  }

  async function scan() {
    if (scanning()) return;
    scanning.set(true);
    try {
      const path = adbPath();
      const results = await discover(path);
      if (adbPath() !== path) return;
      animate();
      batch(() => {
        found.set(results);
        if (results.length === 1 && !address().trim()) choose(results[0].address);
      });
    } catch (error) {
      report(error);
    } finally {
      scanning.set(false);
    }
  }

  function submit() {
    if (invalid() || disabled()) return;
    props.onSave({
      name: name().trim() || address().trim(),
      address: address().trim(),
      adbPath: adbPath().trim(),
      config: config(),
      clientType: client(),
      remark: remark().trim(),
    });
  }

  return (
    <View class="gap-3">
      <Field
        label={tr("名称", "Name")}
        value={name()}
        placeholder={tr("例如 MuMu 12", "e.g. MuMu 12")}
        disabled={disabled()}
        onChange={(value) => name.set(value)}
        onSubmit={submit}
      />
      <View class="flex-row items-end gap-2">
        <View class="flex-1 min-w-0">
          <Field
            label={tr("ADB 地址", "ADB address")}
            value={address()}
            placeholder="127.0.0.1:5555"
            disabled={disabled()}
            onChange={(value) => address.set(value)}
            onSubmit={submit}
          />
        </View>
        <Button
          testID="device-scan"
          label={scanning() ? tr("扫描中…", "Scanning…") : tr("扫描设备", "Scan devices")}
          disabled={disabled() || scanning()}
          onPress={() => void scan()}
        />
      </View>
      <If when={address().trim().startsWith("-")}>
        <Text class="text-sm text-destructive">
          {tr("地址不能以连字符开头。", "The address cannot start with a hyphen.")}
        </Text>
      </If>
      <If when={found()}>
        {(results) => (
          <If
            when={results().length}
            else={
              <Text class="text-sm text-muted-foreground">
                {tr(
                  "没有发现可用设备，请启动模拟器或手动填写地址。",
                  "No devices found. Start an emulator or enter an address manually.",
                )}
              </Text>
            }
          >
            <Select
              label={tr("发现的设备", "Detected devices")}
              value={address()}
              items={results().map(({ address }) => option(address))}
              disabled={disabled()}
              onChange={choose}
            />
          </If>
        )}
      </If>
      <Field
        label={tr("ADB 路径", "ADB path")}
        value={adbPath()}
        disabled={disabled()}
        placeholder={settings().adbPath || tr("留空则自动检测", "Leave blank to auto-detect")}
        onChange={(value) => {
          adbPath.set(value);
          found.set(undefined);
        }}
        onSubmit={submit}
      />
      <View class="flex-row gap-3">
        <View class="flex-1 min-w-0">
          <Select
            label={tr("连接配置", "Connection profile")}
            value={config()}
            disabled={disabled()}
            items={[...new Set([...profiles, config()])].map(option)}
            onChange={(value) => config.set(value)}
          />
        </View>
        <View class="flex-1 min-w-0">
          <Select
            label={tr("客户端", "Client")}
            value={client()}
            items={clients.map(option)}
            disabled={disabled()}
            onChange={(value) => {
              const next = clients.find((item) => item === value);
              if (next) client.set(next);
            }}
          />
        </View>
      </View>
      <Field
        label={tr("备注", "Note")}
        value={remark()}
        disabled={disabled()}
        onChange={(value) => remark.set(value)}
        onSubmit={submit}
      />
      <View class="flex-row justify-end gap-2">
        <Button testID="device-cancel" label={tr("取消", "Cancel")} disabled={props.saving} onPress={props.onClose} />
        <Button
          testID="device-save"
          label={initial ? tr("保存", "Save") : tr("添加", "Add")}
          variant="primary"
          disabled={disabled() || invalid()}
          onPress={submit}
        />
      </View>
    </View>
  );
}

function DeviceCard(props: { profile: DeviceProfile; onEdit: () => void; saving: boolean; onRemove: () => void }) {
  const id = () => props.profile.id;
  const selected = () => device()?.id === id();
  const online = () => connected(id());
  const capturing = signal(false);
  const shot = signal<{ url: string; duration: number; profile: DeviceProfile }>();
  const resolution = signal("");
  const preview = () => {
    const image = shot();
    return image && !changedConnection(image.profile, props.profile) ? image : undefined;
  };
  const disabled = () => props.saving || locked(id()) || capturing();
  const status = () =>
    isRunning(id())
      ? tr("运行中", "Running")
      : connecting(id())
        ? tr("连接中…", "Connecting…")
        : online()
          ? tr("已连接", "Connected")
          : tr("未连接", "Offline");

  async function screenshot() {
    if (!online() || capturing()) return;
    capturing.set(true);
    const profile = props.profile;
    const start = Date.now();
    try {
      const url = await capture(profile.id);
      if (url) {
        batch(() => {
          if (url !== shot()?.url) resolution.set("");
          shot.set({ url, duration: Date.now() - start, profile });
        });
      }
    } catch (error) {
      report(error);
    } finally {
      capturing.set(false);
    }
  }

  return (
    <Card>
      <View class="flex-row items-center gap-2">
        <View class="flex-1 min-w-0 gap-1">
          <Text class="truncate text-base font-semibold text-foreground">{props.profile.name}</Text>
          <Text class="truncate text-xs font-mono text-muted-foreground">{props.profile.address}</Text>
        </View>
        <Text class={online() ? "text-sm text-primary" : "text-sm text-muted-foreground"}>{status()}</Text>
      </View>
      <View class="bg-muted items-center justify-center" style={{ aspectRatio: 16 / 9 }}>
        <If
          when={preview()}
          else={
            <Text class="text-sm text-muted-foreground">
              {online()
                ? tr("暂无截图", "No screenshot yet")
                : tr("连接后获取设备截图", "Connect to capture a screenshot")}
            </Text>
          }
        >
          {(image) => (
            <Image
              testID={`device-preview-${id()}`}
              src={image().url}
              class="w-full h-full"
              style={{ objectFit: "contain" }}
              fadeDuration={0}
              onLoad={({ size }) => resolution.set(`${size.width}×${size.height}`)}
              onError={({ message }) => report(new Error(message))}
            />
          )}
        </If>
      </View>
      <View class="flex-row gap-2 items-center">
        <View class="flex-1 gap-1 min-w-0">
          <Text class="truncate text-sm text-foreground">
            {props.profile.clientType} · {props.profile.config}
          </Text>
          <If when={preview()}>
            {(image) => (
              <Text class="text-xs text-muted-foreground">
                {resolution()} {tr("预览", "Preview")} {image().duration} ms
              </Text>
            )}
          </If>
        </View>
        <Button
          testID={`device-capture-${id()}`}
          label={capturing() ? tr("正在截图…", "Capturing…") : tr("截图", "Screenshot")}
          disabled={!online() || capturing() || connecting(id()) || props.saving || busy()}
          onPress={() => void screenshot()}
        />
      </View>
      <Text class="text-xs text-muted-foreground">
        {props.profile.lastConnectedAt
          ? tr("上次连接：", "Last connected: ") + new Date(props.profile.lastConnectedAt).toLocaleString()
          : tr("从未连接", "Never connected")}
      </Text>
      <If when={props.profile.remark}>
        <Text class="line-clamp-2 text-sm text-muted-foreground">{props.profile.remark}</Text>
      </If>
      <View class="flex-row flex-wrap gap-2 items-center">
        <Button
          testID={`device-connect-${id()}`}
          variant={online() ? "default" : "primary"}
          label={
            connecting(id())
              ? tr("连接中…", "Connecting…")
              : online()
                ? tr("断开", "Disconnect")
                : tr("连接", "Connect")
          }
          disabled={disabled() || busy() || (!online() && !core())}
          onPress={() => void (online() ? disconnect(id()) : connect(id())).catch(report)}
        />
        <Button
          testID={`device-select-${id()}`}
          label={selected() ? tr("当前设备", "Selected") : tr("选用", "Select")}
          selected={selected()}
          onPress={() => selectDevice(id())}
        />
        <Button
          testID={`device-edit-${id()}`}
          variant="ghost"
          label={tr("编辑", "Edit")}
          disabled={disabled()}
          onPress={props.onEdit}
        />
        <Button
          testID={`device-remove-${id()}`}
          variant="ghost"
          label={tr("移除", "Remove")}
          disabled={disabled()}
          onPress={props.onRemove}
        />
      </View>
    </Card>
  );
}

export function Devices() {
  const editor = signal<{ profile?: DeviceProfile }>();
  const saving = signal(false);
  const close = () => {
    if (!saving()) editor.set(undefined);
  };

  async function commit(action: () => Promise<void>) {
    if (saving()) return;
    saving.set(true);
    try {
      await action();
    } catch (error) {
      report(error);
    } finally {
      saving.set(false);
    }
  }

  return (
    <View class="flex-1 min-h-0 gap-3">
      <Heading
        title={tr("设备", "Devices")}
        subtitle={tr("连接模拟器或通过 ADB 连接的真实设备。", "Connect an emulator or a real device over ADB.")}
      >
        <Button
          testID="device-add"
          variant="primary"
          label={tr("添加设备", "Add device")}
          disabled={saving()}
          onPress={() => editor.set({})}
        />
      </Heading>
      <Scroll class="flex-1 min-h-0" contentClass="gap-3">
        <If when={!core()}>
          <View class="flex-row items-center gap-2">
            <Text class="text-sm text-muted-foreground">
              {tr("连接设备前请先配置内核。", "Set up a core before connecting.")}
            </Text>
            <Button label={tr("设置", "Settings")} onPress={() => navigate("settings")} />
          </View>
        </If>
        <If
          when={workspace().devices.length}
          else={
            <Card>
              <Text class="text-base font-semibold text-foreground">{tr("还没有设备", "No devices yet")}</Text>
              <Text class="text-sm text-muted-foreground">
                {tr("添加一个模拟器地址，或使用 ADB 连接。", "Add an emulator address or connect over ADB.")}
              </Text>
            </Card>
          }
        >
          <View class="gap-3" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(320px, 1fr))" }}>
            <Each of={workspace().devices} key={(profile) => profile.id}>
              {(profile) => (
                <DeviceCard
                  profile={profile()}
                  saving={saving()}
                  onEdit={() => editor.set({ profile: profile() })}
                  onRemove={() => void commit(() => removeDevice(profile()))}
                />
              )}
            </Each>
          </View>
        </If>
      </Scroll>
      <Modal
        open={!!editor()}
        title={editor()?.profile ? tr("编辑设备", "Edit device") : tr("添加设备", "Add device")}
        onClose={close}
      >
        <If when={editor()}>
          {(editing) => (
            <DeviceForm
              profile={editing().profile}
              saving={saving()}
              onClose={close}
              onSave={(draft) =>
                void commit(async () => {
                  if (await saveDevice(editing().profile?.id, draft)) editor.set(undefined);
                })
              }
            />
          )}
        </If>
      </Modal>
    </View>
  );
}
