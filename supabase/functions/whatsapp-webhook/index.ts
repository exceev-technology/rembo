// WhatsApp → REMBO. Receives the messages of the WhatsApp Cloud API and
// turns them into draft expenses of the person who linked that number.
//
//   « LIER 123456 »                            → links the sender's number to
//                                                the account that asked for
//                                                that code in the app
//   text   « Taxi, 45 dirhams, client Atlas »  → draft, summary sent back
//   « il manque le client Marjane »            → that draft is completed
//   « annule »                                 → that draft is deleted
//                                                (the conversation agent
//                                                reads each message with the
//                                                day's turns: conversation.ts)
//   « oui »                                    → latest draft is submitted
//   voice note                                 → stored and transcribed
//                                                (Gemini), then read as text
//   photo                                      → stored as the receipt and
//                                                read by the receipt engine
//
// Nothing is submitted until the person says « oui » (or confirms in the
// app); the control is the same as in the app (control_expense).
//
// Secrets (supabase secrets set …):
//   WHATSAPP_VERIFY_TOKEN     free text, also typed in the Meta console
//   WHATSAPP_APP_SECRET       Meta app secret, checks each request's signature
//   WHATSAPP_TOKEN            access token used to answer and fetch media
//   WHATSAPP_PHONE_NUMBER_ID  id of the REMBO WhatsApp number
//   TRANSCRIBE_API_URL, TRANSCRIBE_MODEL, TRANSCRIBE_API_KEY
//                             speech-to-text engine: Gemini's own API
//                             (…/v1beta) or any OpenAI audio/transcriptions
//                             server (Whisper). An engine outside the
//                             company needs TRANSCRIBE_SHARED_ENGINE=
//                             fictitious-data-only (see _shared/engines.ts).
//   RECEIPT_API_URL, RECEIPT_MODEL, …  the receipt engine of read-receipt,
//                             used for photos (see supabase/README.md)
// Deploy: supabase functions deploy whatsapp-webhook --no-verify-jwt

import { createClient, type SupabaseClient } from "jsr:@supabase/supabase-js@2";
import { encodeBase64 } from "jsr:@std/encoding@1/base64";
import {
  engine,
  patiently,
  readPicture,
  transcribeAudio,
} from "../_shared/engines.ts";
import {
  applyUpdate,
  type Draft,
  followUpByRules,
  type Turn,
  understand,
  type Understanding,
} from "./conversation.ts";

const env = (name: string) => Deno.env.get(name) ?? "";
// Meta Graph API; WHATSAPP_GRAPH_URL points elsewhere only for local tests
// (tool/whatsapp/simulate.py serves a fake one).
const GRAPH = env("WHATSAPP_GRAPH_URL") || "https://graph.facebook.com/v21.0";
const BUCKET = "receipts";

// Opened on the first message, so that tests can import this file without
// a database (and without its background timers).
let client: SupabaseClient | null = null;
const db = () =>
  client ??= createClient(
    env("SUPABASE_URL"),
    env("SUPABASE_SERVICE_ROLE_KEY"),
    {
      auth: { persistSession: false },
    },
  );

// --- Understanding a message ------------------------------------------------

const CATEGORIES: [string, RegExp][] = [
  [
    "Transport",
    /taxi|train|bus|tram|carburant|essence|gasoil|p[ée]age|parking|طاكسي|طاكسى/i,
  ],
  ["Repas", /d[ée]jeuner|d[îi]ner|restaurant|resto|caf[ée]|repas|sandwich/i],
  ["Hébergement", /h[ôo]tel|nuit[ée]e?|riad/i],
  ["Fournitures", /fourniture|papier|cartouche|stylo|bureau/i],
];

export type Parsed = {
  supplier: string;
  amountCents: number;
  category: string;
  project: string;
  reason: string;
};

/** An amount as people type it: 45, 45.5, 45,50. */
const NUMBER = String.raw`(\d{1,7})(?:[.,](\d{1,2}))?`;

