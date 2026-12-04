import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert@1";
import { decodeBase64, encodeBase64 } from "jsr:@std/encoding@1/base64";
import { transcribeAudio } from "../_shared/engines.ts";
import { handle, readDraft, summaryDates } from "./index.ts";
import { moroccoDay } from "../_shared/morocco_calendar.ts";
import { directExpenseList, namedExpenseFollowUp } from "./expense_details.ts";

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
          return Response.json({
            choices: [{
              message: {
                content: JSON.stringify({
                  intent: "other",
                  lookup: "summary",
                  period: "this_month",
                  query: "transport",
                  reply: "Votre total est de 123 MAD.",
                }),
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
              content: '```json\n{"intent":"update","amount_mad":60}\n```',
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
      assertStringIncludes(summary.reply, "• Nombre de dépenses : 501");
      assertStringIncludes(summary.reply, "• Total : 10000,75 MAD");
      assert(!summary.reply.includes("123 MAD"));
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
    "chat answers actual expense details, disambiguates and follows up under the caller's account",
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
    let next: Record<string, unknown> = {};
    let read = 0;
    let completions = 0;
    let emptyList = false;
    let queried: URL | undefined;
    const expense = {
      id: "expense-a",
      supplier_name: "Taxi Bleu",
      expense_date: "2026-11-12",
      amount_cents: 8500,
      vat_cents: 0,
      currency: "MAD",
      foreign_amount_cents: null,
      category: "Transport",
      project: "Atlas",
      reason: "Trajet vers le rendez-vous client",
      status: "rejected",
      receipt_path: "customer/private-receipt.pdf",
      flags: [],
    };
    const otherExpense = {
      ...expense,
      id: "expense-b",
      expense_date: "2026-11-04",
      amount_cents: 4500,
      reason: "Autre déplacement",
    };
    const milk = {
      ...expense,
      id: "expense-milk",
      supplier_name: "Marjane",
      expense_date: moroccoDay(),
      amount_cents: 1200,
      reason: "Lait entier",
      category: "Autre",
      status: "draft",
    };
    globalThis.fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      const auth = req.headers.get("authorization");
      const path = url.pathname;
      if (path.endsWith("/user")) {
        return Response.json({ id: "customer", aud: "authenticated" });
      }
      if (path.endsWith("/my_role")) return Response.json("manager");
      if (path.endsWith("/take_receipt_reading_logged")) {
        return Response.json(1);
      }
      if (path.endsWith("/chat/completions")) {
        completions++;
        const body = JSON.stringify(await req.json());
        assertStringIncludes(body, "detail_field");
        assertStringIncludes(body, "current_date");
        assert(!body.includes("private-receipt.pdf"));
        return Response.json({
          choices: [{ message: { content: JSON.stringify(next) } }],
        });
      }
      if (path.endsWith("/expenses")) {
        read++;
        queried = url;
        assertEquals(auth, "Bearer customer-session");
        assertEquals(url.searchParams.get("employee_id"), "eq.customer");
        if (url.searchParams.get("limit") === "13") {
          assertEquals(url.searchParams.getAll("expense_date"), [
            `gte.${moroccoDay()}`,
            `lte.${moroccoDay()}`,
          ]);
          return Response.json(emptyList ? [] : [milk]);
        }
        if (
          url.searchParams.getAll("or").some((filter) =>
            /\*(?:lait|ait)\*/i.test(filter)
          )
        ) {
          return Response.json([milk]);
        }

        if (
          url.searchParams.get("amount_cents") === "eq.8500" ||
          url.searchParams.get("expense_date") === "eq.2026-11-12"
        ) {
          return Response.json([expense]);
        }
        if (
          url.searchParams.getAll("or").some((filter) =>
            filter.includes("Inconnu")
          )
        ) {
          return Response.json([]);
        }
        return Response.json([expense, otherExpense]);
      }
      if (path.endsWith("/status_events")) {
        assertEquals(auth, "Bearer customer-session");
        assertEquals(url.searchParams.get("expense_id"), "eq.expense-a");
        assertEquals(url.searchParams.get("to_status"), "eq.rejected");
        return Response.json([{
          reason: "Le justificatif ne correspond pas au trajet.",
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
        return await response.json();
      };

      next = {
        intent: "other",
        reply: "Consultez vos dépenses pour trouver ces détails.",
      };
      const ambiguous = await ask(
        "Quels sont les détails de ma dépense de Taxi Bleu ?",
      );
      assertStringIncludes(ambiguous.reply, "plusieurs dépenses");
      assertStringIncludes(ambiguous.reply, "85,00 MAD");
      assertStringIncludes(ambiguous.reply, "45,00 MAD");
      assert(!ambiguous.reply.includes("Consultez"));
      assertEquals(queried?.searchParams.getAll("or").length, 2);

      next = {
        intent: "other",
        lookup: "detail",
        query: "Taxi Bleu",
        detail_field: "all",
        detail_date: "2026-11-12",
      };
      const details = await ask(
        "Donne-moi les détails de celle du 12 novembre.",
      );
      assertStringIncludes(details.reply, "**Projet ou client** : Atlas");
      assertStringIncludes(
        details.reply,
        "**Motif** : Trajet vers le rendez-vous client",
      );
      assertStringIncludes(
        details.reply,
        "**Justificatif** : Joint à la dépense",
      );
      assert(!details.reply.includes("private-receipt.pdf"));

      next = { intent: "other", lookup: "detail", detail_field: "reason" };
      const history = [{ author: "rembo", body: details.reply }];
      const followUp = await ask("Et le motif ?", history);
      assertStringIncludes(
        followUp.reply,
        "**Motif** : Trajet vers le rendez-vous client",
      );
      assertEquals(queried?.searchParams.get("expense_date"), "eq.2026-11-12");
      assertEquals(queried?.searchParams.get("amount_cents"), "eq.8500");

      next = {
        intent: "other",
        lookup: "detail",
        query: "Taxi Bleu",
        detail_amount_mad: 85,
        detail_field: "decision_reason",
      };
      const rejected = await ask("لماذا رُفض هذا المصروف؟", history);
      assertStringIncludes(rejected.reply, "**الحالة** : مرفوضة");
      assertStringIncludes(
        rejected.reply,
        "Le justificatif ne correspond pas au trajet.",
      );

      next = {
        intent: "other",
        lookup: "detail",
        query: "Inconnu",
        detail_field: "receipt",
      };
      const missing = await ask("Ai-je un reçu pour ma dépense Inconnu ?");
      assertStringIncludes(missing.reply, "aucune dépense personnelle");
      assertEquals(read, 5);

      const initialCalls = completions;
      const today = await ask("Liste de mes dépenses de ce jour");
      assertStringIncludes(today.reply, "**Dépenses d’aujourd’hui**");
      assertStringIncludes(
        today.reply,
        "• **Marjane** · Lait entier · 12,00 MAD · Brouillon",
      );
      assert(!("lookup" in today));
      const informal = await ask(
        "Les dépenses que j’ai eu a effectuer ce jour",
      );
      assertEquals(informal.reply, today.reply);
      const arabic = await ask("عطيني مصاريف اليوم");
      assertStringIncludes(arabic.reply, "**مصاريف اليوم**");
      assertStringIncludes(arabic.reply, "مسودة");

      const oldReply = [{
        author: "rembo",
        body:
          "Pour consulter vos dépenses, rendez-vous dans l’écran Dépenses. Souhaitez-vous des précisions sur un achat en particulier ?",
      }];
      const typo = await ask("Oui. Achat de 'ait", oldReply);
      const named = await ask("Oui sur achat de lait", oldReply);
      assertStringIncludes(named.reply, "**Motif** : Lait entier");
      assertStringIncludes(named.reply, "**Montant** : 12,00 MAD");
      assertEquals(typo.reply, named.reply);
      const afterList = await ask("Oui sur achat de lait", [{
        author: "rembo",
        body: today.reply,
      }]);
      assertEquals(afterList.reply, named.reply);

      emptyList = true;
      assertStringIncludes(
        (await ask("Mes dépenses d’aujourd’hui")).reply,
        "Aucune dépense enregistrée",
      );
      assertEquals(completions, initialCalls);
    } finally {
      globalThis.fetch = original;
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) Deno.env.delete(key);
        else Deno.env.set(key, value);
      }
    }
  },
});

Deno.test("daily shortcuts distinguish listings, totals and expense declarations", () => {
  assertEquals(directExpenseList("Mes dépenses d’hier")?.period, "yesterday");
  assertEquals(directExpenseList("Combien ai-je dépensé aujourd’hui ?"), null);
  assertEquals(
    directExpenseList("Compare mes dépenses d’hier et d’aujourd’hui"),
    null,
  );
  assertEquals(directExpenseList("Dépenses de transport de ce jour"), null);
  assertEquals(namedExpenseFollowUp("Achat de lait", []), null);
  assertEquals(
    namedExpenseFollowUp("Oui sur achat de lait à 12 DH", [
      { author: "rembo", body: "Quelle dépense ?" },
    ]),
    null,
  );
  assertEquals(summaryDates("today", "2026-01-01"), {
    from: "2026-01-01",
    through: "2026-01-01",
  });
  assertEquals(summaryDates("yesterday", "2026-01-01"), {
    from: "2025-12-31",
    through: "2025-12-31",
  });
});
