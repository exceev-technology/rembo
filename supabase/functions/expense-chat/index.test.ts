import { assertEquals } from "jsr:@std/assert@1";
import { transcribeAudio } from "../_shared/engines.ts";
import { readDraft } from "./index.ts";

Deno.test("a chat proposal retains its identifier and drops unsupported fields", () => {
  const id = "5d8356bf-45d7-4de9-b4ab-2837baf61f01";
  assertEquals(
    readDraft({
      id,
      supplier: "Taxi",
      amountCents: 6000,
      category: "Transport",
      status: "approved",
    }),
    {
      id,
      supplier: "Taxi",
      amountCents: 6000,
      category: "Transport",
      project: "",
      reason: "",
    },
  );
});

Deno.test("hosted Whisper receives audio without a forced language", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = ((url: string, init?: RequestInit) => {
    assertEquals(url, "https://api.groq.com/openai/v1/audio/transcriptions");
    const form = init?.body as FormData;
    assertEquals(form.get("model"), "whisper-large-v3");
    assertEquals(form.get("response_format"), "verbose_json");
    assertEquals(form.get("language"), null);
    assertEquals((form.get("file") as File).name, "note.ogg");
    return Promise.resolve(Response.json({
      text: "Taxi pour Atlas, 60 dirhams.",
      language: "french",
    }));
  }) as typeof fetch;
  try {
    assertEquals(
      await transcribeAudio(
        {
          base: "https://api.groq.com/openai/v1",
          model: "whisper-large-v3",
          host: "api.groq.com",
          key: "test",
          fallback: "",
        },
        new Uint8Array([1, 2]),
        "audio/ogg",
      ),
      {
        text: "Taxi pour Atlas, 60 dirhams.",
        language: "fr",
      },
    );
  } finally {
    globalThis.fetch = original;
  }
});