/** Reads what it can from a short sentence; missing parts stay empty. */
export function parseMessage(text: string): Parsed {
  const clean = text.trim().replace(/\s+/g, " ");
  // The number written with a currency is the amount (« 2 taxis, 45 dh »
  // costs 45); without one, the first number.
  const amount = clean.match(
    new RegExp(`${NUMBER}\\s*(?:dhs?|dirhams?|mad|درهم)(?![a-z])`, "i"),
  ) ??
    clean.match(new RegExp(NUMBER));
  const amountCents = amount
    ? parseInt(amount[1], 10) * 100 +
      parseInt((amount[2] ?? "0").padEnd(2, "0"), 10)
    : 0;
  const category = CATEGORIES.find(([, re]) => re.test(clean))?.[0] ?? "";
  const project = clean.match(/\b(client|projet)\s+([^,.;]+)/i);
  const supplier = clean.split(/[,.;]/)[0].replace(/\d.*$/, "").trim();
  return {
    supplier: supplier.slice(0, 80),
    amountCents,
    category,
    project: project
      ? `${cap(project[1])} ${project[2].trim()}`.slice(0, 80)
      : "",
    reason: clean.slice(0, 200),
  };
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
const isYes = (t: string) =>
  /^\s*(oui|ok|d'accord|wah|ah|iyeh|نعم|واه)\s*[.!]?\s*$/i.test(t);
const linkCode = (t: string) => /^\s*lier\s+(\d{6})\s*$/i.exec(t)?.[1] ?? null;
const mad = (cents: number) =>
  `${Math.floor(cents / 100)},${String(cents % 100).padStart(2, "0")} MAD`;

/** Today in Morocco, as YYYY-MM-DD. */
const today = () =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Casablanca" }).format(
    new Date(),
  );

// --- WhatsApp Cloud API -----------------------------------------------------

// Côte d'Ivoire went from 8 to 10 digits in 2021: an operator prefix was
// put before the old number. WhatsApp accounts created before still send
// their old form (225 + 8 digits), while the test number's list of allowed
// recipients holds the new one. The prefix follows from the first two old
// digits (ARTCI numbering plan); null when the number is not such a one.
const CI_PREFIX: [string, RegExp][] = [
  ["07", /^(0[789]|[4-8][789]|9[78])/], // Orange
  ["05", /^(0[456]|[4-9][456])/], // MTN
  ["01", /^(0[123]|[457][0-3])/], // Moov
];

export function ivorianTenDigits(waId: string): string | null {
  const old = /^225(\d{8})$/.exec(waId)?.[1];
  if (!old) return null;
  const prefix = CI_PREFIX.find(([, re]) => re.test(old))?.[0];
  return prefix ? `225${prefix}${old}` : null;
}

async function send(to: string, body: string) {
  return await fetch(
    `${GRAPH}/${env("WHATSAPP_PHONE_NUMBER_ID")}/messages`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env("WHATSAPP_TOKEN")}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to,
        type: "text",
        text: { body },
      }),
    },
  );
}

// Best effort: a reply that cannot be sent is logged and never fails the
// handling, whose writes in the database are already done.
async function reply(to: string, body: string) {
  try {
    let res = await send(to, body);
    if (!res.ok) {
      const error = await res.text();
      // 131030 (recipient not allowed) only happens while the number is in
      // test mode: an Ivorian number allowed in its 10-digit form is tried
      // once more in that form.
      const tenDigits = error.includes("131030") ? ivorianTenDigits(to) : null;
      if (!tenDigits) {
        console.error("reply failed", res.status, error);
        return;
      }
      res = await send(tenDigits, body);
      if (!res.ok) {
        console.error("reply failed", res.status, await res.text());
      }
    }
  } catch (e) {
    console.error("reply failed", e);
  }
}

async function downloadMedia(
  id: string,
): Promise<{ bytes: Uint8Array<ArrayBuffer>; type: string } | null> {
  const auth = { Authorization: `Bearer ${env("WHATSAPP_TOKEN")}` };
  const meta = await fetch(`${GRAPH}/${id}`, { headers: auth });
  if (!meta.ok) return null;
  const { url, mime_type } = await meta.json();
  const file = await fetch(url, { headers: auth });
  if (!file.ok) return null;
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length > 10 * 1024 * 1024) return null;
  return {
    bytes,
    type: String(mime_type ?? "application/octet-stream").split(";")[0],
  };
}

