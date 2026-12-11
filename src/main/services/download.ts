import { createWriteStream } from "node:fs";
import { request as httpRequest, type ClientRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { pipeline } from "node:stream/promises";
import { MaaxError, maaxError } from "../errors";

export interface DownloadOptions {
  readonly total?: number;
  readonly onProgress?: (received: number, total: number) => void;
  /** Maximum total duration; defaults to one hour. */
  readonly timeoutMs?: number;
  /** Abort when no bytes arrive for this long; defaults to two minutes. */
  readonly idleTimeoutMs?: number;
  /** Shown in the error message when the server rejects the request. */
  readonly label?: string;
}

export interface DownloadResult {
  readonly bytes: number;
  readonly total: number;
}

export interface DownloaderApi {
  /**
   * Stream a URL to disk, reporting progress at most five times per second.
   *
   * This uses Node's own `http`/`https` client and never the global `fetch`:
   * Electron ships an older undici build whose parser asserts when a large
   * response body ends while backpressure has paused it (`assert(this.paused)`
   * in `Parser.finish`), which crashes the main process in the middle of a
   * 300 MB core download.
   */
  readonly download: (url: string, destination: string, options?: DownloadOptions) => Promise<DownloadResult>;
}

const MAX_REDIRECTS = 5;
const DEFAULT_TIMEOUT_MS = 60 * 60 * 1000;
const DEFAULT_IDLE_TIMEOUT_MS = 2 * 60 * 1000;
const PROGRESS_INTERVAL_MS = 200;
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

type Timer = ReturnType<typeof setTimeout>;

const declaredLength = (headers: IncomingMessage["headers"]): number => {
  const value = headers["content-length"];
  return typeof value === "string" ? Number(value) || 0 : 0;
};

/** A redirect target is server-controlled, so an unparsable one fails the download. */
const resolveLocation = (location: string, base: string): string => {
  try {
    return new URL(location, base).toString();
  } catch (cause) {
    throw maaxError("无法连接下载服务器", cause);
  }
};

/** One GET; resolves as soon as a response arrives, whatever its status. */
const requestOnce = (url: string, track: (request: ClientRequest) => void): Promise<IncomingMessage> =>
  new Promise((resolve, reject) => {
    let target: URL;
    try {
      target = new URL(url);
    } catch (cause) {
      reject(maaxError("无法连接下载服务器", cause));
      return;
    }
    if (target.protocol !== "http:" && target.protocol !== "https:") {
      reject(maaxError("无法连接下载服务器", `不支持的下载协议：${target.protocol}`));
      return;
    }
    const send = target.protocol === "https:" ? httpsRequest : httpRequest;
    const request = send(target, { method: "GET", headers: { "user-agent": "Maax", connection: "close" } }, resolve);
    track(request);
    request.on("error", (cause) => reject(maaxError("无法连接下载服务器", cause)));
    // `request()` leaves the body unflushed; a GET has none, so this only sends it.
    request.end();
  });

/**
 * Stream a URL to disk.
 *
 * Failure modes are distinguished by what the caller can act on: a stalled
 * server (no byte for `idleTimeoutMs`), a request that never finishes
 * (`timeoutMs`), a rejected status, a truncated body, and a failed write.
 */
export const createDownloader = (): DownloaderApi => {
  const download = async (url: string, destination: string, options: DownloadOptions = {}): Promise<DownloadResult> => {
    const label = options.label ?? "file";
    const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

    let received = 0;
    let declared = 0;
    let lastReport = 0;
    let failure: MaaxError | undefined;
    let request: ClientRequest | undefined;
    let idleTimer: Timer | undefined;

    const report = (force: boolean): void => {
      const now = Date.now();
      if (!force && now - lastReport <= PROGRESS_INTERVAL_MS) return;
      lastReport = now;
      options.onProgress?.(received, declared);
    };

    const fail = (error: MaaxError): void => {
      failure ??= error;
      if (idleTimer !== undefined) clearTimeout(idleTimer);
      idleTimer = undefined;
      // Destroying the request also destroys the response it produced, which
      // rejects the pipeline below; `failure` is what the caller sees.
      request?.destroy();
    };

    const armIdleTimer = (): void => {
      if (idleTimer !== undefined) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        fail(maaxError(`下载超时：服务器在 ${Math.round(idleTimeoutMs / 1000)} 秒内没有返回数据`));
      }, idleTimeoutMs);
    };

    const totalTimer: Timer = setTimeout(() => {
      fail(maaxError(`下载超时：超过 ${Math.round(timeoutMs / 60_000)} 分钟仍未完成`));
    }, timeoutMs);

    const open = async (start: string): Promise<IncomingMessage> => {
      let current = start;
      for (let redirects = 0; ; redirects += 1) {
        const answered = await requestOnce(current, (next) => {
          request = next;
          armIdleTimer();
        });
        if (failure !== undefined) throw failure;
        const status = answered.statusCode ?? 0;
        if (!REDIRECT_STATUSES.has(status)) return answered;
        const location = answered.headers.location;
        // Drain the redirect body so the connection closes instead of stalling.
        answered.resume();
        if (redirects >= MAX_REDIRECTS) {
          throw maaxError(`HTTP ${status} while downloading ${label}`, "重定向次数过多");
        }
        if (location === undefined) {
          throw maaxError(`HTTP ${status} while downloading ${label}`, "缺少 Location 响应头");
        }
        current = resolveLocation(location, current);
      }
    };

    try {
      const response = await open(url);
      const status = response.statusCode ?? 0;
      if (status < 200 || status >= 300) {
        response.resume();
        throw maaxError(`HTTP ${status} while downloading ${label}`);
      }

      declared = declaredLength(response.headers) || options.total || 0;
      const output = createWriteStream(destination);
      response.on("data", (chunk: Buffer) => {
        received += chunk.byteLength;
        armIdleTimer();
        report(false);
      });

      let streamError: unknown;
      try {
        await pipeline(response, output);
      } catch (cause) {
        streamError = cause;
      }

      if (failure !== undefined) throw failure;
      if (declared > 0 && received < declared) {
        throw maaxError(`下载不完整：收到 ${received} / ${declared} 字节`);
      }
      if (streamError !== undefined) {
        throw streamError instanceof MaaxError ? streamError : maaxError("写入下载文件失败", streamError);
      }

      // A chunked response declares no length, so the final tick reports what
      // actually arrived (the old streaming pipeline reported the same total).
      const total = declared || received;
      declared = total;
      report(true);
      return { bytes: received, total };
    } catch (error) {
      throw failure ?? (error instanceof MaaxError ? error : maaxError("无法连接下载服务器", error));
    } finally {
      if (idleTimer !== undefined) clearTimeout(idleTimer);
      clearTimeout(totalTimer);
    }
  };

  return { download };
};
