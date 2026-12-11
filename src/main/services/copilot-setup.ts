import { mkdir } from "node:fs/promises";
import {
  CopilotSetupSchema,
  DEFAULT_COPILOT_SETUP,
  type CopilotOptions,
  type CopilotSetup,
} from "../../shared/schemas";
import { mergeCopilotItems } from "../../shared/copilot-mode";
import type { AppPathInfo } from "./paths";
import { readJson, writeJson } from "./json-store";

/**
 * The copilot tab's saved state: the assignment batch and its options.
 *
 * It lives in its own file rather than in a task plan, because clearing a stage
 * with a copilot is a one-off action, not part of the daily queue.
 */
export interface CopilotSetupApi {
  readonly get: () => CopilotSetup;
  readonly updateOptions: (patch: Partial<CopilotOptions>) => Promise<CopilotSetup>;
  readonly setItems: (items: CopilotSetup["items"]) => Promise<CopilotSetup>;
  /** Atomically rewrite the batch; used by the run-progress auto-retire. */
  readonly patchItems: (update: (items: CopilotSetup["items"]) => CopilotSetup["items"]) => Promise<CopilotSetup>;
  readonly reset: () => Promise<CopilotSetup>;
}

export interface CopilotSetupDeps {
  readonly paths: AppPathInfo;
}

/**
 * Construction reads the file, so the factory is async; `get` is a synchronous
 * read. Every mutation runs behind one queue: an auto-retire can race a user
 * toggle, and each update is a read-modify-write of the whole setup.
 */
export const createCopilotSetup = async ({ paths }: CopilotSetupDeps): Promise<CopilotSetupApi> => {
  await mkdir(paths.configDir, { recursive: true }).catch(() => undefined);

  const loaded = await readJson(paths.copilotSetupFile, CopilotSetupSchema, DEFAULT_COPILOT_SETUP);
  let current: CopilotSetup = {
    // A saved batch may still carry the retired isRaid/enabled pair, and an
    // old normal+raid entry pair is one row with both difficulties now.
    items: [...mergeCopilotItems([], loaded.items)],
    options: { ...DEFAULT_COPILOT_SETUP.options, ...loaded.options },
  };

  // One permit: each mutation waits for the previous one to settle, and a
  // rejected mutation does not poison the queue.
  let tail: Promise<void> = Promise.resolve();
  const exclusive = <A>(run: () => Promise<A>): Promise<A> => {
    const result = tail.then(run);
    tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  const write = async (next: CopilotSetup): Promise<CopilotSetup> => {
    current = next;
    await writeJson(paths.copilotSetupFile, next);
    return next;
  };

  const updateOptions = (patch: Partial<CopilotOptions>): Promise<CopilotSetup> =>
    exclusive(async () => {
      const options = { ...current.options, ...patch };
      if (!Number.isFinite(options.loopTimes) || options.loopTimes < 1) options.loopTimes = 1;
      if (!Number.isFinite(options.formationIndex) || options.formationIndex < 0) options.formationIndex = 0;
      if (![0, 1, 2, 3].includes(options.supportUnitUsage)) options.supportUnitUsage = 0;
      return write({ ...current, options });
    });

  const setItems = (items: CopilotSetup["items"]): Promise<CopilotSetup> =>
    exclusive(async () => write({ ...current, items: [...items] }));

  const patchItems = (update: (items: CopilotSetup["items"]) => CopilotSetup["items"]): Promise<CopilotSetup> =>
    exclusive(async () => write({ ...current, items: [...update(current.items)] }));

  const reset = (): Promise<CopilotSetup> =>
    exclusive(async () => write({ items: [], options: { ...DEFAULT_COPILOT_SETUP.options } }));

  return {
    get: () => current,
    updateOptions,
    setItems,
    patchItems,
    reset,
  };
};
