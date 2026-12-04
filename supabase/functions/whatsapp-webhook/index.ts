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
//                                                (Gemini), then handled as a
//                                                text; answered by a voice
//                                                note too, in French or
//                                                Arabic (SPEECH_MODEL)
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
//   SPEECH_MODEL              Gemini model that says the replies, with the
//                             key and URL of TRANSCRIBE_*; none: text only.
//                             SPEECH_FALLBACK_MODEL, SPEECH_VOICE: optional
//   RECEIPT_DAILY_LIMIT       photos and voice notes read per person and day
//   RECEIPT_API_URL, RECEIPT_MODEL, …  the receipt engine of read-receipt,
//                             used for photos (see supabase/README.md)
// Deploy: supabase functions deploy whatsapp-webhook --no-verify-jwt

import { createClient, type SupabaseClient } from "jsr:@supabase/supabase-js@2";
import { encodeBase64 } from "jsr:@std/encoding@1/base64";
import {
  type Engine,
  engine,
  type Heard,
  isBusy,
  patiently,
  readPicture,
  transcribeAudio,
} from "../_shared/engines.ts";
import { moroccoDay, relativeExpenseDay } from "../_shared/morocco_calendar.ts";
import { say, speechEngine, toVoiceNote } from "../_shared/speech.ts";
import {
  applyUpdate,
  asTitle,
  correctedAmount,
  type Draft,
  followUpByRules,
  MAX_MESSAGE_LENGTH,
  type SourceLanguage,
  supplierName,
  type Turn,
  understand,
  type Understanding,
} from "./conversation.ts";
import {
  cancelled,
  isNo,
  isYes,
  type Lang,
  langOf,
  messageLang,
  missing,
  nextStep,
  phrase,
  same,
  type Say,
  summary,
  validated,
} from "./phrases.ts";

const env = (name: string) => Deno.env.get(name) ?? "";
const DAILY_LIMIT = Number(env("RECEIPT_DAILY_LIMIT")) || 40;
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

function knownPurchase(text: string): string {
  const match = CATEGORIES.map(([, pattern]) => text.match(pattern)?.[0])
    .find(Boolean);
  return match ? cap(match) : "";
}

/** An amount as people type it: 45, 45.5, 45,50. */
const NUMBER = String.raw`(\d{1,7})(?:[.,](\d{1,2}))?`;
const CURRENCY = String.raw`(?:dhs?|dirhams?|mad|درهم)(?![a-z])`;

function amountOf(match: RegExpMatchArray): number {
  return Number(match[1]) * 100 + Number((match[2] ?? "0").padEnd(2, "0"));
}

function finalAmountCorrection(text: string): number | null {
  const contrast = text.match(
    new RegExp(
      `(?:\\bmais\\s+plutôt|\\bmais\\s+en\\s+fait)\\s+(?:pour\\s+)?${NUMBER}\\s*${CURRENCY}\\s*[.!]?\\s*$`,
      "iu",
    ),
  );
  if (!contrast || contrast.index === undefined) return null;
  const before = text.slice(0, contrast.index);
  return new RegExp(`${NUMBER}\\s*${CURRENCY}`, "iu").test(before)
    ? amountOf(contrast)
    : null;
}

