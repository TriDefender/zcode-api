/**
 * Seed-ASR-compatible speech transcription face — flash sync only
 * (`POST /api/v3/auc/bigmodel/recognize/flash`) → ZCode ToolHub
 * `seed_asr/{invoke,tasks/query}` (VideoAgentKit 0.5.1 `ve_tools/asr.py`).
 *
 * 4.2.1 migration (was: video_edit MCP `speech_transcribe`): the official kit
 * dropped the old speech MCP route and now uploads the audio
 * (`POST /api/v1/toolhub/files`, mp3/wav ≤ 10 MiB), submits
 * `POST /api/v1/toolhub/tool/seed_asr/invoke {audio:<url>, format}` with an
 * Idempotency-Key, then polls `.../seed_asr/tasks/query {task_id}` (≥3 s) until
 * `status:"succeeded"` → `output.{text,utterances}` (millisecond timestamps +
 * `additions.speaker`).
 *
 * Inbound/outbound Volcano face stays sync: request `user`/`request` ignored;
 * audio.data base64 is decoded and uploaded (only `mp3`/`wav` accepted — the
 * new service's formats; >10 MiB decoded audio is rejected with a chunking
 * hint); response is `{result:{text,utterances}, audio_info?}` with
 * `X-Api-Status-Code` 20000000 / 20000003 (silent). All ToolHub calls carry
 * `X-Usage-Scenario: video-kit`.
 *
 * @see _reverse/plugins-1125/video-agent-kit/video-agent-kit/mcp/ve_tools/{toolhub,asr}.py
 */
import { MediaUpstreamError } from "./shared.js";
import {
  queryToolhubTask,
  submitToolhubTask,
  uploadFile,
  type ToolHubDeps,
} from "./toolhub.js";
import { wavDurationSeconds } from "./wav.js";

export interface SeedAsrFlashRequest {
  audioBase64: string;
  audioFormat: string;
  language?: string;
}

/** ToolHub file upload cap (`toolhub.py MAX_UPLOAD_BYTES`). */
export const SEED_ASR_UPLOAD_LIMIT_BYTES = 10 * 1024 * 1024;
const SEED_ASR_FORMATS: Record<string, { mime: string; ext: string }> = {
  wav: { mime: "audio/wav", ext: "wav" },
  mp3: { mime: "audio/mpeg", ext: "mp3" },
};
/** Plugin poll cadence floor (`MIN_POLL_INTERVAL_SECONDS`). */
export const SEED_ASR_MIN_POLL_INTERVAL_MS = 3_000;
/** Plugin wait bound: WAIT_BASE_SECONDS + WAIT_PER_AUDIO_SECOND * duration. */
export const SEED_ASR_WAIT_BASE_MS = 180_000;
const SEED_ASR_WAIT_PER_AUDIO_MS = 1_000;
const SEED_ASR_WAIT_CAP_MS = 600_000; // node server requestTimeout cap

/** Parse + validate the official-shaped flash body. Pure — direct-tested. */
export function parseAsrFlashRequest(body: unknown): { ok: true; req: SeedAsrFlashRequest } | { ok: false; message: string } {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { ok: false, message: "request body must be a JSON object" };
  }
  const raw = body as Record<string, unknown>;
  const audio = raw.audio && typeof raw.audio === "object" && !Array.isArray(raw.audio) ? (raw.audio as Record<string, unknown>) : undefined;
  const data = typeof audio?.data === "string" ? audio.data.trim() : "";
  if (!data) {
    return { ok: false, message: "audio.data (base64) is required" };
  }
  const format = typeof audio?.format === "string" && audio.format.trim() ? audio.format.trim() : "";
  if (!format) {
    return { ok: false, message: "audio.format is required (mp3 | wav)" };
  }
  const language = typeof audio?.language === "string" && audio.language.trim() ? audio.language.trim() : undefined;
  return {
    ok: true,
    req: { audioBase64: data, audioFormat: format, ...(language ? { language } : {}) },
  };
}

