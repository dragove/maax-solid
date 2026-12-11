import type { IpcError } from "../shared/schemas";

/**
 * A typed application failure. `describeError` is the only reader: it turns one
 * into the `{ tag, message, detail }` the IPC envelope carries.
 */
export class MaaxError extends Error {
  readonly _tag = "MaaxError";
  readonly detail: string | undefined;

  constructor(message: string, detail?: string) {
    super(message);
    this.detail = detail;
  }
}

/** What a caught value contributes to a message. Declared so the AOT check reads it. */
interface MessageCarrier {
  readonly message: string;
}

const messageOf = (failure: MessageCarrier): string => failure.message;

/** `cause` is untrusted at every adapter boundary, so format it without throwing. */
const describeCause = (cause: unknown): string | undefined => {
  if (cause === undefined) return undefined;
  if (typeof cause === "string") return cause;
  if (cause instanceof Error) return messageOf(cause);
  try {
    return JSON.stringify(cause) ?? Object.prototype.toString.call(cause);
  } catch {
    return Object.prototype.toString.call(cause);
  }
};

export const maaxError = (message: string, cause?: unknown): MaaxError => new MaaxError(message, describeCause(cause));

export function describeError(error: unknown): IpcError {
  if (error instanceof MaaxError) {
    return { tag: error._tag, message: messageOf(error), detail: error.detail };
  }

  if (error instanceof Error) {
    return { tag: error.name || "Error", message: messageOf(error), detail: error.stack };
  }

  return { tag: "Error", message: describeCause(error) ?? "未知错误" };
}
