/**
 * Seed-family mapping tests: the outgoing ToolHub / video_edit payload
 * builders and the reference-material contract are the compatibility surface
 * (the Ark REST parse layers moved to the MCP media tools on 2026-11-22 —
 * their successors live in src/mcp/local-tools.test.ts).
 */
import { describe, it, expect } from "bun:test";
import { OFFICIAL_MCP_CATALOGUE } from "../mcp/catalogue.js";
import { resolveReferenceImage } from "./seed-image.js";
import {
  buildToolhubVideoBody,
  normalizeGenerateAudio,
  validateVideoMaterialUrls,
} from "./seed-video.js";
import {
  decodeSeedAsrAudio,
  flashTranscribeViaToolhub,
  mapToolhubAsrOutput,
  parseAsrFlashRequest,
} from "./seed-asr.js";
import {
  chunkTtsText,
  parseTtsCreateRequest,
  resolveSeedTtsVoice,
  synthesizeSpeechViaToolhub,
} from "./seed-tts.js";
import { joinWavBuffers, wavDurationSeconds } from "./wav.js";
import type { ToolHubDeps } from "./toolhub.js";
import { MediaUpstreamError } from "./shared.js";

const okParse = <T>(result: { ok: true; req: T } | { ok: false; message: string }): T => {
  if (!result.ok) throw new Error(`expected ok parse, got: ${result.message}`);
  return result.req;
};

const errParse = (result: { ok: true } | { ok: false; message: string }): { message: string } => {
  if (result.ok) throw new Error("expected error parse");
  return { message: result.message };
};

describe("official-catalogue — video_edit manual entry", () => {
  it("exposes the video_edit route through the /mcp aggregate", () => {
    const entry = OFFICIAL_MCP_CATALOGUE.servers.find((s) => s.routeId === "video_edit");
    expect(entry).toBeDefined();
    expect(entry!.key).toBe("video-edit");
    expect(entry!.plugin).toBe("video-agent-kit");
    expect(entry!.path).toBe("/api/v1/mcp/server/video_edit");
    expect(entry!.requiresPaidPlan).toBe(true);
  });
});

describe("resolveReferenceImage — ToolHub reference contract", () => {
  function stubToolhub(handlers: Array<(call: { url: string; body: string | FormData }) => Response>) {
    const calls: Array<{ url: string; body: string | FormData; headers: Record<string, string> }> = [];
    let n = 0;
    const impl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const call = { url: String(input), body: (init?.body as string | FormData) ?? "", headers: Object.fromEntries(new Headers(init?.headers).entries()) };
      calls.push(call);
      const handler = handlers[Math.min(n, handlers.length - 1)];
      n += 1;
      return handler(call);
    }) as unknown as typeof fetch;
    const deps: ToolHubDeps = { origin: "https://zcode.test", headers: { Authorization: "Bearer jwt" }, fetchImpl: impl, retryDelayMs: 1 };
    return { deps, calls };
  }

  const invokeOk = () => new Response(JSON.stringify({ code: 0, data: { state: "SUCCEEDED", output: { image_url: "https://img.test/out.png" } } }), { headers: { "content-type": "application/json" } });

  it("passes https references through WITHOUT an upload round-trip", async () => {
    const { deps, calls } = stubToolhub([invokeOk]);
    const resolved = await resolveReferenceImage(deps, "https://r.test/a.png");
    expect(resolved).toBe("https://r.test/a.png");
    expect(calls.length).toBe(0);
  });

  it("uploads a data: reference first, then invokes with the presigned url", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");
    const { deps, calls } = stubToolhub([
      () => new Response(JSON.stringify({ code: 0, data: { url: "https://files.test/ref.png" } }), { headers: { "content-type": "application/json" } }),
      invokeOk,
    ]);
    const resolved = await resolveReferenceImage(deps, `data:image/png;base64,${png}`);
    expect(resolved).toBe("https://files.test/ref.png");
    expect(calls[0].url).toContain("/api/v1/toolhub/files");
    expect(calls[0].body instanceof FormData).toBe(true);
  });

  it("rejects non-https non-data references before any upstream call", async () => {
    const { deps, calls } = stubToolhub([invokeOk]);
    await expect(resolveReferenceImage(deps, "http://r.test/a.png")).rejects.toThrow(/https/);
    expect(calls.length).toBe(0);
  });

  it("rejects non-standard base64 data: references before any upstream call (mirror of the plugin's strict check)", async () => {
    const { deps, calls } = stubToolhub([invokeOk]);
    const bad = [
      "data:image/png;base64,AA-A", // URL-safe alphabet char
      "data:image/png;base64,A", // length % 4 == 1
      "data:image/png;base64,QUJD=", // non-canonical padding on a full group
      "data:image/png;base64,QU%2BD", // percent-encoded
    ];
    for (const image of bad) {
      await expect(resolveReferenceImage(deps, image)).rejects.toThrow(/standard base64/);
    }
    expect(calls.length).toBe(0);
  });
});