/** Strict standard-base64 decode (charset + canonical padding), or null. */
function decodeStrictBase64(encoded: string): Uint8Array | null {
  const clean = encoded.replace(/[ \t\r\n\f]+/g, "");
  let end = clean.length;
  while (end > 0 && clean.charCodeAt(end - 1) === 61 /* = */) end--;
  const base = clean.slice(0, end);
  const padding = clean.length - end;
  if (!base.length) return new Uint8Array(0);
  if (!/^[A-Za-z0-9+/]*$/.test(base) || base.length % 4 === 1) return null;
  if (padding > 0 && (padding > 2 || clean.length % 4 !== 0)) return null;
  return new Uint8Array(Buffer.from(clean, "base64"));
}

export interface DecodedSeedAsrAudio {
  bytes: Uint8Array;
  format: "mp3" | "wav";
  mime: string;
  ext: string;
}

/** Validate/decode the inbound audio for ToolHub upload (mp3/wav, ≤10 MiB). */
export function decodeSeedAsrAudio(req: Pick<SeedAsrFlashRequest, "audioBase64" | "audioFormat">): DecodedSeedAsrAudio {
  const format = req.audioFormat.trim().toLowerCase();
  const spec = SEED_ASR_FORMATS[format];
  if (!spec) {
    throw new MediaUpstreamError(
      `audio.format "${req.audioFormat}" is not supported by the ToolHub seed_asr service (only mp3 / wav)`,
      "param",
    );
  }
  const bytes = decodeStrictBase64(req.audioBase64);
  if (!bytes) throw new MediaUpstreamError("audio.data is not valid standard base64", "param");
  if (bytes.length === 0) throw new MediaUpstreamError("audio.data is empty", "param");
  if (bytes.length > SEED_ASR_UPLOAD_LIMIT_BYTES) {
    throw new MediaUpstreamError(
      `audio is ${(bytes.length / 2 ** 20).toFixed(1)} MiB, over the 10 MiB ToolHub upload limit — split the audio client-side and send one flash request per chunk`,
      "too_large",
    );
  }
  return { bytes, format: format as "mp3" | "wav", mime: spec.mime, ext: spec.ext };
}

/** Official flash result body: `{result:{text, utterances}, audio_info?}` (ms timestamps). */
export interface SeedAsrFlashResponse {
  result: {
    text: string;
    utterances: Array<{
      text: string;
      start_time: number;
      end_time: number;
      words?: Array<{ text: string; start_time: number; end_time: number }>;
      additions?: { speaker: string };
    }>;
  };
  audio_info?: { duration: number };
}

const finiteNonNeg = (value: unknown): number => {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : 0;
};

/**
 * Map the ToolHub seed_asr succeeded `output` (`{text, utterances}` with
 * millisecond start_time/end_time + additions.speaker) onto the Volcano flash
 * shape. Pure — direct-tested. `silent` when no text and no usable utterances
 * (plugin marks silent_audio the same way).
 */
export function mapToolhubAsrOutput(output: Record<string, unknown>): { response?: SeedAsrFlashResponse; silent?: boolean } {
  const rawUtterances = Array.isArray(output.utterances) ? output.utterances : [];
  const utterances: SeedAsrFlashResponse["result"]["utterances"] = [];
  for (const seg of rawUtterances) {
    if (typeof seg !== "object" || seg === null) continue;
    const s = seg as Record<string, unknown>;
    const additions = typeof s.additions === "object" && s.additions !== null && !Array.isArray(s.additions)
      ? (s.additions as Record<string, unknown>)
      : {};
    const speakerCandidate = s.speaker ?? additions.speaker ?? additions.speaker_id ?? additions.channel_id ?? s.channel_id;
    const speaker = typeof speakerCandidate === "string" && speakerCandidate.trim() ? speakerCandidate.trim() : undefined;
    const rawWords = Array.isArray(s.words) ? s.words : [];
    const words = rawWords
      .filter((w): w is Record<string, unknown> => typeof w === "object" && w !== null)
      .map((w) => ({
        text: typeof w.text === "string" ? w.text : "",
        start_time: finiteNonNeg(w.start_time),
        end_time: finiteNonNeg(w.end_time),
      }))
      .filter((w) => w.text);
    const text = typeof s.text === "string" ? s.text : "";
    if (!text && words.length === 0) continue;
    utterances.push({
      text,
      start_time: finiteNonNeg(s.start_time),
      end_time: finiteNonNeg(s.end_time),
      ...(words.length ? { words } : {}),
      ...(speaker ? { additions: { speaker } } : {}),
    });
  }
  let text = typeof output.text === "string" ? output.text.trim() : "";
  if (!text) text = utterances.map((u) => u.text).filter(Boolean).join("\n").trim();
  if (!text && utterances.length === 0) return { silent: true };
  return { response: { result: { text, utterances } } };
}

