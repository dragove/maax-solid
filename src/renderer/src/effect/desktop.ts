import "../../../shared/ark";
import { type } from "arktype";
import { Context, Effect, Layer } from "effect";
import type { CommandName, CommandPayloads, CommandResults, MaaxBridge } from "../../../shared/ipc";
import { COMMANDS } from "../../../shared/ipc";
import {
  AppSettingsSchema,
  BootstrapSchema,
  CopilotDetailSchema,
  CopilotFileSchema,
  CopilotSetupSchema,
  CopilotLevelSchema,
  CopilotResolveResultSchema,
  CopilotSearchItemSchema,
  CopilotSearchResultSchema,
  CopilotSetSearchResultSchema,
  CoreInfoSchema,
  CoreReleaseCheckSchema,
  DeviceDiscoverySchema,
  DeviceViewSchema,
  IpcEnvelopeSchema,
  MaaxEventSchema,
  OperatorAvatarSchema,
  OperatorEntrySchema,
  RoguelikeOperatorSchema,
  RecruitmentDataSchema,
  RunHistorySchema,
  ScheduleSchema,
  ResourceApplyResultSchema,
  ResourceCheckSchema,
  ResourceStatusSchema,
  RunSnapshotSchema,
  ScreenshotSchema,
  StageCatalogSchema,
  TaskPlanSchema,
  type MaaxEvent,
} from "../../../shared/schemas";

/**
 * Typed, schema-validated access to the sandboxed preload bridge.
 *
 * The renderer never calls `window.maax` directly. Commands are exposed as
 * Effects so callers can compose retries, timeouts and interruption, and every
 * response is decoded before it reaches application state.
 */
export class DesktopBridge extends Context.Service<
  DesktopBridge,
  {
    readonly invoke: (command: string, payload: unknown) => Promise<unknown>;
  }
>()("maax/DesktopBridge") {}

export class DesktopBridgeError extends Error {
  readonly _tag = "DesktopBridgeError";
  readonly operation: string;
  readonly reason: string;

  constructor(operation: string, reason: string) {
    // Without this the base error keeps an empty message and call sites that
    // print `error.message` show nothing.
    super(`${operation}: ${reason}`);
    this.operation = operation;
    this.reason = reason;
  }
}

/** One construction path so `message` never drifts from the visible text. */
const bridgeError = (operation: string, reason: string): DesktopBridgeError =>
  new DesktopBridgeError(operation, reason);

/** Human-readable text for a failed command, including typed bridge errors. */
export function describeError(cause: unknown): string {
  if (cause instanceof DesktopBridgeError) {
    return `${cause.operation}: ${cause.reason}`;
  }
  return cause instanceof Error ? cause.message : String(cause);
}

function getBridge(): MaaxBridge {
  if (!window.maax) {
    throw new Error("The secure preload bridge is unavailable.");
  }
  return window.maax;
}

/**
 * The result contract of every command. Typing the table per command is what
 * keeps `command()` free of casts: a mismatch between a contract and
 * `CommandResults` is a compile error here.
 */
type ResultContract<C extends CommandName> = { readonly assert: (data: unknown) => CommandResults[C] };

