import { assertEquals } from "jsr:@std/assert@1";
import { oggCrc, toPcm, toVoiceNote, toWav } from "./speech.ts";
import { toHeard } from "./engines.ts";

const samples = Int16Array.from(
  { length: 48000 },
  (_, i) => 8000 * Math.sin(i * 2 * Math.PI * 440 / 24000),
);

Deno.test("chat WAV preserves the mono samples Gemini produced", () => {
  const pcm = { rate: 24000, samples: new Int16Array([0, -500, 500]) };
  assertEquals(toPcm(toWav(pcm), "audio/wav"), pcm);
});

function wav(channels = 1) {
  const bytes = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(bytes.buffer);
  const put = (at: number, s: string) =>
    bytes.set(new TextEncoder().encode(s), at);
  put(0, "RIFF");
  put(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, 24000, true);
  view.setUint16(34, 16, true);
  put(36, "data");
  view.setUint32(40, samples.length * 2, true);
  bytes.set(new Uint8Array(samples.buffer), 44);
  return bytes;
}

Deno.test("a WAV file and raw samples give the same sound", () => {
  assertEquals(toPcm(wav(), "audio/wav"), { rate: 24000, samples });
  assertEquals(
    toPcm(new Uint8Array(samples.buffer), "audio/L16;codec=pcm;rate=24000"),
    { rate: 24000, samples },
  );
  assertEquals(toPcm(wav(2), "audio/wav"), null);
  assertEquals(toPcm(new Uint8Array([1, 2, 3, 4]), "audio/mpeg"), null);
});

Deno.test("the voice note is a sound OGG/Opus file of the same length", async () => {
  const file = await toVoiceNote({ rate: 24000, samples });
  const view = new DataView(file.buffer);
  let at = 0, sequence = 0, granule = 0, flags = 0;
  while (at < file.length) {
    const count = file[at + 26];
    const size = file.subarray(at + 27, at + 27 + count)
      .reduce((n, x) => n + x, 27 + count);
    const copy = file.slice(at, at + size);
    copy.fill(0, 22, 26);
    assertEquals(view.getUint32(at + 22, true), oggCrc(copy));
    assertEquals(view.getUint32(at + 18, true), sequence++);
    granule = Number(view.getBigUint64(at + 6, true));
    flags = file[at + 5];
    at += size;
  }
  assertEquals(flags, 4);
  assertEquals(granule - 120, 96000); // two seconds at 48 kHz
  assertEquals(new TextDecoder().decode(file.subarray(28, 36)), "OpusHead");
});

Deno.test("what was heard: the JSON, a plain text, never half an object", () => {
  assertEquals(toHeard('{"language":"darija","text":"Oui"}'), {
    text: "Oui",
    language: "darija",
  });
  assertEquals(toHeard("Taxi 30 MAD"), { text: "Taxi 30 MAD", language: "fr" });
  assertEquals(toHeard("طاكسي 30 درهم").language, "ar");
  assertEquals(toHeard('{"language":"fr","te').text, "");
});
