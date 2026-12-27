/**
 * Seed-Audio-compatible speech synthesis face (`POST /api/v3/tts/create`) →
 * ZCode ToolHub `stepfun_tts/invoke` (VideoAgentKit 0.5.1 `ve_tools/tts.py`).
 *
 * 4.2.1 migration (was: video_edit MCP `speech_synthesize`):
 *   POST {origin}/api/v1/toolhub/tool/stepfun_tts/invoke
 *        body {text, voice}  (Idempotency-Key per chunk, X-Usage-Scenario video-kit)
 *        → data.{state:"SUCCEEDED", output:{audio_base64}}  (WAV pcm_s16le 24 kHz mono)
 *
 * Contract notes (all mirror the 0.5.1 kit):
 *   - Voice: StepFun 12-preset enum (`PRESET_VOICES`), default `zixinnansheng`
 *     (empty/absent references[0].speaker). Legacy Seed bigtts ids
 *     (zh_male_liufei_* etc.) are NOT valid on this service → 400
 *     `voice_not_available` with the preset list.
 *   - Text: ≤1000 chars; chunked into ≤120-char whole-sentence chunks and the
 *     returned WAVs are joined (`_chunks` / `_join_wavs`).
 *   - Output is always WAV 24 kHz (service fixed model/format/sample rate):
 *     inbound Volcano `audio_config` fields (format/sample_rate/speech_rate/
 *     pitch_rate/loudness_rate), `watermark`, `model` are accepted and IGNORED
 *     — response `{code:0, data:<WAV base64>, duration:<seconds>}`.
 *   - Transient ToolHub failures retry with the SAME Idempotency-Key
 *     (`invoke_with_retries`: 3 attempts); a non-SUCCEEDED/missing-audio reply
 *     is `completion_unknown` (502, retry hint).
 *
 * @see _reverse/plugins-1125/video-agent-kit/video-agent-kit/mcp/ve_tools/tts.py
 */
import { MediaUpstreamError } from "./shared.js";
import { invokeToolSync, type ToolHubDeps } from "./toolhub.js";
import { joinWavBuffers, wavDurationSeconds } from "./wav.js";

export const SEED_TTS_DEFAULT_VOICE = "zixinnansheng";
/** `tts.py PRESET_VOICES` (12 StepFun voices, order preserved). */
export const SEED_TTS_VOICES: readonly string[] = [
  "zixinnansheng",
  "elegantgentle-female",
  "livelybreezy-female",
  "qingshunvsheng",
  "tianrunnvsheng",
  "vibrant-youth",
  "lively-girl",
  "magnetic-voiced-male",
  "soft-spoken-gentleman",
  "Alfie",
  "Ethan",
  "Matthew",
];
export const SEED_TTS_CHUNK_CHARS = 120;
export const SEED_TTS_MAX_TEXT_CHARS = 1000;
const SEED_TTS_TIMEOUT_MS = 60_000;
const SEED_TTS_MAX_AUDIO_BYTES = 64 * 1024 * 1024;

export interface SeedTtsRequest {
  /** Inbound Volcano model field — accepted and ignored (service fixes `zcode-tts`). */
  model: string;
  text: string;
  /** Inbound audio_config fields — validated for shape compatibility, ignored upstream (WAV fixed). */
  outputFormat: string;
  sampleRate: number;
  speechRate: number;
  pitchRate: number;
  loudnessRate: number;
  voice?: string;
}

const OUTPUT_FORMATS = new Set(["wav", "mp3", "ogg_opus"]);
const SAMPLE_RATES = new Set([8000, 16000, 24000, 32000, 44100, 48000]);

function intInRange(raw: unknown, min: number, max: number, name: string): { ok: true; value?: number } | { ok: false; message: string } {
  if (raw === undefined || raw === null) return { ok: true };
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < min || raw > max) {
    return { ok: false, message: `${name} must be an integer in [${min}, ${max}]` };
  }
  return { ok: true, value: raw };
}

