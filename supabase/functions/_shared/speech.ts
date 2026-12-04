// Voice replies: Gemini says a sentence (WAV or raw PCM), which becomes an
// OGG/Opus file, the format WhatsApp plays as a voice note. Same key as the
// transcription; on only when SPEECH_MODEL is set.

import { Buffer } from "node:buffer";
import { decodeBase64 } from "jsr:@std/encoding@1/base64";
import { type Engine, engine, isGeminiNative } from "./engines.ts";

const env = (name: string) => Deno.env.get(name) ?? "";

/** Longest reply said: beyond, the encoding would use too much CPU. */
const MAX_SECONDS = 30;

export function speechEngine(): Engine | null {
  const model = env("SPEECH_MODEL");
  if (!model) return null;
  const e = engine("TRANSCRIBE");
  if (!e || !isGeminiNative(e.base)) return null;
  return { ...e, model, fallback: env("SPEECH_FALLBACK_MODEL") };
}

export type Pcm = { rate: number; samples: Int16Array };

/** Wrap PCM in a WAV container playable on Android and iOS. */
export function toWav({ rate, samples }: Pcm): Uint8Array<ArrayBuffer> {
  const length = samples.length * 2;
  const bytes = new Uint8Array(44 + length);
  const view = new DataView(bytes.buffer);
  const tag = (at: number, value: string) =>
    bytes.set(new TextEncoder().encode(value), at);
  tag(0, "RIFF");
  view.setUint32(4, 36 + length, true);
  tag(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, "data");
  view.setUint32(40, length, true);
  for (let i = 0; i < samples.length; i++) {
    view.setInt16(44 + i * 2, samples[i], true);
  }
  return bytes;
}

const toSamples = (bytes: Uint8Array) => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const samples = new Int16Array(bytes.length >> 1);
  for (let i = 0; i < samples.length; i++) {
    samples[i] = view.getInt16(i * 2, true);
  }
  return samples;
};

/** Mono 16-bit PCM from a WAV file or from raw samples (« audio/L16;
 * rate=24000 »); null for anything else. */
export function toPcm(bytes: Uint8Array, mime: string): Pcm | null {
  const tag = (at: number) =>
    String.fromCharCode(...bytes.subarray(at, at + 4));
  if (tag(0) !== "RIFF") {
    if (!/^audio\/(l16|pcm)/i.test(mime)) return null;
    const rate = Number(/rate=(\d+)/.exec(mime)?.[1] ?? 24000);
    return { rate, samples: toSamples(bytes) };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let rate = 0;
  for (let at = 12; at + 8 <= bytes.length;) {
    const size = view.getUint32(at + 4, true);
    if (tag(at) === "fmt " && at + 24 <= bytes.length) {
      const mono16 = view.getUint16(at + 8, true) === 1 &&
        view.getUint16(at + 10, true) === 1 &&
        view.getUint16(at + 22, true) === 16;
      if (!mono16) return null;
      rate = view.getUint32(at + 12, true);
    }
    if (tag(at) === "data" && rate) {
      return {
        rate,
        samples: toSamples(bytes.subarray(at + 8, at + 8 + size)),
      };
    }
    at += 8 + size + (size % 2);
  }
  return null;
}

/** Asks Gemini to say the text. Throws when it cannot. */
export async function say(e: Engine, text: string): Promise<Pcm> {
  const voiceName = env("SPEECH_VOICE") || "Kore";
  const res = await fetch(`${e.base}/models/${e.model}:generateContent`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(e.key ? { "x-goog-api-key": e.key } : {}),
    },
    body: JSON.stringify({
      contents: [{ parts: [{ text }] }],
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName } } },
      },
    }),
    signal: AbortSignal.timeout(e.timeoutMs ?? 20_000),
  });
  if (!res.ok) throw new Error(`engine ${res.status} ${await res.text()}`);
  const payload = await res.json();
  for (const part of payload?.candidates?.[0]?.content?.parts ?? []) {
    const data = part.inlineData ?? part.inline_data;
    if (!data?.data) continue;
    const pcm = toPcm(
      decodeBase64(data.data),
      String(data.mimeType ?? data.mime_type ?? ""),
    );
    if (pcm?.samples.length) return pcm;
  }
  throw new Error("speech: no audio in the answer");
}