/** Reads what it can from a short sentence; missing parts stay empty. */
export function parseMessage(text: string): Parsed {
  const clean = text.trim().replace(/\s+/g, " ");
  // The number written with a currency is the amount (« 2 taxis, 45 dh »
  // costs 45); without one, the first number.
  const amount = clean.match(
    new RegExp(`${NUMBER}\\s*${CURRENCY}`, "i"),
  ) ??
    clean.match(new RegExp(NUMBER));
  const amountCents = finalAmountCorrection(clean) ??
    (amount ? amountOf(amount) : 0);
  const category = CATEGORIES.find(([, re]) => re.test(clean))?.[0] ?? "";
  const project = clean.match(/\b(client|projet)\s+([^,.;]+)/i);
  // A short title: the start of the message, or the word that says what
  // was bought (« Taxi ») when that start is a whole sentence.
  const start = clean.split(/[,.;]/)[0].replace(/\d.*$/, "").trim();
  const supplier = asTitle(start) ?? knownPurchase(clean);
  return {
    supplier: supplier.slice(0, 80),
    amountCents,
    category,
    project: project
      ? `${cap(project[1])} ${project[2].trim()}`.slice(0, 80)
      : "",
    reason: supplier,
  };
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
const linkCode = (t: string) => /^\s*lier\s+(\d{6})\s*$/i.exec(t)?.[1] ?? null;
function explicitSupplier(message: string) {
  const named = message.match(
    /(?:\bchez\s+|(?:^|\s)(?:عند|لدى)\s+)([^,.!?؛،]+?)(?=\s+(?:pour|hier|avant-hier|aujourd’hui|بـ)\s|\s+\d|[,!?؛،.]|$)/iu,
  )?.[1];
  return supplierName(named) ?? "";
}

const dateSuffix = /(?:^| )\(\d{2}\/\d{2}\/\d{4}\)$/;

function reasonWithDate(reason: string, date: string) {
  const label = date.split("-").reverse().join("/");
  const plain = reason.replace(dateSuffix, "").trim();
  return [plain, `(${label})`].filter(Boolean).join(" ");
}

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

async function post(to: string, content: Record<string, unknown>) {
  return await fetch(
    `${GRAPH}/${env("WHATSAPP_PHONE_NUMBER_ID")}/messages`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env("WHATSAPP_TOKEN")}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ messaging_product: "whatsapp", to, ...content }),
      signal: AbortSignal.timeout(15_000),
    },
  );
}

// Best effort: a reply that cannot be sent is logged and never fails the
// handling, whose writes in the database are already done.
async function deliver(to: string, content: Record<string, unknown>) {
  try {
    let res = await post(to, content);
    if (res.ok) return true;
    const error = await res.text();
    // 131030 (recipient not allowed) only happens while the number is in
    // test mode: an Ivorian number allowed in its 10-digit form is tried
    // once more in that form.
    const tenDigits = error.includes("131030") ? ivorianTenDigits(to) : null;
    if (!tenDigits) {
      console.error("reply failed", res.status, error);
      return false;
    }
    res = await post(tenDigits, content);
    if (!res.ok) console.error("reply failed", res.status, await res.text());
    return res.ok;
  } catch (e) {
    console.error("reply failed", e);
    return false;
  }
}

const reply = (to: string, body: string) =>
  deliver(to, { type: "text", text: { body } });

