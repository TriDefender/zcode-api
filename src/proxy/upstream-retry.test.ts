import { describe, expect, it } from "bun:test";
import {
  isRetryableResponse,
  resolveRetryPolicy,
  retryDelayMs,
  retryUpstreamResponse,
  sleepAbortable,
} from "./upstream-retry.js";

const POLICY = resolveRetryPolicy({ enabled: true, maxAttempts: 2, baseDelayMs: 1000, maxDelayMs: 5000 });

describe("resolveRetryPolicy", () => {
  it("caps attempts and rejects unusable values", () => {
    expect(resolveRetryPolicy({ maxAttempts: 100 }).maxAttempts).toBe(10);
    expect(resolveRetryPolicy({ maxAttempts: 0 }).maxAttempts).toBe(2);
  });
});

function resp(status: number, headers: Record<string, string> = {}): Response {
  return new Response(null, { status, headers });
}

describe("isRetryableResponse", () => {
  it("retries transient statuses only", () => {
    for (const status of [408, 409, 429, 500, 502, 503, 504]) {
      expect(isRetryableResponse(resp(status), 1, POLICY)).toBe(true);
    }
    for (const status of [400, 401, 403, 404, 422]) {
      expect(isRetryableResponse(resp(status), 1, POLICY)).toBe(false);
    }
  });

  it("honours x-should-retry overrides", () => {
    expect(isRetryableResponse(resp(503, { "x-should-retry": "false" }), 1, POLICY)).toBe(false);
    expect(isRetryableResponse(resp(503, { "x-should-retry": "0" }), 1, POLICY)).toBe(false);
    expect(isRetryableResponse(resp(400, { "x-should-retry": "true" }), 1, POLICY)).toBe(true);
  });

  it("stops at maxAttempts", () => {
    expect(isRetryableResponse(resp(503), 2, POLICY)).toBe(false);
    expect(isRetryableResponse(resp(503), 1, { ...POLICY, enabled: false })).toBe(false);
  });
});

describe("retryDelayMs", () => {
  it("prefers retry-after-ms and retry-after seconds", () => {
    expect(retryDelayMs(resp(429, { "retry-after-ms": "250" }), 1, POLICY)).toBe(250);
    expect(retryDelayMs(resp(429, { "retry-after": "2" }), 1, POLICY)).toBe(2000);
    expect(retryDelayMs(resp(429, { "retry-after": "0.5" }), 1, POLICY)).toBe(500);
  });

  it("ignores an oversized Retry-After in favour of the backoff", () => {
    // 120s > 60s and > backoff → the client falls back to the computed delay.
    expect(retryDelayMs(resp(429, { "retry-after": "120" }), 1, POLICY, () => 0.5)).toBe(1000);
  });

  it("ignores an unparseable or negative retry-after-ms", () => {
    expect(retryDelayMs(resp(429, { "retry-after-ms": "abc" }), 1, POLICY, () => 0.5)).toBe(1000);
    expect(retryDelayMs(resp(429, { "retry-after-ms": "-5" }), 1, POLICY, () => 0.5)).toBe(1000);
  });

  it("treats scientific notation as a non-numeric hint", () => {
    expect(retryDelayMs(resp(429, { "retry-after": "1e3" }), 1, POLICY, () => 0.5)).toBe(1000);
  });

  it("falls back to jittered exponential backoff", () => {
    // random() = 0.5 → factor 1.0 (0.8 + 0.5*0.4)
    expect(retryDelayMs(resp(503), 1, POLICY, () => 0.5)).toBe(1000);
    expect(retryDelayMs(resp(503), 2, POLICY, () => 0.5)).toBe(2000);
    expect(retryDelayMs(resp(503), 5, POLICY, () => 0.5)).toBe(5000);
  });
});

describe("sleepAbortable", () => {
  it("resolves after the delay and for non-positive delays", async () => {
    await sleepAbortable(0);
    await sleepAbortable(5);
  });

  it("rejects when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(sleepAbortable(1000, controller.signal)).rejects.toThrow("Aborted");
  });

  it("rejects promptly when aborted mid-sleep", async () => {
    const controller = new AbortController();
    const pending = sleepAbortable(1000, controller.signal);
    controller.abort();
    await expect(pending).rejects.toThrow("Aborted");
  });
});

describe("retryUpstreamResponse", () => {
  it("resends once after a retryable response and returns the success", async () => {
    const sleeps: number[] = [];
    let calls = 0;
    const final = await retryUpstreamResponse(
      resp(429, { "retry-after": "1" }),
      async () => {
        calls += 1;
        return resp(200);
      },
      { policy: POLICY, sleep: async (ms) => { sleeps.push(ms); } },
    );
    expect(calls).toBe(1);
    expect(sleeps).toEqual([1000]);
    expect(final.status).toBe(200);
  });

  it("does not resend on a non-retryable response", async () => {
    let calls = 0;
    const out = await retryUpstreamResponse(resp(400), async () => {
      calls += 1;
      return resp(200);
    }, { policy: POLICY, sleep: async () => {} });
    expect(calls).toBe(0);
    expect(out.status).toBe(400);
  });

  it("stops without resending when the client aborted", async () => {
    let calls = 0;
    const out = await retryUpstreamResponse(resp(503), async () => {
      calls += 1;
      return resp(200);
    }, { policy: POLICY, isAborted: () => true, sleep: async () => {} });
    expect(calls).toBe(0);
    expect(out.status).toBe(503);
  });

  it("never retries past maxAttempts", async () => {
    let calls = 0;
    const out = await retryUpstreamResponse(resp(503), async () => {
      calls += 1;
      return resp(503);
    }, { policy: POLICY, sleep: async () => {} });
    expect(calls).toBe(1); // initial + one retry
    expect(out.status).toBe(503);
  });

  it("stops without resending when the request aborts during backoff", async () => {
    const controller = new AbortController();
    let calls = 0;
    const out = await retryUpstreamResponse(resp(503), async () => {
      calls += 1;
      return resp(200);
    }, {
      policy: POLICY,
      signal: controller.signal,
      isAborted: () => controller.signal.aborted,
      sleep: async () => { controller.abort(); },
    });
    expect(calls).toBe(0);
    expect(out.status).toBe(503);
  });

  it("returns the response when the sleep rejects because the request aborted", async () => {
    const controller = new AbortController();
    const out = await retryUpstreamResponse(resp(503), async () => resp(200), {
      policy: POLICY,
      signal: controller.signal,
      sleep: async () => {
        controller.abort();
        throw new DOMException("Aborted", "AbortError");
      },
    });
    expect(out.status).toBe(503);
  });

  it("propagates a non-abort sleep failure", async () => {
    await expect(retryUpstreamResponse(resp(503), async () => resp(200), {
      policy: POLICY,
      sleep: async () => { throw new Error("sleep failed"); },
    })).rejects.toThrow("sleep failed");
  });
});