async function transcribe(audio: Uint8Array, type: string): Promise<string> {
  const e = engine("TRANSCRIBE");
  if (!e) return "";
  // Every engine busy: the note is kept, the person types or says it again.
  return await patiently(e, (x) => transcribeAudio(x, audio, type))
    .catch((error) => {
      console.error("transcription failed", error);
      return "";
    });
}

/** What the receipt engine reads on a photo, as a draft; null when there
 * is no engine or nothing could be read. */
async function readPhoto(bytes: Uint8Array, type: string) {
  const e = engine("RECEIPT");
  if (!e || !/^image\/(jpeg|png|webp)$/.test(type)) return null;
  try {
    const r = await patiently(
      e,
      (x) => readPicture(x, encodeBase64(bytes), type),
    );
    return r.unreadable ? null : r;
  } catch (err) {
    console.error("photo reading", err);
    return null;
  }
}

/** A photo's reading merged with what the caption says. */
export function fromReading(
  reading: {
    supplier?: string | null;
    supplier_ice?: string | null;
    date?: string | null;
    amount_cents?: number | null;
    vat_cents?: number | null;
    vat_rate?: number | null;
    currency?: string | null;
  },
  caption: string,
): { parsed: Parsed; extra: Record<string, unknown> } {
  const fromCaption = parseMessage(caption);
  const supplier = reading.supplier || fromCaption.supplier;
  const parsed: Parsed = {
    supplier,
    amountCents: reading.currency && reading.currency !== "MAD"
      ? fromCaption.amountCents
      : reading.amount_cents ?? fromCaption.amountCents,
    category: fromCaption.category || parseMessage(supplier).category,
    project: fromCaption.project,
    reason: caption.trim() ? fromCaption.reason : `Reçu ${supplier}`.trim(),
  };
  const extra: Record<string, unknown> = {
    supplier_ice: reading.supplier_ice ?? "",
    vat_cents: reading.vat_cents ?? 0,
    vat_rate: reading.vat_rate ?? null,
    currency: reading.currency ?? "MAD",
  };
  if (reading.date) extra.expense_date = reading.date;
  if (reading.currency && reading.currency !== "MAD") {
    extra.foreign_amount_cents = reading.amount_cents ?? null;
  }
  return { parsed, extra };
}

export async function validSignature(
  raw: string,
  header: string | null,
): Promise<boolean> {
  const secret = env("WHATSAPP_APP_SECRET");
  if (!secret || !header?.startsWith("sha256=")) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(raw)),
  );
  const expected = Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join(
    "",
  );
  const given = header.slice(7);
  if (given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= expected.charCodeAt(i) ^ given.charCodeAt(i);
  }
  return diff === 0;
}

// --- Handling one message ---------------------------------------------------

// `declares`: false for a manager of a company where managers only decide.
type Owner = { profile_id: string; company_id: string; declares: boolean };

// A database failure is thrown, never read as « no account »: the person
// would be told their number is not linked when it is.
async function ownerOf(phone: string): Promise<Owner | null> {
  const { data: link, error: linkError } = await db().from("whatsapp_links")
    .select("profile_id").eq("phone", phone).maybeSingle();
  if (linkError) throw linkError;
  if (!link) return null;
  const { data: member, error: memberError } = await db().from("memberships")
    .select("company_id").eq("profile_id", link.profile_id).maybeSingle();
  if (memberError) throw memberError;
  if (!member) return null;
  const { data: declares, error: declaresError } = await db().rpc(
    "can_declare",
    { p_profile: link.profile_id },
  );
  if (declaresError) throw declaresError;
  return {
    profile_id: link.profile_id,
    company_id: member.company_id,
    declares: declares === true,
  };
}

// --- The conversation -------------------------------------------------------

/** The day's turns with this person, oldest first. */
async function history(owner: Owner): Promise<Turn[]> {
  const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const { data, error } = await db().from("whatsapp_turns")
    .select("author, body").eq("profile_id", owner.profile_id)
    .gte("created_at", since).order("created_at", { ascending: false })
    .limit(12);
  if (error) {
    console.error("history", error.message);
    return [];
  }
  return (data ?? []).reverse() as Turn[];
}