describe("seed-video — outgoing body + validation", () => {
  it("buildToolhubVideoBody mirrors buildSubmitBody field-for-field (first/last frames exclusive)", () => {
    const body = buildToolhubVideoBody({ prompt: "x", images: ["https://r.test/a.png"], videos: ["asset://v"], duration: 8 });
    expect(body).toEqual({ query: "x", duration: 8, images: ["https://r.test/a.png"], videos: ["asset://v"] });
    const frames = buildToolhubVideoBody({ prompt: "x", firstFrame: "https://r.test/f.png", lastFrame: "https://r.test/l.png" });
    expect(frames).toEqual({ query: "x", first_frame: "https://r.test/f.png", last_frame: "https://r.test/l.png" });
  });

  it("buildToolhubVideoBody carries generateAudio as generate_audio, and omits it when unset", () => {
    expect(buildToolhubVideoBody({ prompt: "x", generateAudio: true })).toEqual({ query: "x", generate_audio: true });
    expect(buildToolhubVideoBody({ prompt: "x", generateAudio: false })).toEqual({ query: "x", generate_audio: false });
    expect("generate_audio" in buildToolhubVideoBody({ prompt: "x" })).toBe(false);
  });

  it("normalizeGenerateAudio mirrors the plugin's generateAudioArg equivalence classes", () => {
    // omitted-ish → undefined
    for (const v of [undefined, null, "", "   "]) expect(normalizeGenerateAudio(v)).toBeUndefined();
    // true-ish
    for (const v of [true, "true", "True", " TRUE "]) expect(normalizeGenerateAudio(v)).toBe(true);
    // false-ish
    for (const v of [false, "false", "FALSE"]) expect(normalizeGenerateAudio(v)).toBe(false);
    // everything else is a param error, never a silent coercion
    for (const v of ["yes", "no", "1", "0", 1, 0, {}, []]) {
      expect(() => normalizeGenerateAudio(v)).toThrow(/generate_audio/);
    }
  });

  it("validateVideoMaterialUrls rejects data:/http: videos and oversized inline audio", () => {
    expect(validateVideoMaterialUrls({ prompt: "x", videos: ["data:video/mp4;base64,AAA"] })).toEqual({
      ok: false,
      message: expect.stringContaining("https:// or asset://"),
    });
    const bigAudio = validateVideoMaterialUrls({ prompt: "x", audios: [`data:audio/wav;base64,${"A".repeat(3 * 1024 * 1024)}`] });
    expect(bigAudio.ok).toBe(false);
    const good = validateVideoMaterialUrls({ prompt: "x", audios: [`data:audio/wav;base64,${"A".repeat(64)}`] });
    expect(good.ok).toBe(true);
  });

});

function buildWav(durationSeconds: number, sampleRate = 24000, channels = 1, bits = 16, fill = 0): Uint8Array {
  const blockAlign = channels * (bits / 8);
  const frames = Math.max(1, Math.round(durationSeconds * sampleRate));
  const dataLength = frames * blockAlign;
  const out = new Uint8Array(44 + dataLength);
  const view = new DataView(out.buffer);
  const writeAscii = (o: number, t: string) => { for (let i = 0; i < t.length; i++) out[o + i] = t.charCodeAt(i); };
  writeAscii(0, "RIFF"); view.setUint32(4, 36 + dataLength, true); writeAscii(8, "WAVE");
  writeAscii(12, "fmt "); view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true); view.setUint16(34, bits, true);
  writeAscii(36, "data"); view.setUint32(40, dataLength, true);
  if (fill) out.fill(fill, 44);
  return out;
}
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
const okJson = (payload: unknown) => new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });

