import type { ProxyConfig } from "../config/types.js";

export interface HandlerTestConfigOptions {
  retryEnabled?: boolean;
  maxAttempts?: number;
  headerTimeoutMs?: number;
  idleTimeoutMs?: number;
}

/**
 * One full ProxyConfig for handler tests. Keeping the fixture here means a new
 * required config field is added once instead of in every handler test.
 */
export function makeHandlerTestConfig(options: HandlerTestConfigOptions | boolean = {}): ProxyConfig {
  const opts = typeof options === "boolean" ? { retryEnabled: options } : options;
  return {
    server: { port: 8080, host: "0.0.0.0" },
    auth: {},
    provider: "zai",
    plan: "coding-plan",
    providers: {
      zai: { anthropicBase: "https://api.z.ai/api/anthropic", openaiBase: "https://api.z.ai/api/coding/paas/v4" },
      zai_cn: { anthropicBase: "https://open.bigmodel.cn/api/anthropic", openaiBase: "https://open.bigmodel.cn/api/coding/paas/v4" },
    },
    defaultModel: "glm-5.3",
    models: ["glm-5.3"],
    identity: { appVersion: "test-1.0.0", sourceTitle: "cli", refererOrigin: "https://zcode.z.ai" },
    clientIdentity: { mode: "off", ttlSeconds: 900, maxSessions: 1024 },
    responses: { enabled: false, storeMaxEntries: 10, storeTtlMs: 60_000 },
    endpointRouting: { enabled: false, origin: "https://zcode.z.ai" },
    clientSigning: { enabled: false },
    highspeed: { enabled: false, origin: "https://zcode.z.ai", models: [] },
    mcp: { enabled: false, webSearch: false, webReader: false, zread: false, gateway: { enabled: false, upstreamOrigin: "https://zcode.z.ai" } },
    media: { enabled: false, upstreamOrigin: "https://zcode.z.ai" },
    async: { enabled: false, origin: "https://zcode.z.ai", pollIntervalMs: 5000, keepAliveIntervalMs: 3000, maxWaitMs: 0, maxRetries: 3, settleTimeoutMs: 8000, controlTimeoutMs: 15000, defaultModel: "" },
    claim: { enabled: false, auto: false, origin: "https://zcode.z.ai", pollIntervalMs: 300000, cooldownMs: 600000, planId: "" },
    upstream: {
      retry: { enabled: opts.retryEnabled ?? true, maxAttempts: opts.maxAttempts ?? 2, baseDelayMs: 0, maxDelayMs: 10 },
      stream: { headerTimeoutMs: opts.headerTimeoutMs ?? 0, idleTimeoutMs: opts.idleTimeoutMs ?? 0 },
    },
    logging: { level: "info" },
  };
}