/** Best effort: a turn that cannot be kept never fails the handling. */
async function remember(
  owner: Owner,
  author: Turn["author"],
  body: string,
  expenseId: string | null = null,
) {
  if (!body.trim()) return;
  const { error } = await db().from("whatsapp_turns").insert({
    profile_id: owner.profile_id,
    author,
    body: body.slice(0, 2000),
    expense_id: expenseId,
  });
  if (error) console.error("turn not kept", error.message);
}

/** Replies and keeps the reply in the conversation. */
async function answerTo(
  owner: Owner,
  to: string,
  body: string,
  expenseId: string | null = null,
) {
  await reply(to, body);
  await remember(owner, "rembo", body, expenseId);
}

/** The person's WhatsApp draft of the last 24 hours, if any. */
async function lastDraft(owner: Owner): Promise<Draft | null> {
  const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const { data, error } = await db().from("expenses")
    .select("id, supplier_name, amount_cents, category, project, reason")
    .eq("employee_id", owner.profile_id).eq("source", "whatsapp")
    .eq("status", "draft").gte("created_at", since)
    .order("created_at", { ascending: false }).limit(1).maybeSingle();
  if (error) throw error;
  return data
    ? {
      id: data.id,
      supplier: data.supplier_name ?? "",
      amountCents: data.amount_cents ?? 0,
      category: data.category ?? "",
      project: data.project ?? "",
      reason: data.reason ?? "",
    }
    : null;
}

const CONFIRM_HINT =
  "Répondez « oui » pour confirmer, ou complétez dans l’application.";

async function createDraft(
  owner: Owner,
  p: Parsed,
  extra: Record<string, unknown>,
) {
  const { data, error } = await db().from("expenses").insert({
    company_id: owner.company_id,
    employee_id: owner.profile_id,
    supplier_name: p.supplier,
    expense_date: today(),
    amount_cents: p.amountCents,
    category: p.category,
    project: p.project,
    reason: p.reason,
    source: "whatsapp",
    ...extra,
  }).select("id").single();
  if (error) throw error;
  return data.id as string;
}

const summary = (p: Parsed) =>
  [
    p.supplier || "Dépense",
    p.amountCents > 0 ? mad(p.amountCents) : "montant à préciser",
    p.category || "catégorie à préciser",
    p.project,
  ].filter(Boolean).join(" · ");

// deno-lint-ignore no-explicit-any
async function handle(message: any) {
  // First writer wins: a message delivered twice is handled once. Only a
  // duplicate id (23505) means « already seen »; any other error is thrown.
  const { error: seen } = await db().from("whatsapp_messages").insert({
    id: message.id,
  });
  if (seen?.code === "23505") return;
  if (seen) throw seen;
  const state: Handling = { wrote: false };
  try {
    await answer(message, state);
  } catch (e) {
    // Forgotten only when nothing was written, so that the next delivery
    // retries it. Once an expense is created or submitted, handling the
    // message again would create or submit a second one.
    if (!state.wrote) {
      await db().from("whatsapp_messages").delete().eq("id", message.id);
    }
    throw e;
  }
}

/** Set once the handling of a message has written an expense. */
type Handling = { wrote: boolean };