// --- OGG (RFC 3533) with Opus inside (RFC 7845) -----------------------------

const CRC = Uint32Array.from({ length: 256 }, (_, i) => {
  let r = i << 24;
  for (let k = 0; k < 8; k++) {
    r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
  }
  return r >>> 0;
});

export function oggCrc(bytes: Uint8Array) {
  let crc = 0;
  for (const b of bytes) crc = ((crc << 8) ^ CRC[(crc >>> 24) ^ b]) >>> 0;
  return crc;
}

function page(
  packets: Uint8Array[],
  flags: number,
  granule: number,
  sequence: number,
) {
  const lacing: number[] = [];
  for (const p of packets) {
    for (let left = p.length;; left -= 255) {
      lacing.push(Math.min(left, 255));
      if (left < 255) break;
    }
  }
  const size = packets.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(27 + lacing.length + size);
  const view = new DataView(out.buffer);
  out.set(new TextEncoder().encode("OggS"));
  out[5] = flags;
  view.setBigUint64(6, BigInt(Math.round(granule)), true);
  view.setUint32(14, 1, true);
  view.setUint32(18, sequence, true);
  out[26] = lacing.length;
  out.set(lacing, 27);
  let at = 27 + lacing.length;
  for (const p of packets) {
    out.set(p, at);
    at += p.length;
  }
  view.setUint32(22, oggCrc(out), true);
  return out;
}

/** Opus packets of one mono stream, as an OGG file. Positions are counted
 * at 48 kHz whatever the rate. */
export function oggOpus(
  packets: Uint8Array[],
  rate: number,
  perPacket48k: number,
  total48k: number,
  preSkip: number,
) {
  const ascii = new TextEncoder();
  const head = new Uint8Array(19);
  const view = new DataView(head.buffer);
  head.set(ascii.encode("OpusHead"));
  head[8] = 1;
  head[9] = 1;
  view.setUint16(10, preSkip, true);
  view.setUint32(12, rate, true);
  const tags = new Uint8Array(8 + 4 + 5 + 4);
  tags.set(ascii.encode("OpusTags"));
  tags[8] = 5;
  tags.set(ascii.encode("REMBO"), 12);
  const pages = [page([head], 2, 0, 0), page([tags], 0, 0, 1)];
  // A page holds at most 255 lacing values: 16 packets stay far below.
  for (let i = 0; i < packets.length; i += 16) {
    const last = i + 16 >= packets.length;
    const end = last ? total48k + preSkip : (i + 16) * perPacket48k;
    pages.push(page(packets.slice(i, i + 16), last ? 4 : 0, end, pages.length));
  }
  const out = new Uint8Array(pages.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of pages) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** The voice note. The encoder is plain JavaScript (no file to ship) and
 * loaded only here; its low-delay mode in 60 ms packets is the cheapest
 * one, as an Edge Function has about two seconds of CPU. */
export async function toVoiceNote(pcm: Pcm): Promise<Uint8Array<ArrayBuffer>> {
  const { rate, samples } = pcm;
  if (![8000, 12000, 16000, 24000, 48000].includes(rate)) {
    throw new Error(`speech: rate ${rate} not supported`);
  }
  if (samples.length > rate * MAX_SECONDS) throw new Error("speech: too long");
  const { default: OpusScript } = await import("npm:opusscript@0.1.1");
  // deno-lint-ignore no-explicit-any
  const encoder: any = new OpusScript(rate as 24000, 1, 2051, { wasm: false });
  try {
    encoder.encoderCTL(4010, 0); // complexity
    encoder.setBitrate(32000);
    const frame = rate * 60 / 1000;
    const preSkip = 120; // 2.5 ms at 48 kHz: the delay of this mode
    const ratio = 48000 / rate;
    const packets: Uint8Array[] = [];
    for (let at = 0; at < samples.length + preSkip / ratio; at += frame) {
      const chunk = new Int16Array(frame);
      chunk.set(samples.subarray(at, at + frame));
      packets.push(
        new Uint8Array(encoder.encode(Buffer.from(chunk.buffer), frame)),
      );
    }
    return oggOpus(packets, rate, 2880, samples.length * ratio, preSkip);
  } finally {
    encoder.delete();
  }
}
