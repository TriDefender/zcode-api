import { describe, expect, it } from "bun:test";
import { proxyRequest } from "./handler.js";
import { AuthManager } from "../auth/manager.js";
import type { HighspeedManager } from "../highspeed/manager.js";
import { makeHandlerTestConfig } from "./handler-test-config.js";

const ANTHROPIC_OK = {
  id: "msg_retry",
  type: "message",
  role: "assistant",
  model: "glm-5.3",
  content: [{ type: "text", text: "retried" }],
  stop_reason: "end_turn",
  stop_sequence: null,
  usage: { input_tokens: 3, output_tokens: 2 },
};

function request(): Request {
  return new Request("http://localhost/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "glm-5.3", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
  });
}

function auth(): AuthManager {
  const manager = new AuthManager();
  manager.setOAuthCredential({ apiKey: "key", secret: "secret", provider: "zai" });
  return manager;
}

describe("handler upstream retry", () => {
  it("retries a 503 and returns the successful response", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(JSON.stringify({ error: { type: "overloaded" } }), {
          status: 503,
          headers: { "content-type": "application/json", "retry-after": "0" },
        });
      }
      return new Response(JSON.stringify(ANTHROPIC_OK), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const resp = await proxyRequest(request(), "anthropic", {
      config: makeHandlerTestConfig(),
      auth: auth(),
      fetchImpl,
    });
    expect(resp.status).toBe(200);
    expect(calls).toBe(2);
    expect(await resp.text()).toContain("retried");
  });

  it("does not retry when the policy is disabled", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return new Response(JSON.stringify({ error: { type: "overloaded" } }), {
        status: 503,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const resp = await proxyRequest(request(), "anthropic", {
      config: makeHandlerTestConfig(false),
      auth: auth(),
      fetchImpl,
    });
    expect(resp.status).toBe(503);
    expect(calls).toBe(1);
  });

  it("returns the final transient status once the attempt budget is spent", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return new Response("{\"error\":{\"type\":\"overloaded\"}}", {
        status: 503,
        headers: { "content-type": "application/json", "retry-after": "0" },
      });
    }) as unknown as typeof fetch;

    const resp = await proxyRequest(request(), "anthropic", {
      config: makeHandlerTestConfig({ maxAttempts: 2 }),
      auth: auth(),
      fetchImpl,
    });
    expect(resp.status).toBe(503);
    expect(calls).toBe(2);
    expect(resp.headers.get("retry-after")).toBe("0");
  });

  it("returns 502 when the retry dispatch throws", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      if (calls === 1) {
        return new Response("{}", { status: 503, headers: { "retry-after": "0" } });
      }
      throw new Error("connection reset");
    }) as unknown as typeof fetch;

    const resp = await proxyRequest(request(), "anthropic", {
      config: makeHandlerTestConfig(),
      auth: auth(),
      fetchImpl,
    });
    expect(resp.status).toBe(502);
    expect(await resp.text()).toContain("upstream_unreachable");
    expect(calls).toBe(2);
  });

  it("retries a highspeed-card request against the same upstream URL", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (url: unknown) => {
      urls.push(String(url));
      if (urls.length === 1) {
        return new Response("{}", { status: 503, headers: { "retry-after": "0" } });
      }
      return new Response(JSON.stringify(ANTHROPIC_OK), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const highspeed = {
      llmUrl: "https://hs.example/api/v1/highspeed/anthropic",
      isEligibleModel: () => true,
      onRequest: () => {},
      activeCardFor: () => ({
        cardId: "card-1234567890",
        taskId: "task-1",
        model: "glm-5.3",
        issuedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
      }),
      noteActivity: () => {},
      dropCard: () => {},
    } as unknown as HighspeedManager;

    const manager = new AuthManager();
    manager.setOAuthCredential({ apiKey: "key", secret: "secret", jwt: "jwt-token", provider: "zai" });

    const resp = await proxyRequest(request(), "anthropic", {
      config: makeHandlerTestConfig(),
      auth: manager,
      fetchImpl,
      highspeed,
    });
    expect(resp.status).toBe(200);
    expect(urls).toHaveLength(2);
    expect(urls[0]).toBe(urls[1]);
  });

  it("returns 504 when a retry never receives headers", async () => {
    let calls = 0;
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      calls += 1;
      if (calls === 1) {
        return new Response("{}", { status: 503, headers: { "retry-after": "0" } });
      }
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      });
    }) as unknown as typeof fetch;

    const resp = await proxyRequest(request(), "anthropic", {
      config: makeHandlerTestConfig({ headerTimeoutMs: 10 }),
      auth: auth(),
      fetchImpl,
    });
    expect(resp.status).toBe(504);
    expect(calls).toBe(2);
    expect(await resp.text()).toContain("upstream_timeout");
  });
});