/** Parse + validate the inbound Volcano-shaped create body. Pure — direct-tested. */
export function parseTtsCreateRequest(body: unknown): { ok: true; req: SeedTtsRequest } | { ok: false; message: string } {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { ok: false, message: "request body must be a JSON object" };
  }
  const raw = body as Record<string, unknown>;
  const text = typeof raw.text_prompt === "string" ? raw.text_prompt.trim() : "";
  if (!text) {
    return { ok: false, message: "text_prompt is required and must be a non-empty string" };
  }
  if (Array.from(text).length > SEED_TTS_MAX_TEXT_CHARS) {
    return { ok: false, message: `text_prompt exceeds ${SEED_TTS_MAX_TEXT_CHARS} characters; split it into several calls` };
  }

  const references = Array.isArray(raw.references) ? raw.references : [];
  if (references.length > 1) {
    return { ok: false, message: "at most one voice reference is supported (references[0].speaker)" };
  }
  const firstReference = references.find((r): r is Record<string, unknown> => typeof r === "object" && r !== null);
  const voice = typeof firstReference?.speaker === "string" && firstReference.speaker.trim() ? firstReference.speaker.trim() : undefined;

  const config = raw.audio_config && typeof raw.audio_config === "object" && !Array.isArray(raw.audio_config)
    ? (raw.audio_config as Record<string, unknown>)
    : {};

  const format = typeof config.format === "string" && config.format.trim() ? config.format.trim() : "mp3";
  if (!OUTPUT_FORMATS.has(format)) {
    return { ok: false, message: `audio_config.format must be one of ${[...OUTPUT_FORMATS].join(" / ")}` };
  }

  let sampleRate = 48000;
  if (config.sample_rate !== undefined && config.sample_rate !== null) {
    if (typeof config.sample_rate !== "number" || !Number.isInteger(config.sample_rate) || !SAMPLE_RATES.has(config.sample_rate)) {
      return { ok: false, message: `audio_config.sample_rate must be one of ${[...SAMPLE_RATES].sort((a, b) => a - b).join(" / ")}` };
    }
    sampleRate = config.sample_rate;
  }

  const pitch = intInRange(config.pitch_rate, -12, 12, "audio_config.pitch_rate");
  if (!pitch.ok) return { ok: false, message: pitch.message };
  const speech = intInRange(config.speech_rate, -50, 100, "audio_config.speech_rate");
  if (!speech.ok) return { ok: false, message: speech.message };
  const loudness = intInRange(config.loudness_rate, -50, 100, "audio_config.loudness_rate");
  if (!loudness.ok) return { ok: false, message: loudness.message };

  return {
    ok: true,
    req: {
      model: "",
      text,
      outputFormat: format,
      sampleRate,
      speechRate: speech.value ?? 0,
      pitchRate: pitch.value ?? 0,
      loudnessRate: loudness.value ?? 0,
      ...(voice ? { voice } : {}),
    },
  };
}

/** Resolve + validate the ToolHub StepFun voice (empty → default preset). */
export function resolveSeedTtsVoice(voice: string | undefined): string {
  const trimmed = voice?.trim();
  if (!trimmed) return SEED_TTS_DEFAULT_VOICE;
  if (SEED_TTS_VOICES.includes(trimmed)) return trimmed;
  throw new MediaUpstreamError(
    `voice_not_available: "${trimmed}" is not a StepFun TTS preset voice ` +
    `(valid: ${SEED_TTS_VOICES.join(", ")}; legacy Seed bigtts voice ids such as zh_male_*_bigtts are no longer supported)`,
    "param",
  );
}

/**
 * Mirror of `tts.py::_chunks`: split at sentence ends, split long sentences
 * at commas/spaces, then greedily group pieces up to `limit` chars.
 */
export function chunkTtsText(text: string, limit: number = SEED_TTS_CHUNK_CHARS): string[] {
  const pieces: string[] = [];
  const sentences = text.split(/(?<=[。！？!?；;…])|(?<=\.)(?=\s)/);
  for (const rawSentence of sentences) {
    if (!rawSentence.trim()) continue;
    let sentence = rawSentence;
    while (Array.from(sentence).length > limit) {
      // Work in code units for slicing; limit is generous (120) and CJK is BMP.
      let cut = -1;
      for (const mark of ["，", ",", "、", " "]) {
        const idx = sentence.lastIndexOf(mark, limit - 1);
        if (idx > cut) cut = idx;
      }
      cut = cut > 0 ? cut + 1 : limit;
      pieces.push(sentence.slice(0, cut));
      sentence = sentence.slice(cut);
    }
    if (sentence.trim()) pieces.push(sentence);
  }
  const chunks: string[] = [];
  for (const piece of pieces) {
    if (chunks.length > 0 && chunks[chunks.length - 1]!.length + piece.length <= limit) {
      chunks[chunks.length - 1] += piece;
    } else {
      chunks.push(piece);
    }
  }
  return chunks.map((c) => c.trim()).filter(Boolean);
}

