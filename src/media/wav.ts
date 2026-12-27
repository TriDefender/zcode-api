/**
 * Minimal PCM WAV helpers for the ToolHub speech plane.
 *
 * stepfun_tts returns WAV (pcm_s16le 24 kHz mono) `audio_base64`; long text is
 * chunked into ≤120-char requests and the WAVs are joined like the official
 * plugin's `_join_wavs` (Python `wave` module: same channel/sample-width/rate,
 * frames concatenated). Mirrors the `_wav_duration` validation (truncated or
 * <0.05s responses are rejected upstream).
 */

export interface WavInfo {
  audioFormat: number;
  channels: number;
  sampleRate: number;
  byteRate: number;
  blockAlign: number;
  bitsPerSample: number;
  dataOffset: number;
  dataLength: number;
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  let out = "";
  for (let i = 0; i < length; i++) out += String.fromCharCode(bytes[offset + i] ?? 0);
  return out;
}

function u16(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8);
}

function u32(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8) | ((bytes[offset + 2] ?? 0) << 16) | ((bytes[offset + 3] ?? 0) << 24)) >>> 0;
}

/** Parse a PCM RIFF/WAVE header (fmt + data chunks). Returns null for non-WAV/malformed input. */
export function parseWavInfo(bytes: Uint8Array): WavInfo | null {
  if (bytes.length < 12) return null;
  if (ascii(bytes, 0, 4) !== "RIFF" || ascii(bytes, 8, 4) !== "WAVE") return null;
  let offset = 12;
  let fmt: Omit<WavInfo, "dataOffset" | "dataLength"> | null = null;
  let dataOffset = -1;
  let dataLength = 0;
  while (offset + 8 <= bytes.length) {
    const id = ascii(bytes, offset, 4);
    const size = u32(bytes, offset + 4);
    const payload = offset + 8;
    if (id === "fmt " && size >= 16 && payload + 16 <= bytes.length) {
      fmt = {
        audioFormat: u16(bytes, payload),
        channels: u16(bytes, payload + 2),
        sampleRate: u32(bytes, payload + 4),
        byteRate: u32(bytes, payload + 8),
        blockAlign: u16(bytes, payload + 12),
        bitsPerSample: u16(bytes, payload + 14),
      };
    } else if (id === "data") {
      // Reject truncated buffers (declared data chunk extends past the bytes present).
      if (payload + size > bytes.length) return null;
      dataOffset = payload;
      dataLength = size;
    }
    const advance = 8 + size + (size % 2);
    if (advance <= 8) break;
    offset += advance;
  }
  if (!fmt || dataOffset < 0) return null;
  if (fmt.channels <= 0 || fmt.sampleRate <= 0 || fmt.blockAlign <= 0) return null;
  return { ...fmt, dataOffset, dataLength };
}

/** WAV duration in seconds (PCM), or undefined for malformed/truncated input. */
export function wavDurationSeconds(bytes: Uint8Array): number | undefined {
  const info = parseWavInfo(bytes);
  if (!info) return undefined;
  if (info.audioFormat !== 1) return undefined;
  if (info.dataLength % info.blockAlign !== 0) return undefined; // truncated_audio
  const byteRate = info.byteRate > 0 ? info.byteRate : info.sampleRate * info.blockAlign;
  if (byteRate <= 0) return undefined;
  return info.dataLength / byteRate;
}

/** Concatenate PCM WAV chunks of the same format into one canonical 44-byte-header WAV. */
export function joinWavBuffers(parts: Uint8Array[]): Uint8Array {
  if (parts.length === 0) throw new Error("joinWavBuffers: no parts");
  if (parts.length === 1) return parts[0]!;
  const infos = parts.map((p) => parseWavInfo(p));
  const first = infos[0];
  if (!first) throw new Error("invalid WAV chunk");
  for (let i = 1; i < parts.length; i++) {
    const info = infos[i];
    if (!info) throw new Error("invalid WAV chunk");
    if (
      info.audioFormat !== first.audioFormat ||
      info.channels !== first.channels ||
      info.sampleRate !== first.sampleRate ||
      info.bitsPerSample !== first.bitsPerSample ||
      info.blockAlign !== first.blockAlign
    ) {
      throw new Error("chunk_format_mismatch");
    }
  }
  const totalData = parts.reduce((sum, _part, i) => sum + infos[i]!.dataLength, 0);
  const out = new Uint8Array(44 + totalData);
  const view = new DataView(out.buffer);
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) out[offset + i] = text.charCodeAt(i);
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + totalData, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, first.audioFormat, true);
  view.setUint16(22, first.channels, true);
  view.setUint32(24, first.sampleRate, true);
  view.setUint32(28, first.byteRate > 0 ? first.byteRate : first.sampleRate * first.blockAlign, true);
  view.setUint16(32, first.blockAlign, true);
  view.setUint16(34, first.bitsPerSample, true);
  writeAscii(36, "data");
  view.setUint32(40, totalData, true);
  let cursor = 44;
  for (let i = 0; i < parts.length; i++) {
    const info = infos[i]!;
    out.set(parts[i]!.subarray(info.dataOffset, info.dataOffset + info.dataLength), cursor);
    cursor += info.dataLength;
  }
  return out;
}
