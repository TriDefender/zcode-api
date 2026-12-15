import { describe, it, expect } from "bun:test";
import { resolveUpstreamAttribution } from "./attribution.js";
import { anomalyGuardHeaderValueOf, buildZcodeTraceHeaders, sessionFeaturesHeaderValueOf } from "./trace-headers.js";

function req(headers: Record<string, string> = {}): Request {
  return new Request("http://localhost:8080/v1/messages", { method: "POST", headers });
}

describe("4.2.0 session-features / anomaly-guard header value assembly", () => {
  it("sessionFeaturesHeaderValueOf: dedupe → sort → comma join, regex + 256 cap (bundle TOa)", () => {
    expect(sessionFeaturesHeaderValueOf(undefined)).toBeUndefined();
    expect(sessionFeaturesHeaderValueOf([])).toBeUndefined();
    expect(sessionFeaturesHeaderValueOf(["tool_search_called", "browser_use", "tool_search_called"])).toBe("browser_use,tool_search_called");
    // Any invalid token suppresses the whole header (every() gate).
    expect(sessionFeaturesHeaderValueOf(["tool_search_called", "Bad-Token"])).toBeUndefined();
    expect(sessionFeaturesHeaderValueOf(["a_b", "x".repeat(65)])).toBeUndefined();
    // Joined length > 256 suppresses the header.
    expect(sessionFeaturesHeaderValueOf(Array.from({ length: 5 }, (_, i) => `${String.fromCharCode(97 + i)}`.repeat(64)))).toBeUndefined();
  });

  it("anomalyGuardHeaderValueOf: all markers must be in the two-value allowlist (bundle IOa)", () => {
    expect(anomalyGuardHeaderValueOf(undefined)).toBeUndefined();
    expect(anomalyGuardHeaderValueOf([])).toBeUndefined();
    expect(anomalyGuardHeaderValueOf(["repeated_tool_result_reminder", "repetition_loop_resend", "repeated_tool_result_reminder"]))
      .toBe("repeated_tool_result_reminder,repetition_loop_resend");
    expect(anomalyGuardHeaderValueOf(["repetition_loop_resend", "unknown"])).toBeUndefined();
  });

  it("buildZcodeTraceHeaders emits 4.2.0 vSt order: query-id → query-source → session-features → anomaly-guard → session-id", () => {
    const h = buildZcodeTraceHeaders({
      requestId: "req",
      traceId: "tr",
      sessionId: "sess_x",
      queryId: "query_turn",
      querySource: "main_turn",
      sessionFeatures: ["tool_search_called", "browser_use"],
      anomalyGuardMarkers: ["repetition_loop_resend"],
    });
    expect(Object.keys(h)).toEqual([
      "x-request-id",
      "x-zcode-session-type",
      "x-zcode-trace-id",
      "x-query-id",
      "x-zcode-query-source",
      "x-zcode-session-features",
      "x-zcode-anomaly-guard",
      "x-session-id",
    ]);
    expect(h["x-query-id"]).toBe("turn");
    expect(h["x-zcode-query-source"]).toBe("main_turn");
    expect(h["x-zcode-session-features"]).toBe("browser_use,tool_search_called");
    expect(h["x-zcode-anomaly-guard"]).toBe("repetition_loop_resend");
    expect(h["x-session-id"]).toBe("x");
  });

  it("buildZcodeTraceHeaders omits invalid query-source/session-features/anomaly-guard", () => {
    const h = buildZcodeTraceHeaders({
      querySource: "bad source",
      sessionFeatures: ["bad-token"],
      anomalyGuardMarkers: ["bad"],
    });
    expect(h["x-zcode-query-source"]).toBeUndefined();
    expect(h["x-zcode-session-features"]).toBeUndefined();
    expect(h["x-zcode-anomaly-guard"]).toBeUndefined();
  });

  it("accepts side_chat as a valid explicit session type (4.2.0 enum)", () => {
    expect(buildZcodeTraceHeaders({ sessionType: "side_chat" })["x-zcode-session-type"]).toBe("side_chat");
    expect(buildZcodeTraceHeaders({ sessionType: "bogus" })["x-zcode-session-type"]).toBe("main");
  });
});

describe("resolveUpstreamAttribution", () => {
  it("ordinary dialogues omit session-features and default querySource to main_turn", () => {
    const attr = resolveUpstreamAttribution(req());
    expect(attr.querySource).toBe("main_turn");
    expect(attr.sessionFeatures).toBeUndefined();
    expect(attr.anomalyGuardMarkers).toBeUndefined();
  });

  it("passes through inbound ZCode attribution headers (validated later by trace builder)", () => {
    const attr = resolveUpstreamAttribution(req({
      "x-query-source": "ignored",
      "x-zcode-query-source": "compact",
      "x-zcode-session-features": "tool_search_called, browser_use",
      "x-zcode-anomaly-guard": "repetition_loop_resend",
      "x-zcode-session-type": "side_chat",
    }));
    expect(attr.querySource).toBe("compact");
    expect(attr.sessionFeatures).toEqual(["tool_search_called", "browser_use"]);
    expect(attr.anomalyGuardMarkers).toEqual(["repetition_loop_resend"]);
    expect(attr.sessionType).toBe("side_chat");
  });

  it("empty inbound feature header stays absent after buildZcodeTraceHeaders", () => {
    const attr = resolveUpstreamAttribution(req({ "x-zcode-session-features": "" }));
    expect(attr.sessionFeatures).toEqual([]);
    expect(buildZcodeTraceHeaders({ sessionFeatures: attr.sessionFeatures })["x-zcode-session-features"]).toBeUndefined();
  });
});