function toolhubStub(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const calls: Array<{ url: string; headers: Headers; body: unknown }> = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const body = typeof init?.body === "string"
      ? JSON.parse(init.body) as unknown
      : init?.body instanceof FormData ? init.body : undefined;
    calls.push({ url, headers: new Headers(init?.headers), body });
    return handler(url, init);
  }) as unknown as typeof fetch;
  const deps: ToolHubDeps = { origin: "https://zcode.test", headers: { Authorization: "Bearer jwt-1" }, fetchImpl: impl, retryDelayMs: 1 };
  return { deps, calls };
}

describe("wav helpers", () => {
  it("parses duration and joins same-format PCM WAV chunks; rejects mismatched formats", () => {
    const a = buildWav(0.25);
    const b = buildWav(0.5);
    expect(wavDurationSeconds(a)).toBeCloseTo(0.25, 2);
    const joined = joinWavBuffers([a, b]);
    expect(wavDurationSeconds(joined)).toBeCloseTo(0.75, 2);
    expect(joinWavBuffers([a])).toBe(a);
    expect(() => joinWavBuffers([a, buildWav(0.25, 16000)])).toThrow(/chunk_format_mismatch/);
    const truncated = a.slice(0, a.length - 10);
    expect(wavDurationSeconds(truncated)).toBeUndefined();
    expect(wavDurationSeconds(new Uint8Array([1, 2, 3]))).toBeUndefined();
  });
});

