import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert@1";
import { decodeBase64, encodeBase64 } from "jsr:@std/encoding@1/base64";
import { transcribeAudio } from "../_shared/engines.ts";
import { handle, readDraft } from "./index.ts";
import { moroccoDay } from "../_shared/morocco_calendar.ts";
import { summaryDates } from "./expense_details.ts";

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
    let summaryPages = 0;
    globalThis.fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      const path = url.pathname;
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
      if (path.endsWith("/expenses")) {
        summaryPages++;
        assertEquals(
          req.headers.get("authorization"),
          "Bearer customer-session",
        );
        assertEquals(url.searchParams.get("employee_id"), "eq.customer");
        assertEquals(url.searchParams.get("status"), "neq.draft");
        assertEquals(url.searchParams.get("category"), "eq.Transport");
        assertEquals(url.searchParams.get("limit"), "500");
        assertEquals(
          url.searchParams.get("expense_date")?.startsWith("gte."),
          true,
        );
        assertEquals(
          url.searchParams.getAll("expense_date")[1]?.startsWith("lte."),
          true,
        );
        if (summaryPages === 1) {
          return Response.json(Array.from({ length: 500 }, (_, n) => ({
            id: String(n).padStart(3, "0"),
            amount_cents: 2000,
          })));
        }
        assertEquals(url.searchParams.get("id"), "gt.499");
        return Response.json([{ id: "500", amount_cents: 75 }]);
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
        const system = body.messages[0].content;
        assertEquals(body.temperature, 0.45);
        assertStringIncludes(system, "huit derniers messages");
        assertStringIncludes(system, '"role":"employee"');
        assertStringIncludes(system, '"preferred_language":"fr"');
        assert(!system.includes("Date actuelle :"));
        if (prompt.includes("Total du transport ce mois-ci ?")) {
          const grounded = prompt.includes("Résultats des recherches");
          if (grounded) {
            assertStringIncludes(prompt, '"count":501');
            assertStringIncludes(prompt, '"total_cents":1000075');
            assertStringIncludes(prompt, '"excludes_drafts":true');
          }
          return Response.json({
            choices: [{
              message: {
                content: JSON.stringify(
                  grounded
                    ? {
                      intent: "other",
                      reply:
                        "Pour le transport ce mois-ci, tes **501 dépenses** déclarées totalisent **10 000,75 MAD**.",
                    }
                    : {
                      intent: "other",
                      lookup: "summary",
                      period: "this_month",
                      query: "transport",
                    },
                ),
              },
            }],
          });
        }
        assert(!prompt.includes("Taxi pour Atlas"));
        assert(
          !prompt.includes("Référence conservée à la fin du premier tour"),
        );
        assert(!prompt.includes('"text":"Échange intermédiaire 7"'));
        const seen = JSON.parse(
          prompt.split("\n\n")[0].slice("Conversation so far: ".length),
        );
        assertEquals(
          seen.map((turn: { text: string }) => turn.text),
          Array.from({ length: 8 }, (_, i) => `Échange intermédiaire ${8 + i}`),
        );
        assertStringIncludes(prompt, '"amount_mad":50');
        assertStringIncludes(prompt, "plutôt 60 dirhams");
        return Response.json({
          choices: [{
            message: {
              content:
                '```json\n{"intent":"update","amount_mad":60,"reply":"Je corrige le brouillon : **60,00 MAD** (60 dirhams)."}\n```',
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
      const summaryResponse = await handle(
        new Request("http://supabase.local/functions/v1/expense-chat", {
          method: "POST",
          headers: { authorization: "Bearer customer-session" },
          body: JSON.stringify({ message: "Total du transport ce mois-ci ?" }),
        }),
      );
      assertEquals(summaryResponse.status, 200);
      const summary = await summaryResponse.json();
      assertEquals(summaryPages, 2);
      assertEquals(
        summary.reply,
        "Pour le transport ce mois-ci, tes **501 dépenses** déclarées totalisent **10 000,75 MAD**.",
      );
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

Deno.test("summary periods include only the requested calendar days", () => {
  assertEquals(summaryDates("this_month", "2026-01-03"), {
    from: "2026-01-01",
    through: "2026-01-03",
  });
  assertEquals(summaryDates("last_month", "2026-01-03"), {
    from: "2025-12-01",
    through: "2025-12-31",
  });
  assertEquals(summaryDates("last_7_days", "2026-01-03"), {
    from: "2025-12-28",
    through: "2026-01-03",
  });
});

Deno.test({
  name:
    "Gemini chooses the data and writes every reply, including clarifications",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const config = {
      SUPABASE_URL: "http://supabase.local",
      SUPABASE_ANON_KEY: "test-anon",
      SUPABASE_SERVICE_ROLE_KEY: "test-service",
      CHAT_API_URL: "http://gemini.local/v1beta/openai",
      CHAT_MODEL: "test-chat",
    };
    const previous = Object.fromEntries(
      Object.keys(config).map((key) => [key, Deno.env.get(key)]),
    );
    for (const [key, value] of Object.entries(config)) Deno.env.set(key, value);
    const original = globalThis.fetch;
    type Reply = (prompt: string) => Record<string, unknown>;
    const turns: Reply[] = [];
    let reads = 0;
    const milk = {
      id: "expense-milk",
      supplier_name: "Marjane",
      expense_date: moroccoDay(),
      amount_cents: 1200,
      vat_cents: 0,
      currency: "MAD",
      foreign_amount_cents: null,
      category: "Autre",
      project: "Atlas",
      reason: "Lait entier",
      status: "draft",
      receipt_path: "customer/private-receipt.pdf",
      flags: [],
    };
    globalThis.fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      const path = url.pathname;
      if (path.endsWith("/user")) {
        return Response.json({ id: "customer", aud: "authenticated" });
      }
      if (path.endsWith("/my_role")) return Response.json("manager");
      if (path.endsWith("/take_receipt_reading_logged")) {
        return Response.json(1);
      }
      if (path.endsWith("/chat/completions")) {
        const body = await req.json();
        const prompt: string = body.messages[1].content;
        assert(!prompt.includes("private-receipt.pdf"));
        const turn = turns.shift();
        assert(turn, "Unexpected Gemini request");
        return Response.json({
          choices: [{ message: { content: JSON.stringify(turn(prompt)) } }],
        });
      }
      assertEquals(req.headers.get("authorization"), "Bearer customer-session");
      if (path.endsWith("/expenses")) {
        reads++;
        assertEquals(url.searchParams.get("employee_id"), "eq.customer");
        if (
          url.searchParams.getAll("or").some((filter) =>
            filter.includes("Lait")
          )
        ) {
          return Response.json([milk]);
        }
        if (
          url.searchParams.getAll("or").some((filter) =>
            filter.includes("Inconnu")
          )
        ) {
          return Response.json([]);
        }
        assertEquals(url.searchParams.getAll("expense_date"), [
          `gte.${moroccoDay()}`,
          `lte.${moroccoDay()}`,
        ]);
        return Response.json([milk]);
      }
      if (path.endsWith("/companies")) {
        return Response.json({ deadline_days: 30, project_required: true });
      }
      if (path.endsWith("/policies")) {
        assertEquals(url.searchParams.get("category"), "eq.Transport");
        return Response.json([{
          category: "Transport",
          limit_cents: 20000,
          receipt_required: true,
        }]);
      }
      throw new Error(`Unexpected request: ${path}`);
    };
    try {
      const ask = async (message: string, history: unknown[] = []) => {
        const response = await handle(
          new Request("http://chat.local", {
            method: "POST",
            headers: { authorization: "Bearer customer-session" },
            body: JSON.stringify({ message, history }),
          }),
        );
        assertEquals(response.status, 200);
        const reply = await response.json();
        assertEquals(turns.length, 0);
        assert(!("lookup" in reply));
        return reply.reply;
      };

      turns.push(
        (prompt) => {
          assertStringIncludes(
            prompt,
            "Qu’est-ce qui est sorti de ma poche depuis ce matin ?",
          );
          assert(!prompt.includes("Lait entier"));
          return { intent: "other", lookup: "list", period: "today" };
        },
        (prompt) => {
          assertStringIncludes(prompt, '"amount_cents":1200');
          assertStringIncludes(prompt, '"has_receipt":true');
          assertStringIncludes(prompt, '"status":"draft"');
          return {
            intent: "other",
            reply:
              "Aujourd’hui, je retrouve **un brouillon de 12 MAD** chez Marjane pour du lait.",
          };
        },
      );
      const list = await ask(
        "Qu’est-ce qui est sorti de ma poche depuis ce matin ?",
      );
      assertEquals(
        list,
        "Aujourd’hui, je retrouve **un brouillon de 12 MAD** chez Marjane pour du lait.",
      );

      turns.push(
        (prompt) => {
          assertStringIncludes(prompt, "Oui sur achat de lait");
          assertStringIncludes(prompt, list);
          return {
            intent: "other",
            lookup: "detail",
            query: "Lait",
            detail_field: "receipt",
          };
        },
        (prompt) => {
          assertStringIncludes(prompt, '"reason":"Lait entier"');
          return {
            intent: "other",
            reply:
              "Oui, le justificatif est joint à l’achat de lait chez Marjane.",
          };
        },
      );
      assertEquals(
        await ask("Oui sur achat de lait", [{ author: "rembo", body: list }]),
        "Oui, le justificatif est joint à l’achat de lait chez Marjane.",
      );

      turns.push(
        () => ({
          intent: "other",
          lookup: "detail",
          query: "Inconnu",
          detail_field: "receipt",
        }),
        (prompt) => {
          assertStringIncludes(prompt, '"expenses":[]');
          return {
            intent: "other",
            reply:
              "Je ne retrouve pas cet achat. Tu te souviens du nom du magasin ?",
          };
        },
      );
      assertEquals(
        await ask("Ai-je un reçu pour l’achat Inconnu ?"),
        "Je ne retrouve pas cet achat. Tu te souviens du nom du magasin ?",
      );

      turns.push(
        () => ({ intent: "other", lookup: "policy", query: "Transport" }),
        (prompt) => {
          assertStringIncludes(prompt, '"deadline_days":30');
          assertStringIncludes(prompt, '"limit_cents":20000');
          return {
            intent: "other",
            reply:
              "Tu disposes de 30 jours pour déclarer le transport, avec un plafond de 200 MAD.",
          };
        },
      );
      assertEquals(
        await ask(
          "Jusqu’à quand puis-je soumettre mon trajet et quel est le plafond ?",
        ),
        "Tu disposes de 30 jours pour déclarer le transport, avec un plafond de 200 MAD.",
      );

      turns.push(
        () => ({ intent: "other", reply: null }),
        (prompt) => {
          assertStringIncludes(prompt, "Dernière étape");
          return {
            intent: "other",
            reply:
              "Voici 2 étapes pour commencer : ouvre une dépense, puis ajoute le justificatif.",
          };
        },
      );
      assertEquals(
        await ask("Comment joindre un document ?"),
        "Voici 2 étapes pour commencer : ouvre une dépense, puis ajoute le justificatif.",
      );
      turns.push(
        () => ({ intent: "other", lookup: "list", period: "today" }),
        (prompt) => {
          assertStringIncludes(prompt, '"amount_cents":1200');
          return { intent: "other", lookup: "policy", query: "Transport" };
        },
        (prompt) => {
          assertStringIncludes(prompt, '"amount_cents":1200');
          assertStringIncludes(prompt, '"deadline_days":30');
          assertStringIncludes(prompt, "Dernière étape");
          return {
            intent: "other",
            reply:
              "Tu as un brouillon de 12 MAD aujourd’hui. Pour déclarer ton transport, tu as 30 jours.",
          };
        },
      );
      assertEquals(
        await ask(
          "Qu’est-ce que j’ai aujourd’hui et quand dois-je déclarer mes trajets ?",
        ),
        "Tu as un brouillon de 12 MAD aujourd’hui. Pour déclarer ton transport, tu as 30 jours.",
      );
      assertEquals(reads, 4);
    } finally {
      globalThis.fetch = original;
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) Deno.env.delete(key);
        else Deno.env.set(key, value);
      }
    }
  },
});
