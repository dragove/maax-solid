import { signal } from "nsh";
import { ToolFiles } from "maax-native";
import type { ToolsState, ToolSnapshot } from "../../src/shared/types";
import { parseDepotDetails, parseOperBoxDetails, type DepotItemIndex } from "../../src/shared/tools";

const snapshots = signal<ToolsState>({});
let loading: Promise<void> | undefined;
let pending = Promise.resolve();

export const flushRecognition = () => pending;

/** Both the first callback and the first visit wait for the same profile read. */
export function loadRecognition(): Promise<void> {
  return (loading ??= ToolFiles.snapshots()
    .then((data: string) => {
      snapshots.set(JSON.parse(data));
    })
    .catch((error: unknown) => {
      loading = undefined;
      console.warn("Failed to load recognition results", error);
      throw error;
    }));
}

/** Latest results for the selected device, including partial scans. */
export function recognition(deviceId: string | undefined): ToolSnapshot | undefined {
  return deviceId ? snapshots()[deviceId] : undefined;
}

async function itemIndex(): Promise<DepotItemIndex> {
  try {
    return JSON.parse(await ToolFiles.itemIndex());
  } catch (error) {
    console.warn("Failed to load item index", error);
    return {};
  }
}

/** Handle a SubTaskExtraInfo payload without blocking the store's event loop. */
export function onRecognition(deviceId: string, what: string, details: unknown): void {
  if (!deviceId || (what !== "OperBoxInfo" && what !== "DepotInfo")) return;
  const now = Date.now();
  // Serialize the lookup as well as the write: a slower partial frame must not win.
  pending = pending
    .then(async () => {
      await loadRecognition();
      const update: ToolSnapshot =
        what === "OperBoxInfo"
          ? { operbox: parseOperBoxDetails(details, now) }
          : { depot: parseDepotDetails(details, await itemIndex(), now) };
      if (!update.operbox && !update.depot) return;
      const current = snapshots();
      const next = { ...current, [deviceId]: { ...current[deviceId], ...update } };
      snapshots.set(next);
      await ToolFiles.saveSnapshots(JSON.stringify(next));
    })
    .catch((error: unknown) => console.warn("Failed to update recognition results", error));
}
