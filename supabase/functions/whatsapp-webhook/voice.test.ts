// Whole conversations, with the database, Meta and the engines played here.
import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert@1";
import { encodeBase64 } from "jsr:@std/encoding@1/base64";

Deno.env.set("SUPABASE_URL", "http://localhost:54321");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "test");
Deno.env.set("WHATSAPP_GRAPH_URL", "http://meta.local");
Deno.env.set("WHATSAPP_PHONE_NUMBER_ID", "42");
const { handle, parseMessage } = await import("./index.ts");
const { isNo, isYes } = await import("./phrases.ts");
const { asTitle, safeReply } = await import("./conversation.ts");

type Row = Record<string, unknown>;

/** Two fifths of a second of sound, as Gemini gives it. */
const SOUND = encodeBase64(
  new Uint8Array(
    Int16Array.from(
      { length: 9600 },
      (_, i) => 8000 * Math.sin(i * 2 * Math.PI * 440 / 24000),
    ).buffer,
  ),
);

/** The services around the webhook. `heard` and `agent` are what Gemini
 * answers next; null: it is down. */
class World {
  expenses: Row[] = [];
  turns: Row[] = [];
  texts: string[] = [];
  notes: Row[] = [];
  said: string[] = [];
  uploaded: Uint8Array[] = [];
  stored: string[] = [];
  prompts: string[] = [];
  systems: string[] = [];
  temperatures: number[] = [];
  heard: Row | null = null;
  agent: Row | null = null;
  quota = true;
  speech = true;
  sends = true;
  receiptEngine = true;