/** Sends a voice note when speech generation and Meta delivery succeed. */
async function speak(to: string, text: string): Promise<boolean> {
  const e = speechEngine();
  if (!e) return false;
  try {
    const pcm = await patiently(e, (x) => say(x, text), 800, 20_000);
    const note = await toVoiceNote(pcm);
    const form = new FormData();
    form.append("messaging_product", "whatsapp");
    form.append("type", "audio/ogg");
    form.append("file", new Blob([note], { type: "audio/ogg" }), "rembo.ogg");
    const res = await fetch(
      `${GRAPH}/${env("WHATSAPP_PHONE_NUMBER_ID")}/media`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${env("WHATSAPP_TOKEN")}` },
        body: form,
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (!res.ok) throw new Error(`media ${res.status} ${await res.text()}`);
    const { id } = await res.json();
    return await deliver(to, { type: "audio", audio: { id, voice: true } });
  } catch (error) {
    console.error("voice reply", error);
    return false;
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

async function transcribe(
  e: Engine,
  audio: Uint8Array,
  type: string,
): Promise<Heard & { busy: boolean }> {
  // Every engine busy: the person is asked to try again.
  try {
    const heard = await patiently(
      e,
      (x) => transcribeAudio(x, audio, type),
      1500,
      25_000,
    );
    return { ...heard, busy: false };
  } catch (error) {
    console.error("transcription failed", error);
    return { text: "", language: "fr", busy: isBusy(error) };
  }
}

/** Takes one reading of the person's daily allowance (the same as for the
 * receipts of the app): false when it is used up. */
async function allowed(owner: Owner, e: Engine) {
  const { data, error } = await db().rpc("take_receipt_reading_logged", {
    p_profile: owner.profile_id,
    p_limit: DAILY_LIMIT,
    p_host: e.host,
    p_model: e.model,
  });
  if (error) throw error;
  return data != null;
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
    .select("author, body, expense_id").eq("profile_id", owner.profile_id)
    .gte("created_at", since).order("created_at", { ascending: false })
    .limit(12);
  if (error) {
    console.error("history", error.message);
    return [];
  }
  return (data ?? []).reverse().map((t) => ({
    author: t.author,
    body: t.body,
    expenseId: t.expense_id,
  }));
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

/** Who is answered, how, and in which language. */
type Talk = { owner: Owner; to: string; lang: Lang; voice: boolean };

/** Replies, aloud too when the person spoke, and keeps the reply in the
 * conversation. A reply that did not leave is not tied to the draft: the
 * person cannot have agreed with what they never received. */
async function answerTo(t: Talk, s: Say, expenseId: string | null = null) {
  const voiced = t.voice && await speak(t.to, s.spoken);
  const sent = voiced || await reply(t.to, s.text);
  await remember(t.owner, "rembo", s.text, sent ? expenseId : null);
}

/** The person's WhatsApp draft of the last 24 hours, if any. */
async function lastDraft(owner: Owner): Promise<Draft | null> {
  const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const { data, error } = await db().from("expenses")
    .select(
      "id, supplier_name, amount_cents, category, project, reason, expense_date",
    )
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
      reason: data.expense_date && dateSuffix.test(data.reason ?? "")
        ? reasonWithDate(data.reason, data.expense_date)
        : data.reason ?? "",
      expenseDate: data.expense_date ?? undefined,
    }
    : null;
}

async function createDraft(
  owner: Owner,
  p: Parsed,
  extra: Record<string, unknown>,
) {
  const { data, error } = await db().from("expenses").insert({
    company_id: owner.company_id,
    employee_id: owner.profile_id,
    supplier_name: p.supplier,
    expense_date: moroccoDay(),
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

const asDraft = (id: string, p: Parsed): Draft => ({
  id,
  supplier: p.supplier,
  amountCents: p.amountCents,
  category: p.category,
  project: p.project,
  reason: p.reason,
});

/** First writer wins: a message delivered twice is handled once. Only a
 * duplicate id (23505) means « already seen »; any other error is thrown,
 * and Meta delivers the message again. */
// deno-lint-ignore no-explicit-any
async function claim(message: any): Promise<boolean> {
  const { error } = await db().from("whatsapp_messages").insert({
    id: message.id,
  });
  if (error?.code === "23505") return false;
  if (error) throw error;
  return true;
}

/** Handles a claimed message. Meta has already been answered, so it will
 * not deliver it again: the person is told when it fails. */
// deno-lint-ignore no-explicit-any
export async function handle(message: any) {
  try {
    await answer(message);
  } catch (e) {
    console.error("webhook error", message?.id, e);
    const fr = phrase("failed", "fr").text;
    const ar = phrase("failed", "ar").text;
    if (message.type !== "audio" || !await speak(message.from, `${fr} ${ar}`)) {
      await reply(message.from, `${fr}\n${ar}`);
    }
  }
}

// deno-lint-ignore no-explicit-any
async function answer(message: any) {
  const now = new Date();
  const stamp =
    typeof message.timestamp === "string" && /^\d{10}$/.test(message.timestamp)
      ? new Date(Number(message.timestamp) * 1_000)
      : now;
  const reference = stamp > now ? now : stamp;
  const from = `+${message.from}`;
  // A number not linked yet may send its code: checked before the owner.
  const code = message.type === "text"
    ? linkCode(String(message.text?.body ?? ""))
    : null;
  if (code) return linkNumber(from, code, message.from);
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
  const turns = await history(owner);
  const spoke = turns.findLast((t) => t.author === "rembo");
  const talk: Talk = {
    owner,
    to: message.from,
    // Until this message is understood: the language of the last reply.
    lang: langOf(spoke?.body ?? ""),
    voice: message.type === "audio",
  };
  if (!owner.declares) return answerTo(talk, phrase("managers", talk.lang));

  if (message.type === "text") {
    const text = String(message.text?.body ?? "");
    talk.lang = messageLang(text, talk.lang);
    await remember(owner, "person", text);
    return converse(talk, turns, text, reference);
  }
  if (message.type !== "audio" && message.type !== "image") {
    return answerTo(talk, phrase("kinds", talk.lang));
  }

  const mediaId = message[message.type]?.id;
  const media = mediaId ? await downloadMedia(mediaId) : null;
  if (!media) return answerTo(talk, phrase("noFile", talk.lang));
  if (message.type === "image") {
    return photo(talk, media, String(message.image?.caption ?? ""));
  }

  const listener = engine("TRANSCRIBE");
  if (!listener) {
    // Nobody to listen: the note is kept in a draft, completed in the app.
    const id = await createDraft(owner, parseMessage(""), {});
    if (!await keepFile(talk, id, media, true)) return;
    return answerTo(talk, phrase("voiceOnly", talk.lang));
  }
  if (!await allowed(owner, listener)) {
    return answerTo(talk, phrase("limit", talk.lang));
  }
  const heard = await transcribe(listener, media.bytes, media.type);
  if (!heard.text) {
    await remember(owner, "person", "(note vocale)");
    return answerTo(
      talk,
      phrase(heard.busy ? "failed" : "unheard", talk.lang),
    );
  }
  talk.lang = heard.language === "darija" ? "ar" : heard.language;
  await remember(owner, "person", `(note vocale) ${heard.text}`);
  await converse(talk, turns, heard.text, reference, {
    media,
    language: heard.language,
  });
}

type Media = { bytes: Uint8Array<ArrayBuffer>; type: string };

/** Keeps the file with its draft. The draft exists already: a file that
 * cannot be kept (refused type, storage down) is said to the person. */
async function keepFile(t: Talk, id: string, media: Media, voice: boolean) {
  const path = `${t.owner.profile_id}/${id}${voice ? "-voice" : ""}`;
  const upload = await db().storage.from(BUCKET).upload(path, media.bytes, {
    contentType: media.type,
    upsert: true,
  });
  const link = upload.error ? null : await db().from("expenses")
    .update(voice ? { voice_path: path } : { receipt_path: path })
    .eq("id", id);
  const failure = upload.error ?? link?.error;
  if (!failure) return true;
  console.error("media not stored", id, failure.message);
  await answerTo(t, phrase("fileNotKept", t.lang));
  return false;
}

async function photo(t: Talk, media: Media, caption: string) {
  const reader = engine("RECEIPT");
  if (caption) t.lang = langOf(caption);
  await remember(t.owner, "person", `(photo d’un ticket) ${caption}`);
  // Allowance used up: the photo is kept, not read.
  const reading = reader && await allowed(t.owner, reader)
    ? await readPhoto(media.bytes, media.type)
    : null;
  const { parsed, extra } = reading
    ? fromReading(reading, caption)
    : { parsed: parseMessage(caption), extra: {} };
  const id = await createDraft(t.owner, parsed, {
    transcript: caption || null,
    ...extra,
  });
  if (!await keepFile(t, id, media, false)) return;
  await answerTo(
    t,
    nextStep(asDraft(id, parsed), t.lang, reading ? "Ticket lu :" : ""),
    id,
  );
}

/** One message, typed or spoken: understood in the light of the previous
 * ones, done, then answered with the next question. */
async function converse(
  t: Talk,
  turns: Turn[],
  text: string,
  reference: Date,
  recording?: { media: Media; language: SourceLanguage },
) {
  if (text.length > MAX_MESSAGE_LENGTH) {
    return answerTo(t, phrase("tooLong", t.lang));
  }
  const draft = await lastDraft(t.owner);
  if (isYes(text)) return confirm(t, turns, draft);
  if (isNo(text) && draft) return answerTo(t, phrase("correct", t.lang));

  const correction = correctedAmount(text);
  if (correction !== null && !draft) {
    return answerTo(t, phrase("nothingPending", t.lang));
  }
  const read = parseMessage(text);
  read.supplier = explicitSupplier(text);
  // Dates, item counts and amounts in other currencies must not become a
  // guessed amount in the no-model WhatsApp path.
  const explicitMad = text.match(new RegExp(`${NUMBER}\\s*${CURRENCY}`, "iu"));
  const foreign = !explicitMad &&
    /\d\s*(?:€|EUR\b|euros?\b|USD\b|dollars?\b|GBP\b|FCFA\b)|[$€]\s*\d/iu.test(
      text,
    );
  read.amountCents = finalAmountCorrection(text) ??
    (explicitMad ? amountOf(explicitMad) : 0);
  const relativeDate = relativeExpenseDay(text, reference);
  const agent = engine("RECEIPT");
  const language = t.lang === "ar"
    ? "Modern Standard Arabic (الفصحى)"
    : "French";
  const understood: Understanding = (correction !== null
    ? {
      intent: "update",
      fields: {
        amountCents: correction,
        supplier: null,
        category: null,
        project: null,
        reason: null,
      },
    }
    : agent
    ? await understand(agent, turns, draft, text, language, {
      channel: "whatsapp",
      reference,
      sourceLanguage: recording?.language,
    })
    : null) ??
    followUpByRules(text, draft, read) ??
    // Without an engine, what names no amount, category nor client is
    // not an expense.
    (read.amountCents > 0 || read.category || read.project
      ? { intent: "new", fields: null }
      : { intent: "other", reply: null });

  if (understood.language) t.lang = understood.language === "fr" ? "fr" : "ar";

  if (understood.intent === "nothingPending") {
    return answerTo(t, phrase("nothingPending", t.lang));
  }
  if (understood.intent === "update" && draft) {
    const finalAmount = finalAmountCorrection(text);
    const date = relativeDate ?? understood.fields.expenseDate;
    const updated = applyUpdate(draft, {
      ...understood.fields,
      ...(foreign
        ? { amountCents: null }
        : finalAmount === null
        ? {}
        : { amountCents: finalAmount }),
      ...(date ? { expenseDate: date } : {}),
    });
    const shownDate = date ??
      (dateSuffix.test(draft.reason) ? draft.expenseDate : undefined);
    if (shownDate) {
      const reason =
        date && date !== draft.expenseDate && !understood.fields.reason
          ? updated.reason.replace(
            /\b(?:avant[- ]hier|hier|aujourd['’]hui|il y a (?:\d{1,4}|un|deux) jours?)\b|أمس|البارح|اليوم|منذ يومين|منذ [٠-٩\d]{1,4} أيام/giu,
            "",
          ).replace(/ {2,}/g, " ")
          : updated.reason;
      updated.reason = reasonWithDate(
        reason.trim() || updated.supplier,
        shownDate,
      );
    }
    const { data, error } = await db().from("expenses").update({
      supplier_name: updated.supplier,
      ...(date ? { expense_date: date } : {}),
      amount_cents: updated.amountCents,
      category: updated.category,
      project: updated.project,
      reason: updated.reason || updated.supplier,
    }).eq("id", draft.id).eq("status", "draft").select("id");
    if (error) throw error;
    if (!data?.length) {
      // Sent or deleted from the app in the meantime.
      return answerTo(t, phrase("nothingPending", t.lang));
    }
    const noted = understood.reply && langOf(understood.reply) === t.lang
      ? understood.reply
      : phrase("noted", t.lang).text;
    return answerTo(
      t,
      nextStep(updated, t.lang, noted, understood.clarification),
      draft.id,
    );
  }
  if (understood.intent === "cancel" && draft) {
    const { data, error } = await db().from("expenses").delete()
      .eq("id", draft.id).eq("status", "draft").select("id");
    if (error) throw error;
    return answerTo(
      t,
      data?.length
        ? cancelled(draft, t.lang)
        : phrase("nothingPending", t.lang),
    );
  }
  if (understood.intent === "other" || understood.intent === "cancel") {
    const words = understood.intent === "other" ? understood.reply : null;
    // A side answer does not imply the user has seen or confirmed the draft.
    if (words && langOf(words) === t.lang) return answerTo(t, same(words));
    if (draft) return answerTo(t, nextStep(draft, t.lang), draft.id);
    return answerTo(t, phrase("other", t.lang));
  }

  // What the engine left out was not said: the rules do not guess it.
  const f = understood.fields;
  const date = relativeDate ?? f?.expenseDate;
  const parsed: Parsed = f
    ? {
      supplier: f.supplier ?? "",
      amountCents: foreign
        ? 0
        : finalAmountCorrection(text) ?? f.amountCents ?? 0,
      category: f.category ?? "",
      project: f.project ?? "",
      reason: f.reason && f.reason !== text.trim().slice(0, 200)
        ? f.reason
        : f.supplier ?? "",
    }
    : { ...read, reason: knownPurchase(text) || read.supplier };
  if (date) parsed.reason = reasonWithDate(parsed.reason, date);
  const id = await createDraft(t.owner, parsed, {
    transcript: text.slice(0, 500),
    ...(date ? { expense_date: date } : {}),
  });
  if (recording && !await keepFile(t, id, recording.media, true)) return;
  const words = understood.intent === "new" ? understood.reply : undefined;
  const before = words && langOf(words) === t.lang
    ? words
    : draft
    ? phrase("kept", t.lang).text
    : "";
  await answerTo(
    t,
    nextStep(
      asDraft(id, parsed),
      t.lang,
      before,
      understood.intent === "new" ? understood.clarification : undefined,
    ),
    id,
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
) {
  const { data, error } = await db().rpc("claim_whatsapp_link", {
    p_phone: phone,
    p_code: code,
  });
  if (error) throw error;
  await reply(to, LINK_REPLIES[String(data)] ?? LINK_REPLIES.invalid);
}

/** « oui » sends only the complete draft shown in the last reply.
 * If any displayed field changed, the draft is read out
 * (again) first. */
async function confirm(t: Talk, turns: Turn[], draft: Draft | null) {
  if (!draft) return answerTo(t, phrase("nothingPending", t.lang));
  const last = turns.findLast((turn) => turn.author === "rembo");
  const readOut = last?.expenseId === draft.id && missing(draft) === null &&
    (last.body.includes(summary(draft, "fr")) ||
      last.body.includes(summary(draft, "ar")));
  if (!readOut) return answerTo(t, nextStep(draft, t.lang), draft.id);
  // Same control as in the app; the server decides the outcome.
  const { data, error } = await db().rpc("control_expense", {
    p_id: draft.id,
    p_actor: t.owner.profile_id,
  });
  if (error) {
    const say = phrase("incomplete", t.lang);
    return answerTo(t, {
      text: `${error.message}\n${say.text}`,
      spoken: t.lang === "fr" ? `${error.message} ${say.spoken}` : say.spoken,
    });
  }
  await answerTo(
    t,
    data.status === "approved"
      ? validated(data.amount_cents, t.lang)
      : phrase((data.flags ?? []).length === 0 ? "compliant" : "sent", t.lang),
  );
}

// --- HTTP -------------------------------------------------------------------

/** Runs after the answer to Meta, which must come within seconds. */
async function later(work: Promise<void>) {
  const runtime = (globalThis as {
    EdgeRuntime?: { waitUntil(p: Promise<unknown>): void };
  }).EdgeRuntime;
  if (runtime) runtime.waitUntil(work);
  else await work;
}

async function inOrder(messages: unknown[]) {
  for (const message of messages) await handle(message);
}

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
    // A message that cannot be claimed does not stop the others. Meta then
    // delivers the payload again: those already claimed are skipped.
    let failed = false;
    const claimed: unknown[] = [];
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
            if (await claim(message)) claimed.push(message);
          } catch (e) {
            console.error("webhook error", message?.id, e);
            failed = true;
          }
        }
      }
    }
    await later(inOrder(claimed));
    return failed ? new Response("retry", { status: 500 }) : new Response("ok");
  });
}
