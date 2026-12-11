import { describe, expect, it } from "bun:test";
import { proxyRequest } from "./handler.js";
import { AuthManager } from "../auth/manager.js";
import { makeHandlerTestConfig } from "./handler-test-config.js";

function request(): Request {
  return new Request("http://localhost/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "glm-5.3", max_tokens: 16, stream: true, messages: [{ role: "user", content: "hi" }] }),
  });
}

function auth(): AuthManager {
  const manager = new AuthManager();
  manager.setOAuthCredential({ apiKey: "key", secret: "secret", provider: "zai" });
  return manager;
}

describe("handler stream watchdogs", () => {
  it("returns 504 when upstream headers never arrive", async () => {
    const fetchImpl = ((_url: unknown, init?: RequestInit) => {
      if (init?.signal?.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      });
    }) as unknown as typeof fetch;

    const resp = await proxyRequest(request(), "anthropic", {
      config: makeHandlerTestConfig({ retryEnabled: false, headerTimeoutMs: 10 }),
      auth: auth(),
      fetchImpl,
    });
    expect(resp.status).toBe(504);
    expect(await resp.text()).toContain("upstream_timeout");
  });

  it("errors the body when an upstream stream stalls after its first chunk", async () => {
    const encoder = new TextEncoder();
    const fetchImpl = (async () => new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(encoder.encode("event: message_start\ndata: {}\n\n"));
          // Deliberately never closes or sends another chunk.
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    )) as unknown as typeof fetch;

    const resp = await proxyRequest(request(), "anthropic", {
      config: makeHandlerTestConfig({ retryEnabled: false, idleTimeoutMs: 20 }),
      auth: auth(),
      fetchImpl,
    });
    expect(resp.status).toBe(200);
    await expect(resp.text()).rejects.toThrow(/stalled|UpstreamTimeoutError/);
  });
});
