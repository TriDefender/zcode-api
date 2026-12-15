export type ZcodeSessionType = "main" | "subagent" | "side_chat" | "other";

export interface ZcodeTraceContext {
  requestId?: string;
  traceId?: string;
  queryId?: string;
  sessionId?: string;
  /** Optional override; one of main/subagent/side_chat/other (2.x/4.x bundle enum). */
  sessionType?: string;
  /** Request metadata querySource; host main turn sets "main_turn". */
  querySource?: string;
  /** Session feature set (modelRequestSessionFeatures) — sorted/deduped/validated at emission. */
  sessionFeatures?: readonly string[];
  /** Anomaly guard markers (repetition_loop_resend / repeated_tool_result_reminder). */
  anomalyGuardMarkers?: readonly string[];
}

const QUERY_PREFIX = "query_";
export const SUBAGENT_PREFIX = "subagent_agent_";
const SESSION_PREFIXES = ["sess_", SUBAGENT_PREFIX];

// 4.2.0 bundle vSt constants (characters unchanged from 3.19.x except anomaly-guard).
const QUERY_SOURCE_RE = /^[A-Za-z0-9_.:-]{1,128}$/u;
const SESSION_FEATURE_RE = /^[a-z0-9_]{1,64}$/u;
const SESSION_FEATURES_MAX_LENGTH = 256;
const ANOMALY_GUARD_MARKERS = new Set(["repetition_loop_resend", "repeated_tool_result_reminder"]);
const SESSION_TYPES = new Set<ZcodeSessionType>(["main", "subagent", "side_chat", "other"]);

/**
 * Resolve the `x-zcode-session-type` attribution value, mirroring the ZCode
 * 4.2.0 bundle's `resolveModelRequestSessionType`/`isModelRequestSessionType`.
 * The proxy's equivalent signal is the client session id: ZCode-style
 * harnesses prefix subagent sessions with `subagent_agent_`. Every other
 * forwarded conversation turn is the moral equivalent of the main agent loop
 * ("main"); an explicit ctx.sessionType wins when provided and valid.
 */
function resolveSessionType(ctx: ZcodeTraceContext): string {
  const explicit = ctx.sessionType?.trim();
  if (explicit && SESSION_TYPES.has(explicit as ZcodeSessionType)) return explicit;
  if (ctx.sessionId?.startsWith(SUBAGENT_PREFIX) && ctx.sessionId.length > SUBAGENT_PREFIX.length) return "subagent";
  return "main";
}

/**
 * Official `sessionFeaturesHeaderValueOf` (vSt helper TOa): undefined/empty
 * array or any token outside /^[a-z0-9_]{1,64}$/ → undefined; otherwise
 * dedupe → sort → join(","), dropping the header when the joined length
 * exceeds 256.
 */
export function sessionFeaturesHeaderValueOf(features: readonly string[] | undefined): string | undefined {
  if (features === undefined || features.length === 0) return undefined;
  if (!features.every((f) => typeof f === "string" && SESSION_FEATURE_RE.test(f))) return undefined;
  const value = [...new Set(features)].sort().join(",");
  return value.length <= SESSION_FEATURES_MAX_LENGTH ? value : undefined;
}

/**
 * Official `anomalyGuardHeaderValueOf` (vSt helper IOa): undefined/empty or
 * any marker outside the two-element allowlist → undefined; otherwise
 * dedupe → sort → join(",").
 */
export function anomalyGuardHeaderValueOf(markers: readonly string[] | undefined): string | undefined {
  if (markers === undefined || markers.length === 0) return undefined;
  if (!markers.every((m) => typeof m === "string" && ANOMALY_GUARD_MARKERS.has(m))) return undefined;
  return [...new Set(markers)].sort().join(",");
}

/**
 * Mirrors ZCode 4.2.0's attribution header helper
 * (`createModelRequestAttributionHeaders`, bundle vSt). Emission order:
 *   x-request-id, x-zcode-session-type, x-zcode-trace-id, [x-query-id],
 *   [x-zcode-query-source], [x-zcode-session-features],
 *   [x-zcode-anomaly-guard], [x-session-id]
 * (`x-opencode-session` only applies to OpenCode base URLs, never ZCode).
 * The session-type header is unconditional (main/subagent/side_chat/other).
 */
export function buildZcodeTraceHeaders(ctx: ZcodeTraceContext = {}): Record<string, string> {
  const queryId = ctx.queryId ? stripHeaderInternalPrefixes(ctx.queryId, [QUERY_PREFIX]) : undefined;
  const sessionId = ctx.sessionId ? stripHeaderInternalPrefixes(ctx.sessionId, SESSION_PREFIXES) : undefined;
  const rawQuerySource = ctx.querySource?.trim();
  const querySource = rawQuerySource && QUERY_SOURCE_RE.test(rawQuerySource) ? rawQuerySource : undefined;
  const sessionFeatures = sessionFeaturesHeaderValueOf(ctx.sessionFeatures);
  const anomalyGuard = anomalyGuardHeaderValueOf(ctx.anomalyGuardMarkers);
  return {
    "x-request-id": ctx.requestId ?? crypto.randomUUID(),
    "x-zcode-session-type": resolveSessionType(ctx),
    "x-zcode-trace-id": ctx.traceId ?? crypto.randomUUID(),
    ...(queryId ? { "x-query-id": queryId } : {}),
    ...(querySource ? { "x-zcode-query-source": querySource } : {}),
    ...(sessionFeatures ? { "x-zcode-session-features": sessionFeatures } : {}),
    ...(anomalyGuard ? { "x-zcode-anomaly-guard": anomalyGuard } : {}),
    ...(sessionId ? { "x-session-id": sessionId } : {}),
  };
}

export function stripHeaderInternalPrefixes(value: string, prefixes: string[]): string {
  let out = value;
  for (const prefix of prefixes) {
    if (out.startsWith(prefix) && out.length > prefix.length) out = out.slice(prefix.length);
  }
  return out || value;
}

/**
 * The `metadata.user_id` value the real client attaches to EVERY
 * anthropic-kind model request — bundle `E2e` (resolveAnthropicRequestMetadataUserId,
 * provider-kind gated ONLY, never plan-gated; both dispatch loops call it) →
 * `UIo` (createAnthropicRequestMetadataUserId):
 *
 *   JSON.stringify({ device_id: deviceMid, account_uuid: "", session_id: bnt(sessionId) ?? "" })
 *
 * - `device_id` is the telemetry deviceMid (`~/.zcode/v2/telemetry-state.json`,
 *   same value as the X-Device-Mid control-plane header); when absent the key
 *   is omitted by JSON.stringify — mirroring `UIo`'s unconditional property.
 * - `account_uuid` is ALWAYS "" — real traffic NEVER carries the account uuid
 *   in this field (hardcoded empty in the bundle).
 * - `session_id` strips the `sess_`/`subagent_agent_` internal prefixes
 *   (`bnt`/`NIo`/`LIo` — the same prefix set as the trace headers), "" when no
 *   session is available.
 */
export function buildAnthropicMetadataUserId(deviceMid: string | undefined, sessionId: string | undefined): string {
  return JSON.stringify({
    device_id: deviceMid,
    account_uuid: "",
    session_id: sessionId ? stripHeaderInternalPrefixes(sessionId, SESSION_PREFIXES) : "",
  });
}