  async fetch(input: string | URL | Request, init?: RequestInit) {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const json = (body: unknown, status = 200) =>
      new Response(body === undefined ? null : JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    if (url.hostname === "meta.local") return await this.meta(request, url);
    if (url.hostname === "gemini.local") {
      const body = await request.json();
      if (url.pathname.endsWith("/chat/completions")) {
        this.prompts.push(body.messages[1].content);
        this.systems.push(body.messages[0].content);
        this.temperatures.push(body.temperature);
        return this.agent
          ? json({
            choices: [{ message: { content: JSON.stringify(this.agent) } }],
          })
          : json({}, 400);
      }
      const parts = (part: Row) =>
        json({ candidates: [{ content: { parts: [part] } }] });
      if (body.generationConfig.responseModalities) {
        if (!this.speech) return json({}, 400);
        this.said.push(body.contents[0].parts[0].text);
        return parts({
          inlineData: { mimeType: "audio/L16;rate=24000", data: SOUND },
        });
      }
      return this.heard
        ? parts({ text: JSON.stringify(this.heard) })
        : json({}, 400);
    }
    const name = url.pathname.split("/").pop()!;
    if (url.pathname.includes("/storage/")) {
      this.stored.push(name);
      return json({ Key: name, Id: "1" });
    }
    const body = request.method === "GET" || request.method === "DELETE"
      ? null
      : await request.json();
    const one = request.headers.get("accept")?.includes("pgrst.object");
    const rows = (list: Row[]) => one ? json(list[0]) : json(list);
    switch (name) {
      case "whatsapp_links":
        return rows([{ profile_id: "omar" }]);
      case "memberships":
        return rows([{ company_id: "atlas" }]);
      case "can_declare":
        return json(true);
      case "take_receipt_reading_logged":
        return json(this.quota ? 1 : null);
      case "control_expense": {
        const e = this.expenses.find((x) => x.id === body.p_id)!;
        e.status = "needs_review";
        return json({ ...e, flags: [] });
      }
      case "whatsapp_turns":
        if (request.method === "POST") {
          this.turns.push(body);
          return json(undefined, 201);
        }
        return json([...this.turns].reverse().slice(0, 12));
      case "expenses": {
        const id = url.searchParams.get("id")?.replace("eq.", "");
        const drafts = this.expenses.filter((e) =>
          e.status === "draft" && (!id || e.id === id)
        );
        if (request.method === "POST") {
          const e = { id: `e${this.expenses.length + 1}`, status: "draft" };
          this.expenses.push({ ...body, ...e });
          return one ? json(e, 201) : json([e], 201);
        }
        if (request.method === "PATCH") {
          drafts.forEach((e) => Object.assign(e, body));
        }
        if (request.method === "DELETE") {
          this.expenses = this.expenses.filter((e) => !drafts.includes(e));
        }
        return request.method === "GET" ? json(drafts.slice(-1)) : json(drafts);
      }
    }
    return json([]);
  }

  async meta(request: Request, url: URL) {
    if (url.pathname.endsWith("/messages")) {
      if (!this.sends) return new Response("{}", { status: 400 });
      const body = await request.json();
      if (body.type === "text") this.texts.push(body.text.body);
      else this.notes.push(body.audio);
      return Response.json({ messages: [{ id: "wamid.x" }] });
    }
    if (url.pathname.endsWith("/media")) {
      const file = (await request.formData()).get("file") as File;
      this.uploaded.push(new Uint8Array(await file.arrayBuffer()));
      return Response.json({ id: "up-1" });
    }
    if (url.pathname === "/file") return new Response(new Uint8Array([1, 2]));
    return Response.json({
      url: "http://meta.local/file",
      mime_type: "audio/ogg; codecs=opus",
    });
  }

  type(body: string, agent: Row | null = null) {
    this.agent = agent;
    return this.run({ type: "text", text: { body } });
  }

  speak(text: string, language: string, agent: Row | null = null) {
    this.heard = { text, language };
    this.agent = agent;
    return this.run({ type: "audio", audio: { id: "m1" } });
  }

  async run(message: Row) {
    const original = globalThis.fetch;
    globalThis.fetch = this.fetch.bind(this) as typeof fetch;
    const values = {
      RECEIPT_API_URL: "http://gemini.local/v1beta/openai",
      RECEIPT_MODEL: "g",
      TRANSCRIBE_API_URL: "http://gemini.local/v1beta",
      TRANSCRIBE_MODEL: "g",
      SPEECH_MODEL: "tts",
    };
    for (const [k, v] of Object.entries(values)) {
      if (!this.receiptEngine && k.startsWith("RECEIPT_")) continue;
      Deno.env.set(k, v);
    }
    try {
      await handle({ id: "wamid.1", from: "212600000003", ...message });
    } finally {
      globalThis.fetch = original;
      for (const k of Object.keys(values)) Deno.env.delete(k);
    }
  }

  get last() {
    return String(
      this.turns.filter((turn) => turn.author === "rembo").at(-1)?.body ??
        this.texts.at(-1) ?? "",
    );
  }
}

const it = (name: string, run: () => Promise<void> | void) =>
  Deno.test({ name, fn: run, sanitizeOps: false, sanitizeResources: false });

const TAXI = {
  intent: "new",
  supplier: "Taxi Atlas",
  amount_mad: 50,
  category: "Transport",
};

it("a voice note gets a short title and a voice reply", async () => {
  const w = new World();
  const sentence =
    "J’ai pris un taxi chez Taxi Atlas pour aller voir le client et j’ai payé 50 MAD";
  await w.speak(sentence, "fr", TAXI);
  assertEquals(w.expenses[0].supplier_name, "Taxi Atlas");
  assertEquals(w.expenses[0].amount_cents, 5000);
  assertEquals(w.expenses[0].transcript, sentence);
  assertEquals(w.expenses[0].voice_path, "omar/e1-voice");
  assertStringIncludes(
    w.last,
    "• Fournisseur : Taxi Atlas\n• Montant : 50,00 MAD",
  );
  assertStringIncludes(w.last, "• Catégorie : Transport");
  assertStringIncludes(w.said[0], "50 dirhams");
  assertEquals(w.temperatures, [0.1]);
  assertEquals(w.notes, [{ id: "up-1", voice: true }]);
  assertEquals(w.texts, []);
  assertEquals(new TextDecoder().decode(w.uploaded[0].slice(0, 4)), "OggS");
});

it("darija and Arabic are answered in Standard Arabic, French in French", async () => {
  const w = new World();
  await w.speak("Taxi 50 MAD", "darija", TAXI);
  assertStringIncludes(w.said[0], "50 درهم");
  await w.speak("Oui", "darija");
  assertEquals(w.expenses[0].status, "needs_review");
  assertStringIncludes(w.said[1], "موافقة");
  await w.speak("Taxi 50 MAD", "ar", TAXI);
  assertStringIncludes(w.said[2], "هل هذا صحيح؟");
  assertStringIncludes(w.prompts[1], "Modern Standard Arabic (الفصحى)");
  await w.speak("Taxi 50 MAD", "fr", TAXI);
  assertStringIncludes(w.said[3], "C’est bien ça");
});

it("a French vocal with a mislabeled language and a corrected amount stays French", async () => {
  const w = new World();
  const message = "Le supplément pour 10 dirhams à Majane. " +
    "Non non désolé, ce n'est pas pour 10 dirhams mais plutôt pour 30 dirhams.";
  w.heard = { text: message, language: "ar", original_excerpt: message };
  w.agent = {
    intent: "new",
    supplier: "Le supplément pour",
    amount_mad: 10,
    reason: message,
  };
  await w.run({ type: "audio", audio: { id: "m1" } });
  assertEquals(w.expenses.length, 1);
  assertEquals(w.expenses[0].amount_cents, 3000);
  assertEquals(w.expenses[0].supplier_name, "");
  assertEquals(w.expenses[0].reason, "");
  assertEquals(w.expenses[0].transcript, message);
  assertStringIncludes(w.said[0], "30 dirhams");
  assertEquals(w.texts, []);
});

it("uses the purchase as the reason and leaves the unknown supplier empty", async () => {
  const w = new World();
  const message = "J’ai payé 30 dirhams de supplément parce que mon bagage " +
    "dépassait le poids autorisé.";
  await w.speak(message, "fr", {
    intent: "new",
    amount_mad: 30,
    supplier: "Supplément bagage",
    reason: "Supplément bagage",
  });
  assertEquals(w.expenses[0].supplier_name, "");
  assertEquals(w.expenses[0].reason, "Supplément bagage");
  assertEquals(w.expenses[0].transcript, message);
  assertStringIncludes(w.said[0], "Supplément bagage");
});

it("keeps the supplier and the purpose separate when a vocal is clarified", async () => {
  const w = new World();
  await w.speak("J’ai payé un supplément de 30 dirhams", "fr", {
    intent: "new",
    amount_mad: 30,
    supplier: "Supplément",
    clarification: {
      field: "supplier",
      text: "À quoi correspond ce supplément ?",
    },
  });
  assertEquals(w.expenses[0].supplier_name, "");
  assertStringIncludes(w.said[0], "À quoi correspond ce supplément ?");
  assertStringIncludes(w.said[0], "30 dirhams");
  await w.type("Pour le bagage", {
    intent: "update",
    supplier: "Supplément bagage",
    reason: "Supplément bagage",
  });
  assertStringIncludes(w.prompts[1], "J’ai payé un supplément");
  assertEquals(w.expenses.length, 1);
  assertEquals(w.expenses[0].supplier_name, "");
  assertEquals(w.expenses[0].reason, "Supplément bagage");
  assertEquals(w.expenses[0].amount_cents, 3000);
});

it("keeps the server question when the model asks for the wrong field", async () => {
  const w = new World();
  await w.speak("J’ai payé un supplément de 30 dirhams", "fr", {
    intent: "new",
    amount_mad: 30,
    clarification: { field: "amount", text: "Combien avez-vous payé ?" },
  });
  assertStringIncludes(
    w.said[0],
    "Quel fournisseur ou prestataire avez-vous payé ?",
  );
  assert(!w.said[0].includes("Combien"));
  assertStringIncludes(w.last, "• Fournisseur : Non spécifié");
  assertStringIncludes(w.last, "• Catégorie : À compléter");
  assertStringIncludes(w.last, "depuis l’accueil de REMBO");
});

it("labels Autre as a category in both text and speech", async () => {
  const w = new World();
  await w.speak("Bagagerie 30 dirhams", "fr", {
    intent: "new",
    supplier: "Bagagerie",
    amount_mad: 30,
    category: "Autre",
  });
  assertStringIncludes(w.last, "• Catégorie : Autre");
  assertStringIncludes(w.said[0], "Catégorie : Autre");
});

it("a spoken correction changes the draft, then a spoken yes sends it", async () => {
  const w = new World();
  await w.speak("Taxi 50 MAD", "fr", TAXI);
  await w.speak("Non, c’était 60 MAD", "fr", {
    intent: "new",
    amount_mad: 90,
  });
  assertEquals(w.expenses.length, 1);
  assertEquals(w.expenses[0].amount_cents, 6000);
  assertEquals(w.expenses[0].supplier_name, "Taxi Atlas");
  assertEquals(w.prompts.length, 1);
  assertStringIncludes(w.said[1], "60 dirhams");
  await w.speak("Oui.", "fr");
  assertEquals(w.expenses[0].status, "needs_review");
});

it("a standalone correction without a draft does not create an expense", async () => {
  const w = new World();
  await w.type("C’était 60 DH", TAXI);
  assertEquals(w.expenses, []);
  assertEquals(w.prompts, []);
});

it("a long voice transcript reaches the agent with its final correction", async () => {
  const w = new World();
  const message = "Taxi 50 DH pour le client Marjane. " +
    "Le trajet était pour une réunion de travail. ".repeat(30) +
    "Finalement, le tarif était de 60 DH.";
  await w.speak(message, "fr", {
    ...TAXI,
    amount_mad: 60,
    project: "Client Marjane",
  });
  assertStringIncludes(w.prompts[0], message);
  assertEquals(w.expenses[0].amount_cents, 6000);
  assertEquals(w.expenses[0].project, "Client Marjane");
  assertEquals(w.notes.length, 1);
  assertEquals(w.texts, []);
});

it("an oversized voice transcript is rejected without creating a draft", async () => {
  const w = new World();
  await w.speak("Taxi 50 DH. ".repeat(1100), "fr", TAXI);
  assertEquals(w.prompts, []);
  assertEquals(w.expenses, []);
  assertStringIncludes(w.said[0], "trop long");
});

it("a darija correction updates just the amount, then a new expense stays separate", async () => {
  const w = new World();
  await w.type("Taxi 50 MAD", TAXI);
  await w.speak("كانت ٦٠٫٥٠ درهم", "darija");
  assertEquals(w.expenses[0].amount_cents, 6050);
  assertEquals(w.expenses[0].category, "Transport");
  await w.speak("وزيد قهوة بـ 30 درهم", "darija", {
    intent: "new",
    supplier: "Café",
    amount_mad: 30,
    category: "Repas",
  });
  assertEquals(w.expenses.map((expense) => expense.amount_cents), [6050, 3000]);
});

it("what is missing is asked, one question at a time", async () => {
  const w = new World();
  await w.speak("J’ai fait une dépense de 50 MAD", "fr", {
    intent: "new",
    amount_mad: 50,
  });
  assertStringIncludes(
    w.last,
    "Quel fournisseur ou prestataire avez-vous payé ?",
  );
  await w.speak("Taxi Atlas", "fr", {
    intent: "update",
    supplier: "Taxi Atlas",
  });
  assertStringIncludes(w.prompts[1], "• Montant : 50,00 MAD");
  assertStringIncludes(
    w.prompts[1],
    "Quel fournisseur ou prestataire avez-vous payé ?",
  );
  assertStringIncludes(w.last, "C’est du transport");
  await w.speak("Transport", "fr", { intent: "update", category: "transport" });
  assertStringIncludes(w.last, "oui");
  assertEquals(w.expenses.length, 1);
});

it("a yes before the draft is complete sends nothing", async () => {
  const w = new World();
  await w.speak("Un taxi", "fr", { ...TAXI, amount_mad: null });
  await w.speak("Oui", "fr");
  assertEquals(w.expenses[0].status, "draft");
  assertStringIncludes(w.last, "Combien");
});

it("an amount changed since it was read out is read out again", async () => {
  const w = new World();
  await w.type("Taxi 50 dh", TAXI);
  w.expenses[0].amount_cents = 90000;
  await w.type("oui");
  assertEquals(w.expenses[0].status, "draft");
  assertStringIncludes(w.last, "900,00 MAD");
  await w.type("oui");
  assertEquals(w.expenses[0].status, "needs_review");
});

it("a reply that did not leave cannot be agreed with", async () => {
  const w = new World();
  w.sends = false;
  await w.type("Taxi 50 dh", TAXI);
  w.sends = true;
  await w.type("oui");
  assertEquals(w.expenses[0].status, "draft");
});

it("a change of subject is followed", async () => {
  const w = new World();
  await w.speak("Taxi 50 MAD", "fr", TAXI);
  await w.speak("C’est quoi REMBO ?", "fr", {
    intent: "other",
    reply: "Je prépare vos notes de frais.",
  });
  assertStringIncludes(w.last, "Je prépare vos notes de frais.");
  assert(!w.last.includes("Taxi"));
  await w.speak("Dans ce cas, mets-le au client Atlas", "fr", {
    intent: "update",
    project: "Client Atlas",
    reply: "Merci pour la précision sur le client.",
  });
  assertStringIncludes(w.prompts[2], "Je prépare vos notes de frais.");
  assertStringIncludes(w.prompts[2], '"draft":"active"');
  assertStringIncludes(w.last, "Merci pour la précision sur le client.");
  assertEquals(w.expenses.length, 1);
  assertEquals(w.expenses[0].project, "Client Atlas");
  assertEquals(w.expenses[0].amount_cents, 5000);
  await w.speak("Déjeuner chez Marjane, 120 MAD", "fr", {
    intent: "new",
    supplier: "Marjane",
    amount_mad: 120,
    category: "Repas",
  });
  assertEquals(w.expenses.length, 2);
  assertStringIncludes(w.last, "reste en brouillon");
  await w.speak("Oui", "fr");
  assertEquals(w.expenses.map((e) => e.status), ["draft", "needs_review"]);
});

it("a figure the engine left out is not guessed", async () => {
  const w = new World();
  await w.type("Taxi pour 2 personnes", { ...TAXI, amount_mad: null });
  assertEquals(w.expenses[0].amount_cents, 0);
});

it("a spoken cancel deletes the draft, a no asks what to correct", async () => {
  const w = new World();
  await w.speak("Taxi 50 MAD", "fr", TAXI);
  await w.speak("Non", "fr");
  assertStringIncludes(w.last, "corriger");
  assertEquals(w.expenses.length, 1);
  await w.speak("Annule", "fr", { intent: "cancel" });
  assertEquals(w.expenses.length, 0);
});

it("without voice, the text is still sent; a typed message stays typed", async () => {
  const w = new World();
  w.speech = false;
  await w.speak("Taxi 50 MAD", "fr", TAXI);
  assertStringIncludes(w.last, "Taxi");
  assertEquals(w.notes, []);
  w.speech = true;
  await w.type("oui");
  assertEquals(w.said, []);
});

it("an engine down: the rules follow, the person is told", async () => {
  const w = new World();
  await w.speak("J’ai pris un grand taxi vers Rabat hier 50 MAD", "fr");
  assertEquals(w.expenses[0].supplier_name, "");
  assertStringIncludes(w.last, "• Fournisseur : Non spécifié");
  const deaf = new World();
  await deaf.run({ type: "audio", audio: { id: "m1" } });
  assertEquals(deaf.expenses, []);
  assertStringIncludes(deaf.last, "répéter");
});

it("without an engine, a greeting does not create an empty draft", async () => {
  const w = new World();
  w.receiptEngine = false;
  await w.type("Bonjour");
  assertEquals(w.expenses, []);
  assertEquals(w.turns.filter((turn) => turn.author === "rembo").length, 1);
});

it("past the daily allowance, a note is not read", async () => {
  const w = new World();
  w.quota = false;
  await w.speak("Taxi 50 MAD", "fr", TAXI);
  assertEquals(w.expenses, []);
  assertStringIncludes(w.last, "limite");
});

it("only a clear agreement is a yes", () => {
  const yes =
    "oui|Oui.|oui, c'est bon|C’est bon|d'accord|ok merci|wakha|ah|نعم|واخا";
  for (const t of yes.split("|")) assert(isYes(t), t);
  const other = "oui mais 50|ah bon|ah la|non|pas d'accord|bon|merci|oui 60|";
  for (const t of other.split("|")) assert(!isYes(t), t);
  assert(isNo("Non."));
  assert(!isNo("non c'est 50"));
  assert(!isNo(""));
});

it("a sentence is never a title", () => {
  assertEquals(asTitle("Taxi"), "Taxi");
  assertEquals(
    asTitle("j’ai pris un taxi ce matin pour aller chez le client"),
    null,
  );
  assertEquals(
    parseMessage("Ce matin je suis allé au restaurant avec un client").supplier,
    "Restaurant",
  );
});

it("the engine's own words never state a figure or an action", () => {
  assertEquals(safeReply("Bonjour !"), "Bonjour !");
  assertEquals(safeReply("Vous avez payé 50 dirhams."), null);
  assertEquals(safeReply("Votre dépense est validée."), null);
  assertEquals(safeReply("تم تسجيل المصروف"), null);
});

it("French WhatsApp summary keeps the exact layout, saves yesterday and confirms", async () => {
  const w = new World();
  w.agent = {
    intent: "new",
    language: "fr",
    supplier: "Afriquia",
    amount_mad: 125.5,
    category: "Transport",
    project: "Atlas",
    reason: "Carburant acheté hier",
    expense_date: "2026-11-04",
  };
  await w.run({
    type: "text",
    timestamp: String(Date.parse("2026-11-06T23:30:00Z") / 1000),
    text: {
      body:
        "Hier, j’ai payé 125,50 DHS chez Afriquia pour du carburant pour le projet Atlas.",
    },
  });
  assertStringIncludes(w.systems[0], "Date actuelle : 2026-11-07 (samedi)");
  assertEquals(w.expenses[0].expense_date, "2026-11-06");
  assertEquals(
    w.last,
    [
      "• Fournisseur : Afriquia",
      "• Montant : 125,50 MAD",
      "• Catégorie : Transport",
      "• Projet ou client : Atlas",
      "• Motif : Carburant acheté hier (06/11/2026)",
      "C’est bien ça ? Répondez « oui » pour confirmer, ou dites ce qu’il faut corriger.",
    ].join("\n"),
  );
  await w.type("Oui");
  assertEquals(w.expenses[0].status, "needs_review");
});

it("Arabic WhatsApp summary separates the stamp from its supplier", async () => {
  const w = new World();
  w.agent = {
    intent: "new",
    language: "ar",
    supplier: "ألفاب",
    amount_mad: "٢٠",
    category: "Autre",
    reason: "شراء طابع جبائي لملف إداري منذ يومين",
  };
  await w.run({
    type: "text",
    timestamp: String(Date.parse("2026-11-06T12:00:00Z") / 1000),
    text: {
      body: "منذ يومين اشتريت طابعًا جبائيًا من ألفاب بـ ٢٠ درهم لملف إداري.",
    },
  });
  assertEquals(w.expenses[0].expense_date, "2026-11-04");
  assertEquals(
    w.last,
    [
      "• المورد: ألفاب",
      "• المبلغ: 20,00 MAD",
      "• الفئة: أخرى",
      "• المشروع أو العميل: غير محدد",
      "• السبب: شراء طابع جبائي لملف إداري منذ يومين (04/11/2026)",
      "هل هذا صحيح؟ قل «نعم» للتأكيد، أو قل ما يجب تصحيحه.",
    ].join("\n"),
  );
  await w.type("نعم");
  assertEquals(w.expenses[0].status, "needs_review");
});

it("Latin-script Darija produces standard Arabic and waits for a supplier", async () => {
  const w = new World();
  await w.type(
    "Lbare7 chrit un timbre pour envoyer un courrier, khllest 10 dh.",
    {
      intent: "new",
      language: "darija",
      supplier: "شراء طابع",
      amount_mad: 10,
      category: "Autre",
      reason: "شراء طابع بريدي لإرسال رسالة أمس",
      clarification: {
        field: "supplier",
        text: "من أي جهة اشتريت الطابع البريدي؟",
      },
    },
  );
  assertEquals(w.expenses[0].supplier_name, "");
  assertStringIncludes(w.last, "• المورد: غير محدد");
  assertStringIncludes(w.last, "من أي جهة اشتريت الطابع البريدي؟");
  await w.type("نعم");
  assertEquals(w.expenses[0].status, "draft");
  w.agent = {
    intent: "update",
    expense_date: "2026-11-03",
    language: "darija",
  };
  await w.run({
    type: "text",
    timestamp: String(Date.parse("2026-11-08T12:00:00Z") / 1000),
    text: { body: "Sme7 li, c’était il y a deux jours." },
  });
  assertEquals(w.expenses[0].expense_date, "2026-11-06");
  assertStringIncludes(w.last, "(06/11/2026)");
  assert(!w.last.includes("أمس"));
  assertEquals((w.last.match(/\(\d{2}\/\d{2}\/\d{4}\)/g) ?? []).length, 1);
});