describe("seed-asr — ToolHub flash mapping", () => {
  it("parses audio.data/format/language and ignores user/request", () => {
    const req = okParse(parseAsrFlashRequest({ user: { uid: "u" }, audio: { data: "QUJD", format: "mp3", language: "zh-CN" }, request: { model_name: "bigmodel", enable_itn: true } }));
    expect(req).toEqual({ audioBase64: "QUJD", audioFormat: "mp3", language: "zh-CN" });
    expect(errParse(parseAsrFlashRequest({ audio: { format: "mp3" } })).message).toContain("audio.data");
    expect(errParse(parseAsrFlashRequest({ audio: { data: "QUJD" } })).message).toContain("audio.format");
  });

  it("decodeSeedAsrAudio accepts mp3/wav, rejects unsupported formats / bad base64 / >10 MiB", () => {
    const decoded = decodeSeedAsrAudio({ audioBase64: "QUJD", audioFormat: "MP3" });
    expect(decoded.format).toBe("mp3");
    expect(decoded.mime).toBe("audio/mpeg");
    expect(Array.from(decoded.bytes)).toEqual([65, 66, 67]);
    for (const bad of ["ogg", "raw", "flac"]) {
      try { decodeSeedAsrAudio({ audioBase64: "QUJD", audioFormat: bad }); throw new Error("should reject"); }
      catch (e) { expect((e as MediaUpstreamError).kind).toBe("param"); expect((e as Error).message).toMatch(/only mp3 \/ wav/); }
    }
    try { decodeSeedAsrAudio({ audioBase64: "QUJ-", audioFormat: "wav" }); throw new Error("should reject"); }
    catch (e) { expect((e as MediaUpstreamError).kind).toBe("param"); }
    const tooBig = Buffer.alloc(10 * 1024 * 1024 + 1).toString("base64");
    try { decodeSeedAsrAudio({ audioBase64: tooBig, audioFormat: "wav" }); throw new Error("should reject"); }
    catch (e) { expect((e as MediaUpstreamError).kind).toBe("too_large"); expect((e as Error).message).toMatch(/10 MiB/); }
  });

  it("mapToolhubAsrOutput keeps ms timestamps, words and speaker additions; empty output → silent", () => {
    const mapped = mapToolhubAsrOutput({
      text: "",
      utterances: [
        { text: "你好", start_time: 100, end_time: 900, speaker: "1", words: [{ text: "你", start_time: 100, end_time: 500 }, { text: "好", start_time: 500, end_time: 900 }] },
        { text: "", words: [], additions: { speaker: "2" } },
      ],
    });
    expect(mapped.silent).toBeUndefined();
    expect(mapped.response!.result.text).toBe("你好");
    const u = mapped.response!.result.utterances[0]!;
    expect(u).toEqual({
      text: "你好",
      start_time: 100,
      end_time: 900,
      words: [{ text: "你", start_time: 100, end_time: 500 }, { text: "好", start_time: 500, end_time: 900 }],
      additions: { speaker: "1" },
    });
    expect(mapped.response!.result.utterances.length).toBe(1);
    expect(mapToolhubAsrOutput({}).silent).toBe(true);
    expect(mapToolhubAsrOutput({ utterances: [] }).silent).toBe(true);
  });

  it("flashTranscribeViaToolhub: upload → seed_asr invoke → poll tasks/query (video-kit headers, idempotency key)", async () => {
    let queryCount = 0;
    const { deps, calls } = toolhubStub((url) => {
      if (url.endsWith("/api/v1/toolhub/files")) return okJson({ code: 0, data: { url: "https://files.test/a.mp3" } });
      if (url.endsWith("/tool/seed_asr/invoke")) {
        return okJson({ code: 0, data: { state: "SUCCEEDED", output: { task_id: "task-asr-1" } } });
      }
      if (url.endsWith("/tool/seed_asr/tasks/query")) {
        queryCount += 1;
        if (queryCount === 1) return okJson({ code: 0, data: { status: "running", output: {} } });
        return okJson({ code: 0, data: { status: "succeeded", output: { text: "你好", utterances: [{ text: "你好", start_time: 0, end_time: 500, additions: { speaker: "1" } }] } } });
      }
      throw new Error("unexpected " + url);
    });
    const wavBytes = buildWav(0.2);
    const out = await flashTranscribeViaToolhub(deps, { audioBase64: b64(wavBytes), audioFormat: "wav", language: "zh" }, { pollIntervalMs: 1, waitMs: 2000 });
    expect(out.response?.result.text).toBe("你好");
    expect(calls.map((c) => c.url)).toEqual([
      "https://zcode.test/api/v1/toolhub/files",
      "https://zcode.test/api/v1/toolhub/tool/seed_asr/invoke",
      "https://zcode.test/api/v1/toolhub/tool/seed_asr/tasks/query",
      "https://zcode.test/api/v1/toolhub/tool/seed_asr/tasks/query",
    ]);
    for (const c of calls) {
      expect(c.headers.get("x-usage-scenario")).toBe("video-kit");
      expect(c.headers.get("authorization")).toBe("Bearer jwt-1");
    }
    expect(calls[1]!.headers.get("idempotency-key")).toMatch(/^[0-9a-f-]{36}$/);
    expect(calls[1]!.body).toEqual({ audio: "https://files.test/a.mp3", format: "wav" });
    expect(calls[2]!.body).toEqual({ task_id: "task-asr-1" });
  });

  it("flashTranscribeViaToolhub surfaces failed task and silent audio", async () => {
    const base = (queryData: unknown) => toolhubStub((url) => {
      if (url.endsWith("/api/v1/toolhub/files")) return okJson({ code: 0, data: { url: "https://files.test/a.wav" } });
      if (url.endsWith("/tool/seed_asr/invoke")) return okJson({ code: 0, data: { state: "SUCCEEDED", output: { task_id: "t1" } } });
      if (url.endsWith("/tool/seed_asr/tasks/query")) return okJson({ code: 0, data: queryData });
      throw new Error("unexpected " + url);
    });
    const failed = base({ status: "failed", failure: { code: "3703", message: "bad audio" } });
    await expect(flashTranscribeViaToolhub(failed.deps, { audioBase64: b64(buildWav(0.1)), audioFormat: "wav" }, { pollIntervalMs: 1, waitMs: 1000 }))
      .rejects.toThrow(/ASR task t1 failed.*bad audio/);
    const silent = base({ status: "succeeded", output: {} });
    const out = await flashTranscribeViaToolhub(silent.deps, { audioBase64: b64(buildWav(0.1)), audioFormat: "wav" }, { pollIntervalMs: 1, waitMs: 1000 });
    expect(out.silent).toBe(true);
  });
});