export interface SeedAsrTranscribeOptions {
  /** Poll cadence override (tests ~1 ms; production max(3000, value)). */
  pollIntervalMs?: number;
  /** Overall wait cap override; default 180s + 1s per audio second (capped 600s). */
  waitMs?: number;
  /** Injectable sleep for tests. */
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function sleepInterruptible(ms: number, sleep: (ms: number) => Promise<void>): Promise<void> {
  if (ms > 0) await sleep(ms);
}

/**
 * Upload → submit → poll via ToolHub (`video-kit` usage scenario). Returns
 * the mapped flash response or `{silent:true}`.
 */
export async function flashTranscribeViaToolhub(
  deps: ToolHubDeps,
  req: SeedAsrFlashRequest,
  opts: SeedAsrTranscribeOptions = {},
): Promise<{ response?: SeedAsrFlashResponse; silent?: boolean }> {
  const decoded = decodeSeedAsrAudio(req);
  const speechDeps: ToolHubDeps = { ...deps, usageScenario: "video-kit" };
  const sleep = opts.sleep ?? defaultSleep;

  // Plugin toolhub.upload_file: attempts=3, 180s timeout.
  const audioUrl = await uploadFile(speechDeps, decoded.bytes, decoded.mime, `audio.${decoded.ext}`, {
    attempts: 3,
    timeoutMs: 180_000,
  });

  // Plugin _submit: same Idempotency-Key across retries, 120s timeout.
  const { taskId } = await submitToolhubTask(speechDeps, "seed_asr", { audio: audioUrl, format: decoded.format }, undefined, {
    timeoutMs: 120_000,
  });

  const wavSeconds = decoded.format === "wav" ? (wavDurationSeconds(decoded.bytes) ?? 0) : 0;
  const defaultWait = Math.min(
    SEED_ASR_WAIT_CAP_MS,
    SEED_ASR_WAIT_BASE_MS + Math.round(wavSeconds * SEED_ASR_WAIT_PER_AUDIO_MS),
  );
  const waitMs = opts.waitMs ?? defaultWait;
  const pollIntervalMs = Math.max(1, opts.pollIntervalMs ?? SEED_ASR_MIN_POLL_INTERVAL_MS);
  const deadline = Date.now() + waitMs;
  let status = "";

  for (;;) {
    await sleepInterruptible(pollIntervalMs, sleep);
    let snapshot: Awaited<ReturnType<typeof queryToolhubTask>> | undefined;
    try {
      snapshot = await queryToolhubTask(speechDeps, "seed_asr", taskId);
    } catch (err) {
      // Plugin _run_recognition: transient query errors are remembered and the
      // poll loop continues until the deadline; terminal codes rethrow.
      if (err instanceof MediaUpstreamError && (err.kind === "rate_limit" || err.kind === "upstream") && Date.now() < deadline) {
        continue;
      }
      throw err;
    }
    status = snapshot.status.toLowerCase();
    if (status === "succeeded") {
      return mapToolhubAsrOutput(snapshot.output);
    }
    if (status === "failed") {
      const code = snapshot.failure?.code ?? "";
      const message = snapshot.failure?.message ?? "";
      throw new MediaUpstreamError(
        `ASR task ${taskId} failed${code ? ` (${code})` : ""}${message ? `: ${message}` : ""}`,
        "upstream",
      );
    }
    if (Date.now() >= deadline) {
      throw new MediaUpstreamError(
        `ASR task ${taskId} still ${status || "unknown"} after ${Math.round(waitMs / 1000)}s — not resubmitting automatically; rerun the request to submit it again`,
        "upstream",
      );
    }
  }
}
