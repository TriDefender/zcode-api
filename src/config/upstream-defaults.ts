/**
 * Upstream-resilience defaults shared by the config loader and the proxy
 * runtime. Keeping them here means a default changed for `config.yaml` cannot
 * drift from the fallback used when a handler is constructed without config.
 */

export const DEFAULT_UPSTREAM_RETRY = {
  enabled: true,
  maxAttempts: 2,
  baseDelayMs: 2_000,
  maxDelayMs: 60_000,
} as const;

export const DEFAULT_STREAM_TIMEOUTS = {
  headerTimeoutMs: 600_000,
  idleTimeoutMs: 300_000,
} as const;

/**
 * Hard ceiling on retry attempts. `maxAttempts` includes the initial request,
 * so 10 means at most 9 retries. A config typo must not turn one request into
 * hundreds of upstream calls.
 */
export const MAX_UPSTREAM_RETRY_ATTEMPTS = 10;