// deno-lint-ignore no-explicit-any
async function answer(message: any, state: Handling) {
  const from = `+${message.from}`;
  // A number not linked yet may send its code: checked before the owner.
  const code = message.type === "text"
    ? linkCode(String(message.text?.body ?? ""))
    : null;
  if (code) return linkNumber(from, code, message.from, state);
  const owner = await ownerOf(from);
  if (!owner) {
    await reply(
      message.from,
      "Ce numéro n’est relié à aucun compte REMBO. Ouvrez l’application → Profil → WhatsApp " +
        "pour obtenir un code, puis envoyez « LIER » suivi du code.",
    );
    return;
  }
  await db().from("whatsapp_messages").update({ profile_id: owner.profile_id })
    .eq("id", message.id);
  if (!owner.declares) {
    await reply(
      message.from,
      "Dans votre entreprise, les responsables ne déclarent pas de dépenses dans REMBO.",
    );
    return;
  }

  if (message.type === "text") {
    const text = String(message.text?.body ?? "");
    const turns = await history(owner);
    await remember(owner, "person", text);
    if (isYes(text)) return confirmLatest(owner, message.from, state);
    const draft = await lastDraft(owner);
    const read = parseMessage(text);
    const agent = engine("RECEIPT");
    const understood: Understanding =
      (agent ? await understand(agent, turns, draft, text) : null) ??
        followUpByRules(text, draft, read) ??
        { intent: "new", fields: null };

    if (understood.intent === "update" && draft) {
      const updated = applyUpdate(draft, understood.fields);
      const { error } = await db().from("expenses").update({
        supplier_name: updated.supplier,
        amount_cents: updated.amountCents,
        category: updated.category,
        project: updated.project,
        reason: updated.reason,
      }).eq("id", draft.id).eq("status", "draft");
      if (error) throw error;
      state.wrote = true;
      await answerTo(
        owner,
        message.from,
        `C’est noté : ${summary(updated)}\n${CONFIRM_HINT}`,
        draft.id,
      );
      return;
    }
    if (understood.intent === "cancel" && draft) {
      const { error } = await db().from("expenses").delete()
        .eq("id", draft.id).eq("status", "draft");
      if (error) throw error;
      state.wrote = true;
      await answerTo(
        owner,
        message.from,
        `Dépense annulée : ${summary(draft)}.`,
      );
      return;
    }
    if (understood.intent === "other") {
      await answerTo(
        owner,
        message.from,
        "Je n’ai pas trouvé de dépense dans ce message. Envoyez par exemple « Taxi 45 DH, client Atlas », une note vocale ou la photo d’un ticket.",
      );
      return;
    }
    const f = "fields" in understood ? understood.fields : null;
    const parsed: Parsed = {
      supplier: f?.supplier ?? read.supplier,
      amountCents: f?.amountCents ?? read.amountCents,
      category: f?.category ?? read.category,
      project: f?.project ?? read.project,
      reason: f?.reason ?? read.reason,
    };
    const id = await createDraft(owner, parsed, {
      transcript: text.slice(0, 500),
    });
    state.wrote = true;
    await answerTo(
      owner,
      message.from,
      `${summary(parsed)}\n${CONFIRM_HINT}`,
      id,
    );
    return;
  }

  if (message.type === "audio" || message.type === "image") {
    const mediaId = message[message.type]?.id;
    const media = mediaId ? await downloadMedia(mediaId) : null;
    if (!media) {
      await reply(
        message.from,
        "Le fichier n’a pas pu être récupéré. Réessayez.",
      );
      return;
    }
    const voice = message.type === "audio";
    const caption = String(message.image?.caption ?? "");
    const text = voice ? await transcribe(media.bytes, media.type) : "";
    const reading = voice ? null : await readPhoto(media.bytes, media.type);
    await remember(
      owner,
      "person",
      voice ? `(note vocale) ${text}` : `(photo d’un ticket) ${caption}`,
    );
    const { parsed, extra } = reading
      ? fromReading(reading, caption)
      : { parsed: parseMessage(text || caption), extra: {} };
    const id = await createDraft(owner, parsed, {
      transcript: text || caption || null,
      ...extra,
    });
    state.wrote = true;
    const path = `${owner.profile_id}/${id}${voice ? "-voice" : ""}`;
    // The draft exists from here on: a file that cannot be kept (refused
    // type, storage down) is said to the person instead of being dropped.
    const upload = await db().storage.from(BUCKET).upload(path, media.bytes, {
      contentType: media.type,
      upsert: true,
    });
    const link = upload.error ? null : await db().from("expenses")
      .update(voice ? { voice_path: path } : { receipt_path: path })
      .eq("id", id);
    const failure = upload.error ?? link?.error;
    if (failure) {
      console.error("media not stored", message.id, failure.message);
      await reply(
        message.from,
        "La dépense est créée, mais le fichier n’a pas pu être enregistré. Ajoutez-le dans l’application.",
      );
      return;
    }
    await answerTo(
      owner,
      message.from,
      text || reading
        ? `${voice ? `« ${text} »\n` : "Ticket lu : "}${summary(parsed)}\n` +
          "Répondez « oui » pour confirmer, ou complétez dans l’application."
        : voice
        ? "Message vocal reçu. Ouvrez REMBO pour compléter et confirmer la dépense."
        : "Ticket reçu. Ouvrez REMBO pour compléter et confirmer la dépense.",
    );
    return;
  }

  await answerTo(
    owner,
    message.from,
    "Envoyez un message, une note vocale ou la photo d’un ticket.",
  );
}

