/**
 * Upstream response retry policy.
 *
 * Mirrors the ZCode client's retry layer (`retryWithExponentialBackoff-
 * RespectingRetryHeaders`): retry only transient statuses, honour
 * `retry-after` / `retry-after-ms` and `x-should-retry`, back off
 * exponentially with jitter, and never resend once the response body has been
 * handed to the client.
 *
 * Deliberately conservative defaults (one retry): a coding-plan POST is not
 * free, so a retry only happens when the upstream answered with an error
 * status and no bytes reached the client. `ZCODE_UPSTREAM_RETRY=off` (or
 * `upstream.retry.enabled: false`) restores the pre-retry behavior exactly.
 */
import {
  DEFAULT_UPSTREAM_RETRY as UPSTREAM_RETRY_DEFAULTS,
  MAX_UPSTREAM_RETRY_ATTEMPTS,
} from "../config/upstream-defaults.js";

export interface UpstreamRetryPolicy {
  enabled: boolean;
  /** Total attempts including the initial one. */
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

/** Re-exported so proxy-side callers keep a single import site. */
export const DEFAULT_UPSTREAM_RETRY: UpstreamRetryPolicy = UPSTREAM_RETRY_DEFAULTS;
export { MAX_UPSTREAM_RETRY_ATTEMPTS };

/** Resolve a policy from optional config, filling any missing field. */
export function resolveRetryPolicy(raw?: Partial<UpstreamRetryPolicy>): UpstreamRetryPolicy {
  const attempts = raw?.maxAttempts;
  const base = raw?.baseDelayMs;
  const max = raw?.maxDelayMs;
  return {
    enabled: typeof raw?.enabled === "boolean" ? raw.enabled : DEFAULT_UPSTREAM_RETRY.enabled,
    maxAttempts: Math.min(
      typeof attempts === "number" && Number.isInteger(attempts) && attempts >= 1
        ? attempts
        : DEFAULT_UPSTREAM_RETRY.maxAttempts,
      MAX_UPSTREAM_RETRY_ATTEMPTS,
    ),
    baseDelayMs: typeof base === "number" && Number.isFinite(base) && base >= 0
      ? base
      : DEFAULT_UPSTREAM_RETRY.baseDelayMs,
    maxDelayMs: typeof max === "number" && Number.isFinite(max) && max >= 0
      ? max
      : DEFAULT_UPSTREAM_RETRY.maxDelayMs,
  };
}

const RETRYABLE_STATUS = new Set([408, 409, 429]);

/** Explicit `x-should-retry` override, or undefined when the header is absent/unusable. */
function headerShouldRetry(resp: Response): boolean | undefined {
  const value = resp.headers.get("x-should-retry")?.trim().toLowerCase();
  if (value === "false" || value === "0") return false;
  if (value === "true" || value === "1") return true;
  return undefined;
}

/**
 * True when this response may be retried. `attempt` is the 1-based number of
 * the response that just arrived (initial response = 1).
 */
export function isRetryableResponse(
  resp: Response,
  attempt: number,
  policy: UpstreamRetryPolicy,
): boolean {
  if (!policy.enabled || attempt >= policy.maxAttempts) return false;
  const forced = headerShouldRetry(resp);
  if (forced === false) return false;
  if (forced === true) return true;
  return RETRYABLE_STATUS.has(resp.status) || resp.status >= 500;
}

/**
 * Delay before the next attempt. A server hint wins when it is shorter than
 * 60s or shorter than the computed backoff, then exponential backoff (base,
 * base*2, …) with ±20% jitter, clamped to `maxDelayMs`.
 */
export function retryDelayMs(
  resp: Response,
  attempt: number,
  policy: UpstreamRetryPolicy,
  random: () => number = Math.random,
): number {
  // Compute the backoff first: the client only honours a Retry-After hint
  // when it is shorter than 60s or shorter than the computed backoff, so a
  // huge hint cannot stall an interactive call.
  const jittered = policy.baseDelayMs * 2 ** Math.max(0, attempt - 1) * (0.8 + random() * 0.4);
  const backoff = Math.min(Math.round(jittered), policy.maxDelayMs);

  const msHeader = resp.headers.get("retry-after-ms");
  if (msHeader !== null) {
    const parsed = Number.parseFloat(msHeader);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.min(Math.round(parsed), policy.maxDelayMs);
    }
  }
  let hint: number | undefined;
  const secondsHeader = resp.headers.get("retry-after");
  if (secondsHeader !== null) {
    const trimmed = secondsHeader.trim();
    const seconds = Number.parseFloat(trimmed);
    // Strict decimal seconds: `1e3` is not an HTTP Retry-After value.
    if (Number.isFinite(seconds) && /^\d+(?:\.\d+)?$/.test(trimmed)) {
      hint = Math.max(0, Math.round(seconds * 1000));
    } else {
      const at = Date.parse(trimmed);
      if (Number.isFinite(at)) hint = Math.max(0, at - Date.now());
    }
  }
  if (hint !== undefined && (hint < 60_000 || hint < backoff)) {
    return Math.min(hint, policy.maxDelayMs);
  }
  return backoff;
}

/** Sleep that rejects promptly with AbortError when `signal` aborts. */
export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface RetryUpstreamOptions {
  policy: UpstreamRetryPolicy;
  /** Client-side abort check; stops retrying without resending. */
  isAborted?: () => boolean;
  /** Aborts the backoff sleep promptly when the request is cancelled. */
  signal?: AbortSignal;
  onRetry?: (info: { attempt: number; maxAttempts: number; delayMs: number; status: number }) => void;
  /** Test seam. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Re-dispatch an upstream response while it is retryable. Returns the last
 * response; never consumes the body it hands back. `resend` must build a
 * FRESH Request (the previous body stream is marked used).
 */
export async function retryUpstreamResponse(
  initial: Response,
  resend: () => Promise<Response>,
  opts: RetryUpstreamOptions,
): Promise<Response> {
  let resp = initial;
  for (let attempt = 1; ; attempt += 1) {
    if (opts.isAborted?.()) return resp;
    if (!isRetryableResponse(resp, attempt, opts.policy)) return resp;

    const delayMs = retryDelayMs(resp, attempt, opts.policy);
    opts.onRetry?.({ attempt, maxAttempts: opts.policy.maxAttempts, delayMs, status: resp.status });
    try {
      await (opts.sleep ?? ((ms) => sleepAbortable(ms, opts.signal)))(delayMs);
    } catch (err) {
      // A disconnect during backoff ends the request; keep the response intact.
      if (opts.signal?.aborted) return resp;
      throw err;
    }
    if (opts.isAborted?.()) return resp;
    // The body is never read on an error path; release the socket only when we
    // are actually resending (an aborted backoff must return the body intact).
    void resp.body?.cancel().catch(() => {});
    resp = await resend();
  }
}
