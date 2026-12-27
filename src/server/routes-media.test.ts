/**
 * Media route tests (speech faces — ASR flash + TTS; the four generation
 * families moved to /mcp MCP tools on 2026-11-22, covered by
 * src/mcp/local-tools.test.ts + aggregate.test.ts): full fetch-handler
 * dispatch — proxyApiKey gate, plan / credential gates with the Ark error
 * shape, body caps, 501 surfaces, and ToolHub-backed happy paths
 * (`seed_asr` async task wrapped by the sync flash face; `stepfun_tts`).
 */
import { describe, it, expect } from "bun:test";
import { createFetchHandler } from "./server.js";
import type { ProxyConfig } from "../config/types.js";
import { AuthManager } from "../auth/manager.js";
import type { Credential } from "../auth/types.js";

function makeConfig(overrides: Partial<ProxyConfig> = {}): ProxyConfig {
  return {
    server: { port: 0, host: "127.0.0.1" },
    auth: {},
    provider: "zai",
    plan: "coding-plan",
    providers: {
      zai: { anthropicBase: "https://api.z.ai/api/anthropic", openaiBase: "https://api.z.ai/api/coding/paas/v4" },
      zai_cn: { anthropicBase: "https://open.bigmodel.cn/api/anthropic", openaiBase: "https://open.bigmodel.cn/api/coding/paas/v4" },
    },
    defaultModel: "glm-4.6",
    models: ["glm-4.6"],
    identity: { appVersion: "test-1.0.0", sourceTitle: "cli", refererOrigin: "https://zcode.z.ai" },
    clientIdentity: { mode: "observe", ttlSeconds: 900, maxSessions: 1024 },
    responses: { enabled: true, storeMaxEntries: 1000, storeTtlMs: 86400000 },
    endpointRouting: { enabled: false, origin: "https://zcode.z.ai" },
    clientSigning: { enabled: false },
    highspeed: { enabled: false, origin: "https://zcode.z.ai", models: [] },
    mcp: { enabled: true, webSearch: true, webReader: false, zread: false, gateway: { enabled: true, upstreamOrigin: "https://zcode.test" } },
    media: { enabled: true, upstreamOrigin: "https://zcode.test" },
    async: { enabled: false, origin: "https://zcode.z.ai", pollIntervalMs: 5000, keepAliveIntervalMs: 3000, maxWaitMs: 0, maxRetries: 3, settleTimeoutMs: 8000, controlTimeoutMs: 15000, defaultModel: "" },
    claim: { enabled: false, auto: true, origin: "https://zcode.z.ai", pollIntervalMs: 300000, cooldownMs: 600000, planId: "" },
    logging: { level: "info" },
    ...overrides,
  };
}

function authed(credFields: Partial<Credential> = {}): AuthManager {
  const auth = new AuthManager();
  auth.setOAuthCredential({ apiKey: "sk-x.sec", provider: "zai", jwt: "jwt-1", ...credFields });
  return auth;
}

const json = (payload: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json", ...headers } });

function buildWav(durationSeconds: number, sampleRate = 24000): Uint8Array {
  const frames = Math.max(1, Math.round(durationSeconds * sampleRate));
  const dataLength = frames * 2;
  const out = new Uint8Array(44 + dataLength);
  const view = new DataView(out.buffer);
  const writeAscii = (o: number, t: string) => { for (let i = 0; i < t.length; i++) out[o + i] = t.charCodeAt(i); };
  writeAscii(0, "RIFF"); view.setUint32(4, 36 + dataLength, true); writeAscii(8, "WAVE");
  writeAscii(12, "fmt "); view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  writeAscii(36, "data"); view.setUint32(40, dataLength, true);
  return out;
}
const wav = buildWav(0.25);
const wavB64 = Buffer.from(wav).toString("base64");

/** Upstream stub that answers ToolHub endpoints by URL. */
function mediaUpstreamStub(handlers: {
  toolhub?: (url: string, body: Record<string, unknown>, headers: Record<string, string>) => Response;
}) {
  const calls: Array<{ url: string; body: Record<string, unknown>; headers: Record<string, string> }> = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    // multipart uploads (FormData) and non-JSON bodies parse to {} — URL-based
    // dispatch below is what matters.
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    calls.push({ url, body, headers });
    return handlers.toolhub?.(url, body, headers) ?? json({ code: 1, msg: "stub missing toolhub handler" });
  }) as unknown as typeof fetch;
  return { fetch: impl, calls };
}

