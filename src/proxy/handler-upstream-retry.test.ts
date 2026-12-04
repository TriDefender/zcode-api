import { describe, expect, it } from "bun:test";
import { proxyRequest } from "./handler.js";
import { AuthManager } from "../auth/manager.js";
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
});
