import { describe, expect, it } from "bun:test";
import { upstreamErrorPassthrough } from "./handler.js";

describe("upstreamErrorPassthrough headers", () => {
  it("forwards retry-after, rate-limit and request-id headers", async () => {
    const upstream = new Response(JSON.stringify({ error: { type: "rate_limit" } }), {
      status: 429,
      headers: {
        "content-type": "application/json",
        "retry-after": "7",
        "x-should-retry": "true",
        "anthropic-ratelimit-requests-remaining": "0",
        "x-request-id": "req_123",
        "x-internal-token": "must-not-leak",
      },
    });
    const out = await upstreamErrorPassthrough(
      "#1",
      "anthropic",
      { model: "glm-5.3", stream: false },
      upstream,
      0,
      1,
    );
    expect(out.status).toBe(429);
    expect(out.headers.get("retry-after")).toBe("7");
    expect(out.headers.get("x-should-retry")).toBe("true");
    expect(out.headers.get("anthropic-ratelimit-requests-remaining")).toBe("0");
    expect(out.headers.get("x-request-id")).toBe("req_123");
    expect(out.headers.get("x-internal-token")).toBeNull();
  });
});
