import { describe, expect, it } from "bun:test";
import {
  startUpstreamHeaderTimer,
  UpstreamTimeoutError,
  withStreamWatchdog,
} from "./stream-watchdog.js";

describe("withStreamWatchdog", () => {
  it("passes chunks through unchanged", async () => {
    const source = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode("a"));
        c.enqueue(new TextEncoder().encode("b"));
        c.close();
      },
    });
    const watched = withStreamWatchdog(source, { idleTimeoutMs: 50 });
    const text = await new Response(watched).text();
    expect(text).toBe("ab");
  });

  it("errors with UpstreamTimeoutError when no chunk arrives", async () => {
    const source = new ReadableStream<Uint8Array>({
      // Deliberately never produces a chunk.
      start() {},
    });
    const watched = withStreamWatchdog(source, { idleTimeoutMs: 20 });
    const reader = watched.getReader();
    await expect(reader.read()).rejects.toBeInstanceOf(UpstreamTimeoutError);
  });

  it("invokes onTimeout so the caller can abort the upstream request", async () => {
    let timedOut = false;
    const source = new ReadableStream<Uint8Array>({ start() {} });
    const watched = withStreamWatchdog(source, {
      idleTimeoutMs: 20,
      onTimeout: () => { timedOut = true; },
    });
    await expect(new Response(watched).text()).rejects.toBeInstanceOf(UpstreamTimeoutError);
    expect(timedOut).toBe(true);
  });

  it("returns the original stream when disabled", () => {
    const source = new ReadableStream<Uint8Array>({ start() {} });
    expect(withStreamWatchdog(source, { idleTimeoutMs: 0 })).toBe(source);
  });

  it("cancels the source when the wrapped stream is cancelled", async () => {
    let cancelled = false;
    const source = new ReadableStream<Uint8Array>({
      start() {},
      cancel() { cancelled = true; },
    });
    const watched = withStreamWatchdog(source, { idleTimeoutMs: 1000 });
    await watched.cancel("client gone");
    expect(cancelled).toBe(true);
  });
});

describe("startUpstreamHeaderTimer", () => {
  it("aborts with a headers-kind timeout", async () => {
    const controller = new AbortController();
    const clear = startUpstreamHeaderTimer(10, controller);
    await new Promise((resolve) => setTimeout(resolve, 30));
    clear();
    expect(controller.signal.aborted).toBe(true);
    expect(controller.signal.reason).toBeInstanceOf(UpstreamTimeoutError);
    expect((controller.signal.reason as UpstreamTimeoutError).kind).toBe("headers");
  });

  it("is a no-op when disabled or cleared early", async () => {
    const disabled = new AbortController();
    startUpstreamHeaderTimer(0, disabled)();
    const cleared = new AbortController();
    const clear = startUpstreamHeaderTimer(10, cleared);
    clear();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(disabled.signal.aborted).toBe(false);
    expect(cleared.signal.aborted).toBe(false);
  });
});
