/**
 * Upstream stall watchdogs.
 *
 * The proxy deliberately applies no total timeout to LLM calls (reasoning can
 * legitimately take minutes), but a socket that stops producing bytes used to
 * hang the client and the connection forever. Two bounded watchdogs cover the
 * gaps without capping legitimate work:
 *
 *   - headers: time from dispatch to the response status line.
 *   - stream:  time between body chunks (also covers the first chunk, i.e.
 *              the pre-token "thinking" gap).
 *
 * Both are configurable and `0` disables them, restoring the previous
 * no-timeout behavior exactly.
 */

export type UpstreamTimeoutKind = "headers" | "stream";

export class UpstreamTimeoutError extends Error {
  readonly kind: UpstreamTimeoutKind;

  constructor(kind: UpstreamTimeoutKind) {
    super(kind === "headers"
      ? "upstream did not send response headers in time"
      : "upstream stream stalled (no bytes received)");
    this.name = "UpstreamTimeoutError";
    this.kind = kind;
  }
}

import { DEFAULT_STREAM_TIMEOUTS } from "../config/upstream-defaults.js";

export { DEFAULT_STREAM_TIMEOUTS };

/**
 * Abort `controller` when headers have not arrived within `ms`. Returns the
 * cancel function; a non-positive/NaN value is a no-op (timeouts disabled).
 */
export function startUpstreamHeaderTimer(ms: number, controller: AbortController): () => void {
  if (!Number.isFinite(ms) || ms <= 0) return () => {};
  const timer = setTimeout(() => {
    if (!controller.signal.aborted) controller.abort(new UpstreamTimeoutError("headers"));
  }, ms);
  return () => clearTimeout(timer);
}

/**
 * Wrap an upstream body so a stalled read errors with
 * {@link UpstreamTimeoutError} instead of waiting forever. The timer is armed
 * on stream start and re-armed after every chunk. `onTimeout` lets the caller
 * abort the upstream request so the socket does not linger.
 */
export function withStreamWatchdog(
  body: ReadableStream<Uint8Array>,
  opts: { idleTimeoutMs: number; onTimeout?: () => void },
): ReadableStream<Uint8Array> {
  const ms = opts.idleTimeoutMs;
  if (!Number.isFinite(ms) || ms <= 0) return body;

  const reader = body.getReader();
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let finished = false;

  const clear = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  const fail = (): void => {
    if (finished) return;
    finished = true;
    clear();
    opts.onTimeout?.();
    controller?.error(new UpstreamTimeoutError("stream"));
    void reader.cancel().catch(() => {});
  };
  const arm = (): void => {
    clear();
    timer = setTimeout(fail, ms);
  };

  return new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
      arm();
    },
    async pull(c) {
      try {
        const { done, value } = await reader.read();
        if (finished) return;
        if (done) {
          finished = true;
          clear();
          c.close();
          return;
        }
        arm();
        if (value) c.enqueue(value);
      } catch (err) {
        if (finished) return;
        finished = true;
        clear();
        c.error(err);
      }
    },
    cancel(reason) {
      finished = true;
      clear();
      return reader.cancel(reason);
    },
  });
}
