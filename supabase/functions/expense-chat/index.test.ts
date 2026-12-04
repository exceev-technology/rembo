import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert@1";
import { decodeBase64, encodeBase64 } from "jsr:@std/encoding@1/base64";
import { transcribeAudio } from "../_shared/engines.ts";
import { handle, readDraft } from "./index.ts";

Deno.test({
  name:
    "the authenticated chat carries an audio correction through history, draft and playback",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const config = {
      SUPABASE_URL: "http://supabase.local",
      SUPABASE_ANON_KEY: "test-anon",
      SUPABASE_SERVICE_ROLE_KEY: "test-service",
      CHAT_API_URL: "http://gemini.local/v1beta/openai",
      CHAT_MODEL: "test-chat",
      CHAT_USE_TRANSCRIBE_ENGINE: "true",
      TRANSCRIBE_API_URL: "http://gemini.local/v1beta",
      TRANSCRIBE_MODEL: "test-transcribe",
      SPEECH_MODEL: "test-speech",
    };
    const previous = Object.fromEntries(
      Object.keys(config).map((key) => [key, Deno.env.get(key)]),
    );
    for (const [key, value] of Object.entries(config)) Deno.env.set(key, value);
    const before = globalThis.fetch;
    const id = "5d8356bf-45d7-4de9-b4ab-2837baf61f01";
    let speechAvailable = true;
    globalThis.fetch = async (input, init) => {
      const req = new Request(input, init);
      const path = new URL(req.url).pathname;
      const gemini = (part: unknown) =>
        Response.json({ candidates: [{ content: { parts: [part] } }] });
      if (path.endsWith("/user")) {
        assertEquals(
          req.headers.get("authorization"),
          "Bearer customer-session",
        );
        return Response.json({ id: "customer", aud: "authenticated" });
      }
      if (path.endsWith("/my_role")) return Response.json("employee");
      if (path.endsWith("/take_receipt_reading_logged")) {
        assertEquals((await req.json()).p_profile, "customer");
        return Response.json(1);
      }
      const body = await req.json();
      if (path.endsWith("/test-transcribe:generateContent")) {
        assertEquals(
          body.contents[0].parts[0].inline_data.mime_type,
          "audio/m4a",
        );
        return gemini({
          text: JSON.stringify({
            language: "fr",
            original_excerpt: "En fait, plutôt 60 dirhams.",
            text: "En fait, plutôt 60 dirhams.",
          }),
        });
      }
      if (path.endsWith("/chat/completions")) {
        const prompt = body.messages[1].content;
        assertStringIncludes(prompt, "Taxi pour Atlas");
        assertStringIncludes(
          prompt,
          "Référence conservée à la fin du premier tour",
        );
        assertStringIncludes(prompt, '"amount_mad":50');
        assertStringIncludes(prompt, "plutôt 60 dirhams");
        return Response.json({
          choices: [{
            message: {
              content: JSON.stringify({
                intent: "update",
                amount_mad: 60,
              }),
            },
          }],
        });
      }
      if (path.endsWith("/test-speech:generateContent")) {
        assertStringIncludes(body.contents[0].parts[0].text, "60 dirhams");
        if (!speechAvailable) {
          return new Response("unavailable", { status: 400 });
        }
        return gemini({
          inlineData: {
            data: encodeBase64(new Uint8Array([0, 0, 10, 0])),
            mimeType: "audio/L16;rate=24000",
          },
        });
      }
      throw new Error(`Unexpected request: ${path}`);
    };
    try {
      const request = (authenticated: boolean) =>
        new Request("http://chat.local", {
          method: "POST",
          headers: authenticated
            ? { authorization: "Bearer customer-session" }
            : {},
          body: JSON.stringify({
            audio: "AQID",
            mime: "audio/mp4",
            history: [
              {
                author: "person",
                body: "Taxi pour Atlas. " + "Détail. ".repeat(350) +
                  "Référence conservée à la fin du premier tour",
              },
              ...Array.from({ length: 16 }, (_, i) => ({
                author: i % 2 === 0 ? "rembo" : "person",
                body: `Échange intermédiaire ${i}`,
              })),
            ],
            draft: {
              id,
              supplier: "Taxi",
              category: "Transport",
              amountCents: 5000,
              project: "Atlas",
            },
          }),
        });
      assertEquals((await handle(request(false))).status, 401);
      const response = await handle(request(true));
      assertEquals(response.status, 200);
      const data = await response.json();
      assertEquals(data.draft.id, id);
      assertEquals(data.draft.amountCents, 6000);
      assertEquals(data.draft.project, "Atlas");
      assertStringIncludes(data.reply, "60,00 MAD");
      assertEquals(
        new TextDecoder().decode(decodeBase64(data.voice).subarray(0, 4)),
        "RIFF",
      );
      speechAvailable = false;
      const fallback = await handle(request(true));
      const fallbackData = await fallback.json();
      assertEquals(fallback.status, 200);
      assertStringIncludes(fallbackData.reply, "60,00 MAD");
      assert(!("voice" in fallbackData));
    } finally {
      globalThis.fetch = before;
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) Deno.env.delete(key);
        else Deno.env.set(key, value);
      }
    }
  },
});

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