describe("seed-tts — ToolHub stepfun_tts mapping", () => {
  it("parses defaults, voice reference, validations and the 1000-char text cap", () => {
    const req = okParse(parseTtsCreateRequest({ model: "seed-tts-2", text_prompt: "你好", references: [{ speaker: "zixinnansheng" }] }));
    expect(req.outputFormat).toBe("mp3");
    expect(req.sampleRate).toBe(48000);
    expect(req.speechRate).toBe(0);
    expect(req.pitchRate).toBe(0);
    expect(req.loudnessRate).toBe(0);
    expect(req.voice).toBe("zixinnansheng");
    expect(req.model).toBe("");
    expect(errParse(parseTtsCreateRequest({ text_prompt: "" })).message).toContain("text_prompt");
    expect(errParse(parseTtsCreateRequest({ text_prompt: "x".repeat(1001) })).message).toContain("1000");
    expect(errParse(parseTtsCreateRequest({ model: "m", text_prompt: "x", audio_config: { format: "flac" } })).message).toContain("format");
    expect(errParse(parseTtsCreateRequest({ model: "m", text_prompt: "x", audio_config: { sample_rate: 11025 } })).message).toContain("sample_rate");
    expect(errParse(parseTtsCreateRequest({ model: "m", text_prompt: "x", audio_config: { pitch_rate: 13 } })).message).toContain("pitch_rate");
    expect(errParse(parseTtsCreateRequest({ model: "m", text_prompt: "x", audio_config: { speech_rate: 101 } })).message).toContain("speech_rate");
    expect(errParse(parseTtsCreateRequest({ model: "m", text_prompt: "x", audio_config: { loudness_rate: -51 } })).message).toContain("loudness_rate");
    expect(okParse(parseTtsCreateRequest({ model: "m", text_prompt: "x", audio_config: { format: "ogg_opus", sample_rate: 24000, speech_rate: 50, pitch_rate: -12, loudness_rate: 100 } })).outputFormat).toBe("ogg_opus");
    expect(errParse(parseTtsCreateRequest({ model: "m", text_prompt: "x", references: [{ speaker: "a" }, { speaker: "b" }] })).message).toContain("one voice reference");
  });

  it("resolveSeedTtsVoice: empty → default zixinnansheng; preset passes; legacy bigtts/unknown → voice_not_available", () => {
    expect(resolveSeedTtsVoice(undefined)).toBe("zixinnansheng");
    expect(resolveSeedTtsVoice("  ")).toBe("zixinnansheng");
    expect(resolveSeedTtsVoice("Ethan")).toBe("Ethan");
    for (const bad of ["zh_male_liufei_uranus_bigtts", "zh_female_1", "nope"]) {
      try { resolveSeedTtsVoice(bad); throw new Error("should reject"); }
      catch (e) { expect((e as MediaUpstreamError).kind).toBe("param"); expect((e as Error).message).toContain("voice_not_available"); }
    }
  });

  it("chunkTtsText mirrors tts.py _chunks (sentence grouping + long-sentence split at punctuation, ≤120)", () => {
    expect(chunkTtsText("你好。世界！")).toEqual(["你好。世界！"]);
    const long = "甲".repeat(70) + "，" + "乙".repeat(70) + "。";
    expect(chunkTtsText(long)).toEqual(["甲".repeat(70) + "，", "乙".repeat(70) + "。"]);
    const many = "句子。".repeat(60);
    const chunks = chunkTtsText(many);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(120);
    expect(chunks.join("")).toBe(many);
  });

  it("synthesizeSpeechViaToolhub: body {text,voice}, video-kit header, idempotency key, response {code:0,data,duration}", async () => {
    const wav = buildWav(0.3);
    const { deps, calls } = toolhubStub((url) => {
      if (url.endsWith("/tool/stepfun_tts/invoke")) return okJson({ code: 0, data: { state: "SUCCEEDED", output: { audio_base64: b64(wav) } } });
      throw new Error("unexpected " + url);
    });
    const out = await synthesizeSpeechViaToolhub(deps, {
      model: "", text: "你好", outputFormat: "mp3", sampleRate: 48000, speechRate: 10, pitchRate: 0, loudnessRate: 0,
    });
    expect(calls.length).toBe(1);
    expect(calls[0]!.url).toBe("https://zcode.test/api/v1/toolhub/tool/stepfun_tts/invoke");
    expect(calls[0]!.headers.get("x-usage-scenario")).toBe("video-kit");
    expect(calls[0]!.headers.get("idempotency-key")).toMatch(/^[0-9a-f-]{36}$/);
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer jwt-1");
    expect(calls[0]!.body).toEqual({ text: "你好", voice: "zixinnansheng" });
    expect(out.code).toBe(0);
    expect(out.data).toBe(b64(wav));
    expect(out.duration).toBeCloseTo(0.3, 2);
  });

  it("synthesizeSpeechViaToolhub chunks long text, joins WAVs, uses a fresh key per chunk; retries transient errors with the same key", async () => {
    const wav = buildWav(0.2);
    const seenKeys: string[] = [];
    let attempts = 0;
    const { deps, calls } = toolhubStub(() => {
      attempts += 1;
      if (attempts === 1) return new Response("busy", { status: 500 });
      return okJson({ code: 0, data: { state: "SUCCEEDED", output: { audio_base64: b64(wav) } } });
    });
    const wrapped = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seenKeys.push(new Headers(init?.headers).get("idempotency-key") ?? "");
      return deps.fetchImpl(input, init);
    }) as unknown as typeof fetch;
    const speechDeps = { ...deps, fetchImpl: wrapped };
    const text = "第一句。".repeat(30) + "第二句。".repeat(30);
    const out = await synthesizeSpeechViaToolhub(speechDeps, {
      model: "", text, outputFormat: "wav", sampleRate: 24000, speechRate: 0, pitchRate: 0, loudnessRate: 0, voice: "Ethan",
    });
    expect(calls.length).toBe(3);
    expect((calls[0]!.body as { text: string }).text).toContain("第一句");
    expect((calls[0]!.body as { voice: string }).voice).toBe("Ethan");
    expect(seenKeys[0]).toBe(seenKeys[1]);
    expect(seenKeys[1]).not.toBe(seenKeys[2]);
    const decoded = Buffer.from(out.data, "base64");
    expect(wavDurationSeconds(new Uint8Array(decoded))).toBeCloseTo(0.4, 2);
    expect(out.duration).toBeCloseTo(0.4, 2);
  });

  it("synthesizeSpeechViaToolhub rejects non-SUCCEEDED/invalid audio and invalid voice before any fetch", async () => {
    const noAudio = toolhubStub(() => okJson({ code: 0, data: { state: "UNKNOWN" } }));
    await expect(synthesizeSpeechViaToolhub(noAudio.deps, {
      model: "", text: "hi", outputFormat: "wav", sampleRate: 24000, speechRate: 0, pitchRate: 0, loudnessRate: 0,
    })).rejects.toThrow(/completion unconfirmed/);
    const badWav = toolhubStub(() => okJson({ code: 0, data: { state: "SUCCEEDED", output: { audio_base64: Buffer.from("notwav").toString("base64") } } }));
    await expect(synthesizeSpeechViaToolhub(badWav.deps, {
      model: "", text: "hi", outputFormat: "wav", sampleRate: 24000, speechRate: 0, pitchRate: 0, loudnessRate: 0,
    })).rejects.toThrow(/invalid or truncated WAV/);
    const silentFetch = toolhubStub(() => { throw new Error("must not fetch"); });
    await expect(synthesizeSpeechViaToolhub(silentFetch.deps, {
      model: "", text: "hi", outputFormat: "wav", sampleRate: 24000, speechRate: 0, pitchRate: 0, loudnessRate: 0, voice: "bad-voice",
    })).rejects.toThrow(/voice_not_available/);
    expect(silentFetch.calls.length).toBe(0);
  });
});