const LINK_REPLIES: Record<string, string> = {
  linked:
    "Numéro relié à votre compte REMBO. Vous pouvez envoyer vos dépenses ici.",
  expired:
    "Ce code a expiré. Demandez un nouveau code dans l’application → Profil → WhatsApp.",
  invalid:
    "Code inconnu. Vérifiez-le, ou demandez un nouveau code dans l’application → Profil → WhatsApp.",
  too_many: "Trop d’essais depuis ce numéro. Réessayez dans une heure.",
};

// The server checks the code and links the number it came from: the person
// proves they hold the number, nobody can link someone else's.
async function linkNumber(
  phone: string,
  code: string,
  to: string,
  state: Handling,
) {
  const { data, error } = await db().rpc("claim_whatsapp_link", {
    p_phone: phone,
    p_code: code,
  });
  if (error) throw error;
  // The code is used up (or the attempt counted): never claim it twice.
  state.wrote = true;
  await reply(to, LINK_REPLIES[String(data)] ?? LINK_REPLIES.invalid);
}

async function confirmLatest(owner: Owner, to: string, state: Handling) {
  const { data: draft, error: draftError } = await db().from("expenses").select(
    "id",
  )
    .eq("employee_id", owner.profile_id).eq("source", "whatsapp").eq(
      "status",
      "draft",
    )
    .order("created_at", { ascending: false }).limit(1).maybeSingle();
  if (draftError) throw draftError;
  if (!draft) {
    await answerTo(owner, to, "Aucune dépense en attente de confirmation.");
    return;
  }
  // Same control as in the app; the server decides the outcome.
  const { data, error } = await db().rpc("control_expense", {
    p_id: draft.id,
    p_actor: owner.profile_id,
  });
  if (error) {
    await answerTo(
      owner,
      to,
      `${error.message}\nComplétez la dépense dans l’application.`,
    );
    return;
  }
  state.wrote = true;
  await answerTo(
    owner,
    to,
    data.status === "approved"
      ? `Dépense validée : ${mad(data.amount_cents)}.`
      : (data.flags ?? []).length === 0
      ? "Dépense conforme, en attente de validation par votre responsable."
      : "Dépense transmise à votre responsable pour décision.",
  );
}

// --- HTTP -------------------------------------------------------------------

if (import.meta.main) {
  Deno.serve(async (req) => {
    const url = new URL(req.url);
    if (req.method === "GET") {
      // Subscription check made once by Meta.
      const ok = url.searchParams.get("hub.mode") === "subscribe" &&
        env("WHATSAPP_VERIFY_TOKEN") !== "" &&
        url.searchParams.get("hub.verify_token") ===
          env("WHATSAPP_VERIFY_TOKEN");
      return ok
        ? new Response(url.searchParams.get("hub.challenge") ?? "")
        : new Response("forbidden", { status: 403 });
    }
    if (req.method !== "POST") {
      return new Response("method not allowed", { status: 405 });
    }

    const raw = await req.text();
    if (!(await validSignature(raw, req.headers.get("x-hub-signature-256")))) {
      return new Response("bad signature", { status: 401 });
    }
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch (e) {
      // Sending it again would not make it readable: no retry.
      console.error("webhook payload", e);
      return new Response("ok");
    }
    // One message that fails does not stop the others. Meta then delivers
    // the payload again: the messages already handled are skipped (see
    // handle) and the failed one is tried again.
    let failed = false;
    for (const entry of payload.entry ?? []) {
      for (const change of entry.changes ?? []) {
        // Meta accepts a reply, then reports here when it could not deliver
        // it: without this line the failure is invisible.
        for (const status of change.value?.statuses ?? []) {
          if (status?.status === "failed") {
            console.error(
              "reply not delivered",
              JSON.stringify(status.errors ?? []),
            );
          }
        }
        for (const message of change.value?.messages ?? []) {
          try {
            await handle(message);
          } catch (e) {
            console.error("webhook error", message?.id, e);
            failed = true;
          }
        }
      }
    }
    return failed ? new Response("retry", { status: 500 }) : new Response("ok");
  });
}