const resultSchemas: { readonly [C in CommandName]: ResultContract<C> } = {
  [COMMANDS.bootstrap]: BootstrapSchema,
  [COMMANDS.updateSettings]: AppSettingsSchema,
  [COMMANDS.pickAndAddCore]: CoreInfoSchema.or("null"),
  [COMMANDS.addCore]: CoreInfoSchema,
  [COMMANDS.setActiveCore]: type({
    settings: AppSettingsSchema,
    cores: CoreInfoSchema.array(),
  }),
  [COMMANDS.removeCore]: CoreInfoSchema.array(),
  [COMMANDS.refreshCores]: CoreInfoSchema.array(),
  [COMMANDS.downloadCore]: CoreInfoSchema.or("null"),
  [COMMANDS.checkCoreUpdate]: CoreReleaseCheckSchema,
  [COMMANDS.repairCore]: CoreInfoSchema.array(),
  [COMMANDS.moveCore]: CoreInfoSchema.array(),
  [COMMANDS.resourceStatus]: ResourceStatusSchema,
  [COMMANDS.checkResourceUpdate]: ResourceCheckSchema,
  [COMMANDS.updateResource]: ResourceApplyResultSchema,
  [COMMANDS.rollbackResource]: ResourceApplyResultSchema,
  [COMMANDS.stageCatalog]: StageCatalogSchema,
  [COMMANDS.discoverDevices]: DeviceDiscoverySchema,
  [COMMANDS.addDevice]: DeviceViewSchema,
  [COMMANDS.updateDevice]: DeviceViewSchema,
  [COMMANDS.removeDevice]: DeviceViewSchema.array(),
  [COMMANDS.connectDevice]: DeviceViewSchema,
  [COMMANDS.disconnectDevice]: DeviceViewSchema,
  [COMMANDS.screenshotDevice]: ScreenshotSchema,
  [COMMANDS.savePlan]: TaskPlanSchema,
  [COMMANDS.removePlan]: TaskPlanSchema.array(),
  [COMMANDS.createPlan]: TaskPlanSchema,
  [COMMANDS.duplicatePlan]: TaskPlanSchema,
  [COMMANDS.renamePlan]: TaskPlanSchema,
  [COMMANDS.importPlan]: TaskPlanSchema.or("null"),
  [COMMANDS.exportPlan]: type("string | null"),
  [COMMANDS.setActivePlan]: DeviceViewSchema,
  [COMMANDS.importCopilot]: CopilotFileSchema.or("null"),
  [COMMANDS.pickVideo]: type("string | null"),
  [COMMANDS.resolveCopilot]: CopilotResolveResultSchema,
  [COMMANDS.readCopilotDetail]: CopilotDetailSchema.or("null"),
  [COMMANDS.searchCopilot]: CopilotSearchResultSchema,
  [COMMANDS.searchCopilotSets]: CopilotSetSearchResultSchema,
  [COMMANDS.copilotSetItems]: CopilotSearchItemSchema.array(),
  [COMMANDS.searchCopilotLevels]: CopilotLevelSchema.array(),
  [COMMANDS.searchOperators]: OperatorEntrySchema.array(),
  [COMMANDS.roguelikeOperators]: RoguelikeOperatorSchema.array(),
  [COMMANDS.operatorAvatars]: OperatorAvatarSchema.array(),
  [COMMANDS.updateCopilotOptions]: CopilotSetupSchema,
  [COMMANDS.setCopilotItems]: CopilotSetupSchema,
  [COMMANDS.startCopilot]: RunSnapshotSchema,
  [COMMANDS.startRun]: RunSnapshotSchema,
  [COMMANDS.stopRun]: RunSnapshotSchema,
  [COMMANDS.runHistory]: RunHistorySchema,
  [COMMANDS.clearHistory]: RunHistorySchema,
  [COMMANDS.saveSchedule]: ScheduleSchema.array(),
  [COMMANDS.recruitmentData]: RecruitmentDataSchema,
  [COMMANDS.startTool]: RunSnapshotSchema,
  [COMMANDS.exportLogs]: type("string | null"),
  [COMMANDS.exportDiagnostics]: type("string | null"),
} as const;

export function command<C extends CommandName>(
  name: C,
  payload: CommandPayloads[C],
): Effect.Effect<CommandResults[C], DesktopBridgeError, DesktopBridge> {
  return Effect.gen(function* () {
    const bridge = yield* DesktopBridge;
    const raw = yield* Effect.tryPromise({
      try: () => bridge.invoke(name, payload),
      catch: (cause) => bridgeError(name, cause instanceof Error ? cause.message : String(cause)),
    });

    const envelope = IpcEnvelopeSchema(raw);
    if (envelope instanceof type.errors) {
      return yield* Effect.fail(bridgeError(`${name}/envelope`, envelope.summary));
    }

    if (!envelope.ok) {
      return yield* Effect.fail(
        bridgeError(
          envelope.error.tag,
          envelope.error.detail ? `${envelope.error.message} (${envelope.error.detail})` : envelope.error.message,
        ),
      );
    }

    return yield* Effect.try({
      try: () => resultSchemas[name].assert(envelope.value),
      catch: (cause) => bridgeError(`${name}/result`, cause instanceof Error ? cause.message : String(cause)),
    });
  });
}

export const bootstrap = command(COMMANDS.bootstrap, undefined);

export const DesktopBridgeLive = Layer.succeed(DesktopBridge, {
  invoke: (commandName, payload) => getBridge().invoke(commandName, payload),
});

/** Subscribe to validated main-process events. Returns an unsubscribe function. */
export function subscribeEvents(listener: (event: MaaxEvent) => void): () => void {
  return getBridge().subscribe((raw) => {
    const event = MaaxEventSchema(raw);
    if (event instanceof type.errors) {
      console.error("Dropped invalid renderer event", event.summary);
      return;
    }
    listener(event);
  });
}