export interface SeedTtsResponse {
  code: number;
  message?: string;
  data: string;
  duration?: number;
  original_duration?: number;
  subtitle?: Record<string, unknown>;
  usage?: Record<string, unknown>;
}

function decodeStrictBase64(encoded: string): Uint8Array | null {
  const clean = encoded.replace(/[ \t\r\n\f]+/g, "");
  let end = clean.length;
  while (end > 0 && clean.charCodeAt(end - 1) === 61 /* = */) end--;
  const base = clean.slice(0, end);
  const padding = clean.length - end;
  if (!base.length || !/^[A-Za-z0-9+/]*$/.test(base) || base.length % 4 === 1) return null;
  if (padding > 0 && (padding > 2 || clean.length % 4 !== 0)) return null;
  return new Uint8Array(Buffer.from(clean, "base64"));
}

async function synthesizeChunk(deps: ToolHubDeps, text: string, voice: string): Promise<Uint8Array> {
  const data = await invokeToolSync(deps, "stepfun_tts", { text, voice }, {
    timeoutMs: SEED_TTS_TIMEOUT_MS,
    attempts: 3,
  });
  const output = data.output && typeof data.output === "object" && !Array.isArray(data.output)
    ? (data.output as Record<string, unknown>)
    : {};
  if (data.state !== "SUCCEEDED" || typeof output.audio_base64 !== "string" || !output.audio_base64.trim()) {
    const state = typeof data.state === "string" ? data.state : "unknown";
    throw new MediaUpstreamError(
      `stepfun_tts did not return audio (state=${state}) — completion unconfirmed; retry after a pause (a new request may bill again)`,
      "upstream",
    );
  }
  const bytes = decodeStrictBase64(output.audio_base64);
  if (!bytes || bytes.length === 0) {
    throw new MediaUpstreamError("stepfun_tts returned invalid base64 audio", "upstream");
  }
  return bytes;
}

/**
 * Synthesize via ToolHub `stepfun_tts`: chunk → invoke per chunk → decode WAV
 * → join → validate duration. Returns the Volcano-shaped `{code:0,data,duration}`.
 */
export async function synthesizeSpeechViaToolhub(deps: ToolHubDeps, req: SeedTtsRequest): Promise<SeedTtsResponse> {
  const voice = resolveSeedTtsVoice(req.voice);
  const speechDeps: ToolHubDeps = { ...deps, usageScenario: "video-kit" };
  const chunks = chunkTtsText(req.text);
  const parts: Uint8Array[] = [];
  for (const chunk of chunks) {
    parts.push(await synthesizeChunk(speechDeps, chunk, voice));
  }
  if (parts.length === 0) throw new MediaUpstreamError("text_prompt produced no TTS chunks", "param");
  let content: Uint8Array;
  try {
    content = joinWavBuffers(parts);
  } catch (err) {
    throw new MediaUpstreamError(`stepfun_tts returned incompatible WAV chunks: ${(err as Error).message}`, "upstream");
  }
  if (content.length > SEED_TTS_MAX_AUDIO_BYTES) {
    throw new MediaUpstreamError("stepfun_tts audio response exceeds the 64 MiB limit", "upstream");
  }
  const duration = wavDurationSeconds(content);
  if (duration === undefined) {
    throw new MediaUpstreamError("stepfun_tts returned invalid or truncated WAV audio", "upstream");
  }
  if (duration < 0.05) {
    throw new MediaUpstreamError("stepfun_tts returned empty audio (<0.05s)", "upstream");
  }
  return {
    code: 0,
    data: Buffer.from(content).toString("base64"),
    duration: Number(duration.toFixed(3)),
  };
}
