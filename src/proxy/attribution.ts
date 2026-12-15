/**
 * Request-attribution helpers mirroring ZCode 4.2.0:
 * - `x-zcode-query-source` (default "main_turn" for forwarded main-loop turns)
 * - `x-zcode-session-features` (only passed through when an actual upstream
 *   ZCode agent supplies the header; ordinary dialogues do not send it)
 * - `x-zcode-anomaly-guard` (validated marker list)
 *
 * Official `sessionFeaturesHeaderValueOf` / `anomalyGuardHeaderValueOf`
 * validation lives in trace-headers.ts; this module only gathers inbound
 * attribution headers.
 */
import type { ZcodeSessionType } from "./trace-headers.js";

export interface UpstreamAttribution {
  querySource?: string;
  sessionFeatures?: string[];
  anomalyGuardMarkers?: string[];
  sessionType?: ZcodeSessionType;
}

const SESSION_TYPES = new Set<ZcodeSessionType>(["main", "subagent", "side_chat", "other"]);

/**
 * Extract inbound ZCode attribution headers. The session-features header is
 * NOT derived from request-body tool history: ordinary dialogues have no
 * session features and therefore omit `x-zcode-session-features`. Only a real
 * ZCode agent sending its own header gets it passed through (and re-validated
 * by buildZcodeTraceHeaders).
 */
export function resolveUpstreamAttribution(req: Request): UpstreamAttribution {
  const out: UpstreamAttribution = {};
  const rawSessionType = req.headers.get("x-zcode-session-type")?.trim();
  if (rawSessionType && SESSION_TYPES.has(rawSessionType as ZcodeSessionType)) {
    out.sessionType = rawSessionType as ZcodeSessionType;
  }
  // vSt: querySource?.trim() + regex gate; main-loop requests carry main_turn.
  const rawQuerySource = req.headers.get("x-zcode-query-source");
  if (rawQuerySource === null) out.querySource = "main_turn";
  else if (rawQuerySource.trim()) out.querySource = rawQuerySource.trim();

  const rawFeatures = req.headers.get("x-zcode-session-features");
  if (rawFeatures !== null) {
    out.sessionFeatures = rawFeatures.split(",").map((part) => part.trim()).filter(Boolean);
  }
  const rawAnomaly = req.headers.get("x-zcode-anomaly-guard");
  if (rawAnomaly !== null) {
    out.anomalyGuardMarkers = rawAnomaly.split(",").map((part) => part.trim()).filter(Boolean);
  }
  return out;
}
