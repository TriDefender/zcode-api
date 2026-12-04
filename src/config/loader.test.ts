/**
 * Tests for config loader.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadConfig } from "./loader.js";

const TMP = join(tmpdir(), `zcode-proxy-test-${Date.now()}`);

function writeYaml(content: string): string {
  mkdirSync(TMP, { recursive: true });
  const p = join(TMP, "config.yaml");
  writeFileSync(p, content, "utf-8");
  return p;
}

beforeEach(() => {
  // Clean env overrides
  delete process.env.ZCODE_PROXY_PORT;
  delete process.env.ZCODE_PROXY_API_KEY;
  delete process.env.ZCODE_PROVIDER;
  delete process.env.ZCODE_SOURCE_TITLE;
  delete process.env.ZCODE_REFERER_ORIGIN;
  delete process.env.ZCODE_IDENTITY_DEVICE_MID;
  delete process.env.ZCODE_ASYNC_ENABLED;
  delete process.env.ZCODE_ASYNC_ORIGIN;
  delete process.env.ZCODE_CLAIM_ENABLED;
  delete process.env.ZCODE_CLAIM_AUTO;
  delete process.env.ZCODE_CLAIM_ORIGIN;
  delete process.env.ZCODE_CLAIM_POLL_INTERVAL_MS;
  delete process.env.ZCODE_MCP_GATEWAY;
  delete process.env.ZCODE_MCP_GATEWAY_ORIGIN;
  delete process.env.ZCODE_MEDIA_GATEWAY;
  delete process.env.ZCODE_MEDIA_GATEWAY_ORIGIN;
  delete process.env.ZCODE_UPSTREAM_RETRY;
  delete process.env.ZCODE_UPSTREAM_RETRY_MAX_ATTEMPTS;
  delete process.env.ZCODE_UPSTREAM_RETRY_BASE_DELAY_MS;
  delete process.env.ZCODE_UPSTREAM_RETRY_MAX_DELAY_MS;
  delete process.env.ZCODE_STREAM_HEADER_TIMEOUT_MS;
  delete process.env.ZCODE_STREAM_IDLE_TIMEOUT_MS;
});

afterEach(() => {
  rmSync(TMP, { recursive: true, force: true });
});

describe("upstream defaults", () => {
  it("uses the shared retry and timeout defaults", () => {
    const cfg = loadConfig(writeYaml(``));
    expect(cfg.upstream).toEqual({
      retry: { enabled: true, maxAttempts: 2, baseDelayMs: 2000, maxDelayMs: 60000 },
      stream: { headerTimeoutMs: 600000, idleTimeoutMs: 300000 },
    });
  });

  it("caps a runaway retry-attempt setting", () => {
    const path = writeYaml(`upstream:\n  retry:\n    maxAttempts: 100\n`);
    expect(loadConfig(path).upstream?.retry.maxAttempts).toBe(10);
  });
});

describe("identity.deviceMid", () => {
  it("loads identity.deviceMid from YAML", () => {
    const path = writeYaml(`
server:
  port: 9090
  host: "127.0.0.1"
provider: zai
identity:
  deviceMid: "0f1e2d3c-4b5a-4978-8796-a5b4c3d2e1f0"
`);
    const cfg = loadConfig(path);
    expect(cfg.identity.deviceMid).toBe("0f1e2d3c-4b5a-4978-8796-a5b4c3d2e1f0");
  });

  it("leaves identity.deviceMid undefined when the key is absent or empty", () => {
    const path = writeYaml(`
server:
  port: 9090
  host: "127.0.0.1"
provider: zai
identity:
  deviceMid: ""
`);
    expect(loadConfig(path).identity.deviceMid).toBeUndefined();

    const path2 = writeYaml(`
server:
  port: 9090
provider: zai
`);
    expect(loadConfig(path2).identity.deviceMid).toBeUndefined();
  });

  it("trims whitespace around identity.deviceMid", () => {
    const path = writeYaml(`
server:
  port: 9090
provider: zai
identity:
  deviceMid: "  0f1e2d3c-4b5a-4978-8796-a5b4c3d2e1f0  "
`);
    expect(loadConfig(path).identity.deviceMid).toBe("0f1e2d3c-4b5a-4978-8796-a5b4c3d2e1f0");
  });

  // Android: NodeRunner injects the app-private UUID as an env var and never
  // writes identity.deviceMid into config.yaml — the claim plane reads the
  // resolved value, so dropping the env here made every claim POST hit biz
  // 3001 "parameter error" (missing X-Device-Mid) on the app.
  it("takes identity.deviceMid from ZCODE_IDENTITY_DEVICE_MID when YAML has none", () => {
    const path = writeYaml(`
server:
  port: 9090
provider: zai
`);
    process.env.ZCODE_IDENTITY_DEVICE_MID = "0d2c62ae-717c-4d88-9bbe-24c28fd45ed6";
    expect(loadConfig(path).identity.deviceMid).toBe("0d2c62ae-717c-4d88-9bbe-24c28fd45ed6");
  });

  it("prefers ZCODE_IDENTITY_DEVICE_MID over YAML (blank env falls through)", () => {
    const path = writeYaml(`
server:
  port: 9090
provider: zai
identity:
  deviceMid: "0f1e2d3c-4b5a-4978-8796-a5b4c3d2e1f0"
`);
    process.env.ZCODE_IDENTITY_DEVICE_MID = "11111111-2222-4333-8444-555555555555";
    expect(loadConfig(path).identity.deviceMid).toBe("11111111-2222-4333-8444-555555555555");

    process.env.ZCODE_IDENTITY_DEVICE_MID = "   ";
    expect(loadConfig(path).identity.deviceMid).toBe("0f1e2d3c-4b5a-4978-8796-a5b4c3d2e1f0");
  });
});

describe("loadConfig", () => {
  it("loads a valid YAML config with all fields", () => {
    const path = writeYaml(`
server:
  port: 9090
  host: "127.0.0.1"
auth:
  proxyApiKey: "proxy-secret"
provider: bigmodel
defaultModel: glm-4.6
models:
  - glm-4.6
  - glm-4.5
logging:
  level: debug
`);
    const cfg = loadConfig(path);
    expect(cfg.server.port).toBe(9090);
    expect(cfg.server.host).toBe("127.0.0.1");
    expect(cfg.auth.proxyApiKey).toBe("proxy-secret");
    // Legacy fold: `bigmodel` was the pre-2026-11-22 config label for the CN
    // family — folded to zai_cn (2026-11-22 label retirement).
    expect(cfg.provider).toBe("zai_cn");
    expect(cfg.defaultModel).toBe("glm-4.6");
    expect(cfg.models).toEqual(["glm-4.6", "glm-4.5"]);
    expect(cfg.logging.level).toBe("debug");
  });

  it("applies defaults for missing optional fields", () => {
    const path = writeYaml(`
`);
    const cfg = loadConfig(path);
    expect(cfg.server.port).toBe(8080);
    expect(cfg.server.host).toBe("0.0.0.0");
    expect(cfg.provider).toBe("zai");
    expect(cfg.defaultModel).toBe("glm-5.3");
    expect(cfg.models).toEqual(["glm-5.4", "glm-5.3", "glm-5.3-flash"]);
    expect(cfg.logging.level).toBe("info");
    expect(cfg.providers.zai.anthropicBase).toBe("https://api.z.ai/api/anthropic");
    expect(cfg.providers.zai_cn.openaiBase).toBe("https://open.bigmodel.cn/api/coding/paas/v4");
    expect(cfg.clientIdentity).toEqual({ mode: "enforce", ttlSeconds: 900, maxSessions: 1024 });
    expect(cfg.responses).toEqual({ enabled: true, storeMaxEntries: 1000, storeTtlMs: 86400000 });
    expect(cfg.mcp).toEqual({ enabled: true, webSearch: true, webReader: false, zread: false, gateway: { enabled: true, upstreamOrigin: "https://zcode.z.ai" } });
    expect(cfg.async).toEqual({
      enabled: false,
      origin: "https://zcode.z.ai",
      pollIntervalMs: 5000,
      keepAliveIntervalMs: 3000,
      maxWaitMs: 0,
      maxRetries: 3,
      settleTimeoutMs: 8000,
      controlTimeoutMs: 15000,
      defaultModel: "",
    });
    expect(cfg.claim).toEqual({
      enabled: true,
      auto: true,
      origin: "https://zcode.z.ai",
      pollIntervalMs: 300000,
      cooldownMs: 600000,
      planId: "",
    });
  });

  it("clientIdentity: YAML values override defaults", () => {
    const path = writeYaml(`
clientIdentity:
  mode: enforce
  ttlSeconds: 60
  maxSessions: 8
`);
    const cfg = loadConfig(path);
    expect(cfg.clientIdentity).toEqual({ mode: "enforce", ttlSeconds: 60, maxSessions: 8 });
  });

  it("responses + mcp: YAML values override defaults", () => {
    const path = writeYaml(`
responses:
  enabled: false
  store:
    maxEntries: 50
    ttlMs: 3600000
mcp:
  enabled: true
  webSearch: false
  webReader: true
  zread: true
`);
    const cfg = loadConfig(path);
    expect(cfg.responses).toEqual({ enabled: false, storeMaxEntries: 50, storeTtlMs: 3600000 });
    expect(cfg.mcp).toEqual({ enabled: true, webSearch: false, webReader: true, zread: true, gateway: { enabled: true, upstreamOrigin: "https://zcode.z.ai" } });
  });

  describe("mcp.gateway", () => {
  it("rejects a non-https non-loopback upstreamOrigin", () => {
    const path = writeYaml(`
server:
  port: 9090
provider: zai
mcp:
  gateway:
    upstreamOrigin: "http://zcode.example.com"
`);
    expect(() => loadConfig(path)).toThrow("mcp.gateway.upstreamOrigin");
  });

  it("YAML overrides enabled and upstreamOrigin", () => {
    const path = writeYaml(`
server:
  port: 9090
provider: zai
mcp:
  gateway:
    enabled: false
    upstreamOrigin: "https://mirror.example.com"
`);
    const cfg = loadConfig(path);
    expect(cfg.mcp.gateway).toEqual({ enabled: false, upstreamOrigin: "https://mirror.example.com" });
  });

  it("env overrides beat YAML", () => {
    process.env.ZCODE_MCP_GATEWAY = "false";
    process.env.ZCODE_MCP_GATEWAY_ORIGIN = "https://env.example.com";
    const path = writeYaml(`
server:
  port: 9090
provider: zai
mcp:
  gateway:
    enabled: true
    upstreamOrigin: "https://yaml.example.com"
`);
    const cfg = loadConfig(path);
    expect(cfg.mcp.gateway).toEqual({ enabled: false, upstreamOrigin: "https://env.example.com" });
  });

  it("env enabled=true does not shadow the YAML origin", () => {
    process.env.ZCODE_MCP_GATEWAY = "true";
    const path = writeYaml(`
server:
  port: 9090
provider: zai
mcp:
  gateway:
    upstreamOrigin: "https://yaml.example.com"
`);
    const cfg = loadConfig(path);
    expect(cfg.mcp.gateway).toEqual({ enabled: true, upstreamOrigin: "https://yaml.example.com" });
  });
});

describe("media", () => {
  it("defaults to enabled + zcode.z.ai when the section is absent", () => {
    const path = writeYaml(`
server:
  port: 9090
provider: zai
`);
    const cfg = loadConfig(path);
    expect(cfg.media).toEqual({ enabled: true, upstreamOrigin: "https://zcode.z.ai" });
  });

  it("YAML overrides enabled and upstreamOrigin", () => {
    const path = writeYaml(`
server:
  port: 9090
provider: zai
media:
  enabled: false
  upstreamOrigin: "https://mirror.example.com"
`);
    const cfg = loadConfig(path);
    expect(cfg.media).toEqual({ enabled: false, upstreamOrigin: "https://mirror.example.com" });
  });

  it("env overrides beat YAML", () => {
    process.env.ZCODE_MEDIA_GATEWAY = "false";
    process.env.ZCODE_MEDIA_GATEWAY_ORIGIN = "https://env.example.com";
    const path = writeYaml(`
server:
  port: 9090
provider: zai
media:
  enabled: true
  upstreamOrigin: "https://yaml.example.com"
`);
    const cfg = loadConfig(path);
    expect(cfg.media).toEqual({ enabled: false, upstreamOrigin: "https://env.example.com" });
  });

  it("env enabled=true does not shadow the YAML origin", () => {
    process.env.ZCODE_MEDIA_GATEWAY = "true";
    const path = writeYaml(`
server:
  port: 9090
provider: zai
media:
  upstreamOrigin: "https://yaml.example.com"
`);
    const cfg = loadConfig(path);
    expect(cfg.media).toEqual({ enabled: true, upstreamOrigin: "https://yaml.example.com" });
  });

  it("rejects a non-https non-loopback upstreamOrigin", () => {
    const path = writeYaml(`
server:
  port: 9090
provider: zai
media:
  upstreamOrigin: "http://zcode.example.com"
`);
    expect(() => loadConfig(path)).toThrow("media.upstreamOrigin");
  });
});

  it("async: YAML values override defaults", () => {
    const path = writeYaml(`
async:
  enabled: true
  origin: "https://custom.example.com"
  pollIntervalMs: 1000
  keepAliveIntervalMs: 500
  maxWaitMs: 600000
  maxRetries: 5
  settleTimeoutMs: 3000
  controlTimeoutMs: 8000
  defaultModel: "glm-5"
`);
    const cfg = loadConfig(path);
    expect(cfg.async).toEqual({
      enabled: true,
      origin: "https://custom.example.com",
      pollIntervalMs: 1000,
      keepAliveIntervalMs: 500,
      maxWaitMs: 600000,
      maxRetries: 5,
      settleTimeoutMs: 3000,
      controlTimeoutMs: 8000,
      defaultModel: "glm-5",
    });
  });

  it("async: snake_case YAML keys also accepted", () => {
    const path = writeYaml(`
async:
  poll_interval_ms: 2000
  keepalive_interval_ms: 700
  max_wait_ms: 300000
  max_retries: 2
  settle_timeout_ms: 4000
  control_timeout_ms: 9000
`);
    const cfg = loadConfig(path);
    expect(cfg.async.pollIntervalMs).toBe(2000);
    expect(cfg.async.keepAliveIntervalMs).toBe(700);
    expect(cfg.async.maxWaitMs).toBe(300000);
    expect(cfg.async.maxRetries).toBe(2);
    expect(cfg.async.settleTimeoutMs).toBe(4000);
    expect(cfg.async.controlTimeoutMs).toBe(9000);
  });

  it("async: ZCODE_ASYNC_ENABLED env overrides YAML", () => {
    const path = writeYaml(`
async:
  enabled: false
`);
    process.env.ZCODE_ASYNC_ENABLED = "true";
    const cfg = loadConfig(path);
    expect(cfg.async.enabled).toBe(true);
  });

  it("claim: YAML values override defaults", () => {
    const path = writeYaml(`
claim:
  enabled: true
  auto: false
  origin: "https://zcode.z.ai"
  pollIntervalMs: 60000
  cooldownMs: 120000
  planId: "weekend-special"
`);
    const cfg = loadConfig(path);
    expect(cfg.claim).toEqual({
      enabled: true,
      auto: false,
      origin: "https://zcode.z.ai",
      pollIntervalMs: 60000,
      cooldownMs: 120000,
      planId: "weekend-special",
    });
  });

  it("claim: ZCODE_CLAIM_ENABLED / ZCODE_CLAIM_POLL_INTERVAL_MS env override", () => {
    const path = writeYaml(`
claim:
  enabled: false
`);
    process.env.ZCODE_CLAIM_ENABLED = "true";
    process.env.ZCODE_CLAIM_POLL_INTERVAL_MS = "45000";
    const cfg = loadConfig(path);
    expect(cfg.claim.enabled).toBe(true);
    expect(cfg.claim.pollIntervalMs).toBe(45000);
  });

  it("async: maxWaitMs=0 is allowed (non-negative, not positive)", () => {
    const path = writeYaml(`
async:
  maxWaitMs: 0
`);
    const cfg = loadConfig(path);
    expect(cfg.async.maxWaitMs).toBe(0);
  });

  it("async: throws on negative maxWaitMs", () => {
    const path = writeYaml(`
async:
  maxWaitMs: -1
`);
    expect(() => loadConfig(path)).toThrow(/non-negative/);
  });

  it("async: throws on zero pollIntervalMs (must be positive)", () => {
    const path = writeYaml(`
async:
  pollIntervalMs: 0
`);
    expect(() => loadConfig(path)).toThrow(/positive integer/);
  });

  it("throws on invalid clientIdentity.mode", () => {
    const path = writeYaml(`
clientIdentity:
  mode: always
`);
    expect(() => loadConfig(path)).toThrow(/Invalid clientIdentity\.mode/);
  });

  it("plan: accepts coding-plan and start-plan, defaults when absent (CL-07)", () => {
    const coding = loadConfig(writeYaml("plan: coding-plan\n"));
    expect(coding.plan).toBe("coding-plan");
    const start = loadConfig(writeYaml("plan: start-plan\n"));
    expect(start.plan).toBe("start-plan");
    const dflt = loadConfig(writeYaml("server:\n  port: 8080\n"));
    expect(dflt.plan).toBe("coding-plan");
  });

  it("plan: THROWS on a typo'd value instead of silently falling back (CL-07)", () => {
    // NOTE: `plan:` with NO value parses as null → default (tested above);
    // only a present-but-unrecognized string throws.
    for (const bad of ["start_plan", "startplan", "Start-Plan", "team-plan", "openai-plan"]) {
      const path = writeYaml(`plan: ${bad}\n`);
      expect(() => loadConfig(path), `plan: ${bad}`).toThrow(/Invalid plan/);
    }
  });

  it("env vars override YAML values", () => {
    const path = writeYaml(`
server:
  port: 9090
provider: zai
`);
    process.env.ZCODE_PROXY_PORT = "3000";
    process.env.ZCODE_PROXY_API_KEY = "fromenv-proxy";
    process.env.ZCODE_PROVIDER = "bigmodel";

    const cfg = loadConfig(path);
    expect(cfg.server.port).toBe(3000);
    expect(cfg.auth.proxyApiKey).toBe("fromenv-proxy");
    // Legacy fold: the retired bigmodel label maps to zai_cn.
    expect(cfg.provider).toBe("zai_cn");
  });

  it("throws when port is out of range", () => {
    const path = writeYaml(`
server:
  port: 99999
`);
    expect(() => loadConfig(path)).toThrow(/out of range/);
  });

  it("throws on invalid provider", () => {
    const path = writeYaml(`
provider: openai
`);
    expect(() => loadConfig(path)).toThrow(/Invalid provider/);
  });

  it("ignores legacy auth.mode/auth.apiKey keys (oauth-only proxy)", () => {
    const path = writeYaml(`
auth:
  mode: apikey
  apiKey: "legacy-key"
  proxyApiKey: "client-secret"
`);
    const cfg = loadConfig(path);
    expect(cfg.auth).toEqual({ proxyApiKey: "client-secret" });
  });

  it("throws when config file not found", () => {
    expect(() => loadConfig("/nonexistent/path/config.yaml")).toThrow(/not found/);
  });

  it("auto-adds defaultModel to models list if missing", () => {
    const path = writeYaml(`
defaultModel: glm-5
models:
  - glm-4.6
`);
    const cfg = loadConfig(path);
    expect(cfg.models).toContain("glm-5");
    expect(cfg.models).toContain("glm-4.6");
  });

  it("identity: appVersion is code-pinned (3.16.3), sourceTitle/refererOrigin overridable", () => {
    const path = writeYaml(`
identity:
  appVersion: "9.9.9"
  sourceTitle: "electron"
  refererOrigin: "https://example.com"
`);
    const cfg = loadConfig(path);
    expect(cfg.identity.appVersion).toBe("4.0.0");
    expect(cfg.identity.sourceTitle).toBe("electron");
    expect(cfg.identity.refererOrigin).toBe("https://example.com");
  });
});