/** Happy stub for the ASR upload→invoke→query chain. */
function asrToolhub(asrOutput: Record<string, unknown>) {
  return mediaUpstreamStub({
    toolhub: (url) => {
      if (url.endsWith("/api/v1/toolhub/files")) return json({ code: 0, data: { url: "https://files.test/a.mp3" } });
      if (url.endsWith("/tool/seed_asr/invoke")) return json({ code: 0, data: { state: "SUCCEEDED", output: { task_id: "task-1" } } });
      if (url.endsWith("/tool/seed_asr/tasks/query")) return json({ code: 0, data: { status: "succeeded", output: asrOutput } });
      throw new Error("unexpected " + url);
    },
  });
}

function handler(config: ProxyConfig, auth: AuthManager, fetchImpl?: typeof fetch) {
  return createFetchHandler({
    config,
    auth,
    ...(fetchImpl ? { fetchImpl } : {}),
    mediaRetryDelayMs: 1,
    mediaAsrPollIntervalMs: 1,
    mediaAsrWaitMs: 2000,
  });
}

describe("media routes — gating", () => {
  it("requires the proxy API key when configured (shared gate)", async () => {
    const config = makeConfig({ auth: { proxyApiKey: "sk-proxy" } });
    const resp = await handler(config, authed())(new Request("http://localhost/api/v3/tts/create", { method: "POST", body: "{}" }));
    expect(resp.status).toBe(401);
  });

  it("400s for start-plan with an Ark-shaped plan_unsupported error", async () => {
    const config = makeConfig({ plan: "start-plan" });
    const resp = await handler(config, authed())(new Request("http://localhost/api/v3/tts/create", { method: "POST", body: JSON.stringify({ text: "x" }) }));
    expect(resp.status).toBe(400);
    const body = (await resp.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("plan_unsupported");
    expect(body.error.message).toContain("coding-plan");
    expect("type" in body.error).toBe(false);
  });

  it("400s credentials_unavailable when the credential lacks a JWT", async () => {
    const auth = authed({ jwt: undefined });
    const resp = await handler(makeConfig(), auth)(new Request("http://localhost/api/v3/tts/create", { method: "POST", body: JSON.stringify({ text_prompt: "hi" }) }));
    expect(resp.status).toBe(400);
    const body = (await resp.json()) as { error: { code: string } };
    expect(body.error.code).toBe("credentials_unavailable");
  });

  it("404s every media face when media.enabled=false", async () => {
    const config = makeConfig({ media: { enabled: false, upstreamOrigin: "https://zcode.test" } });
    for (const [path, method] of [
      ["/api/v3/auc/bigmodel/recognize/flash", "POST"],
      ["/api/v3/auc/bigmodel/submit", "POST"],
      ["/api/v3/tts/create", "POST"],
    ] as const) {
      const resp = await handler(config, authed())(new Request(`http://localhost${path}`, { method, body: method === "POST" ? "{}" : undefined }));
      expect(resp.status).toBe(404);
    }
  });
});

describe("media routes — unsupported surfaces", () => {
  it("501s the async ASR pair with the sync alternative spelled out", async () => {
    const h = handler(makeConfig(), authed());
    for (const path of ["/api/v3/auc/bigmodel/submit", "/api/v3/auc/bigmodel/query"]) {
      const resp = await h(new Request(`http://localhost${path}`, { method: "POST", body: "{}" }));
      expect(resp.status).toBe(501);
      const body = (await resp.json()) as { error: { code: string; message: string } };
      expect(body.error.code).toBe("not_supported");
      expect(body.error.message).toContain("recognize/flash");
    }
  });
});

describe("media routes — happy paths (ToolHub speech)", () => {
  it("POST /api/v3/auc/bigmodel/recognize/flash → files upload → seed_asr invoke → tasks/query → X-Api-Status-Code + ms utterances", async () => {
    const stub = asrToolhub({
      text: "你好",
      utterances: [{ text: "你好", start_time: 100, end_time: 1200, words: [{ text: "你好", start_time: 100, end_time: 1200 }], additions: { speaker: "1" } }],
    });
    const resp = await handler(makeConfig(), authed(), stub.fetch)(
      new Request("http://localhost/api/v3/auc/bigmodel/recognize/flash", {
        method: "POST",
        headers: { "x-api-request-id": "caller-req-1", "x-api-resource-id": "volc.bigasr.auc", "x-api-key": "ignored" },
        body: JSON.stringify({ user: { uid: "u" }, audio: { data: "QUJD", format: "mp3", language: "zh-CN" }, request: { model_name: "bigmodel" } }),
      }),
    );
    expect(resp.status).toBe(200);
    expect(resp.headers.get("x-api-status-code")).toBe("20000000");
    expect(resp.headers.get("x-api-request-id")).toBe("caller-req-1");
    const body = (await resp.json()) as { result: { text: string; utterances: Array<{ text: string; start_time: number; end_time: number; additions?: { speaker: string } }> } };
    expect(body.result.text).toBe("你好");
    expect(body.result.utterances[0]).toMatchObject({ text: "你好", start_time: 100, end_time: 1200, additions: { speaker: "1" } });
    expect(stub.calls.map((c) => c.url)).toEqual([
      "https://zcode.test/api/v1/toolhub/files",
      "https://zcode.test/api/v1/toolhub/tool/seed_asr/invoke",
      "https://zcode.test/api/v1/toolhub/tool/seed_asr/tasks/query",
    ]);
    for (const c of stub.calls) {
      expect(c.headers["authorization"]).toBe("Bearer jwt-1");
      expect(c.headers["x-bigmodel-authorization"]).toBe("Bearer sk-x.sec");
      expect(c.headers["x-usage-scenario"]).toBe("video-kit");
    }
    expect(stub.calls[1]!.body).toEqual({ audio: "https://files.test/a.mp3", format: "mp3" });
    expect(stub.calls[1]!.headers["idempotency-key"]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("ASR silent audio answers X-Api-Status-Code 20000003 with an empty body", async () => {
    const stub = asrToolhub({});
    const resp = await handler(makeConfig(), authed(), stub.fetch)(
      new Request("http://localhost/api/v3/auc/bigmodel/recognize/flash", { method: "POST", body: JSON.stringify({ audio: { data: "QUJD", format: "wav" } }) }),
    );
    expect(resp.status).toBe(200);
    expect(resp.headers.get("x-api-status-code")).toBe("20000003");
    expect(await resp.json()).toEqual({});
  });

  it("ASR rejects unsupported formats (ogg/raw) locally with 400 before any upstream call", async () => {
    const stub = mediaUpstreamStub({});
    const resp = await handler(makeConfig(), authed(), stub.fetch)(
      new Request("http://localhost/api/v3/auc/bigmodel/recognize/flash", { method: "POST", body: JSON.stringify({ audio: { data: "QUJD", format: "ogg" } }) }),
    );
    expect(resp.status).toBe(400);
    const body = (await resp.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("invalid_parameter");
    expect(body.error.message).toMatch(/only mp3 \/ wav/);
    expect(stub.calls.length).toBe(0);
  });

  it("POST /api/v3/tts/create → stepfun_tts invoke → {code:0,data:WAV,duration}", async () => {
    const stub = mediaUpstreamStub({
      toolhub: (url, body) => {
        if (!url.endsWith("/tool/stepfun_tts/invoke")) return json({ code: 1, msg: "unexpected" });
        expect(body).toEqual({ text: "你好", voice: "Ethan" });
        return json({ code: 0, data: { state: "SUCCEEDED", output: { audio_base64: wavB64 } } });
      },
    });
    const resp = await handler(makeConfig(), authed(), stub.fetch)(
      new Request("http://localhost/api/v3/tts/create", {
        method: "POST",
        body: JSON.stringify({ model: "seed-tts-2", text_prompt: "你好", audio_config: { format: "mp3" }, references: [{ speaker: "Ethan" }] }),
      }),
    );
    expect(resp.status).toBe(200);
    expect(resp.headers.get("x-api-request-id")).toMatch(/[0-9a-f-]{36}/);
    const body = (await resp.json()) as { code: number; data: string; duration: number };
    expect(body.code).toBe(0);
    expect(body.data).toBe(wavB64);
    expect(body.duration).toBeCloseTo(0.25, 2);
    expect(stub.calls.length).toBe(1);
    expect(stub.calls[0]!.headers["x-usage-scenario"]).toBe("video-kit");
    expect(stub.calls[0]!.headers["authorization"]).toBe("Bearer jwt-1");
    expect(stub.calls[0]!.headers["idempotency-key"]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("TTS: voice omitted → default zixinnansheng; legacy bigtts voice → 400 voice_not_available; >1 references → 400", async () => {
    const bodies: Record<string, unknown>[] = [];
    const stub = mediaUpstreamStub({
      toolhub: (_url, body) => {
        bodies.push(body);
        return json({ code: 0, data: { state: "SUCCEEDED", output: { audio_base64: wavB64 } } });
      },
    });
    const h = handler(makeConfig(), authed(), stub.fetch);
    const noVoice = await h(new Request("http://localhost/api/v3/tts/create", { method: "POST", body: JSON.stringify({ text_prompt: "hi" }) }));
    expect(noVoice.status).toBe(200);
    expect(bodies[0]).toEqual({ text: "hi", voice: "zixinnansheng" });

    const legacy = await h(new Request("http://localhost/api/v3/tts/create", {
      method: "POST",
      body: JSON.stringify({ model: "m", text_prompt: "hi", references: [{ speaker: "zh_male_liufei_uranus_bigtts" }] }),
    }));
    expect(legacy.status).toBe(400);
    expect(((await legacy.json()) as { error: { message: string } }).error.message).toContain("voice_not_available");

    const twoRefs = await h(new Request("http://localhost/api/v3/tts/create", {
      method: "POST",
      body: JSON.stringify({ model: "m", text_prompt: "hi", references: [{ speaker: "Ethan" }, { speaker: "Alfie" }] }),
    }));
    expect(twoRefs.status).toBe(400);
    expect(((await twoRefs.json()) as { error: { message: string } }).error.message).toContain("one voice reference");
  });
});

describe("media routes — body caps and upstream error surfacing", () => {
  it("413s an ASR body over 45 MiB with the chunking hint", async () => {
    const stub = mediaUpstreamStub({});
    const resp = await handler(makeConfig(), authed(), stub.fetch)(
      new Request("http://localhost/api/v3/auc/bigmodel/recognize/flash", {
        method: "POST",
        headers: { "content-length": String(50 * 1024 * 1024) },
        body: "{}",
      }),
    );
    expect(resp.status).toBe(413);
    const body = (await resp.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("request_too_large");
    expect(body.error.message).toContain("45 MiB");
    expect(body.error.message).toContain("chunk");
    expect(stub.calls.length).toBe(0);
  });

  it("413s ASR decoded audio over the 10 MiB ToolHub upload limit", async () => {
    const stub = mediaUpstreamStub({});
    const big = Buffer.alloc(10 * 1024 * 1024 + 1).toString("base64");
    const resp = await handler(makeConfig(), authed(), stub.fetch)(
      new Request("http://localhost/api/v3/auc/bigmodel/recognize/flash", { method: "POST", body: JSON.stringify({ audio: { data: big, format: "wav" } }) }),
    );
    expect(resp.status).toBe(413);
    const body = (await resp.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("request_too_large");
    expect(body.error.message).toContain("10 MiB");
    expect(stub.calls.length).toBe(0);
  });

  it("maps repeated stepfun_tts 429s to 429 rate_limit_exceeded (3 same-key attempts)", async () => {
    const stub = mediaUpstreamStub({ toolhub: () => new Response("slow down", { status: 429 }) });
    const resp = await handler(makeConfig(), authed(), stub.fetch)(
      new Request("http://localhost/api/v3/tts/create", { method: "POST", body: JSON.stringify({ model: "seed-tts-2", text_prompt: "hi" }) }),
    );
    expect(resp.status).toBe(429);
    const body = (await resp.json()) as { error: { code: string } };
    expect(body.error.code).toBe("rate_limit_exceeded");
    expect(stub.calls.length).toBe(3);
    // same Idempotency-Key across retries
    expect(stub.calls[0]!.headers["idempotency-key"]).toBe(stub.calls[2]!.headers["idempotency-key"]);
  });

  it("invalid JSON bodies answer 400 invalid_parameter (Ark shape)", async () => {
    const resp = await handler(makeConfig(), authed())(
      new Request("http://localhost/api/v3/tts/create", { method: "POST", body: "not-json" }),
    );
    expect(resp.status).toBe(400);
    const body = (await resp.json()) as { error: { code: string } };
    expect(body.error.code).toBe("invalid_parameter");
  });
});
