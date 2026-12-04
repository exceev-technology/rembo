import { createClient } from "jsr:@supabase/supabase-js@2";
import { decodeBase64, encodeBase64 } from "jsr:@std/encoding@1/base64";
import {
  engine,
  isGeminiNative,
  patiently,
  transcribeAudio,
} from "../_shared/engines.ts";
import { INAPP_CHAT_HISTORY_LIMIT } from "../_shared/gemini_prompts.ts";
import { moroccoDay } from "../_shared/morocco_calendar.ts";
import { say, speechEngine, toWav } from "../_shared/speech.ts";
import {
  applyUpdate,
  asTitle,
  CATEGORY_NAMES,
  type Draft,
  MAX_MESSAGE_LENGTH,
  type SessionContext,
  type SummaryPeriod,
  type Turn,
  understand,
} from "../whatsapp-webhook/conversation.ts";
import {
  categoryArabic,
  type Lang,
  mad,
  messageLang,
  nextStep,
  phrase,
  same,
  spokenAmount,
} from "../whatsapp-webhook/phrases.ts";

import {
  directExpenseList,
  directExpenseQuestion,
  expenseDetails,
  expenseList,
  namedExpenseFollowUp,
} from "./expense_details.ts";

const env = (name: string) => Deno.env.get(name) ?? "";
const json = (body: unknown, status = 200) => Response.json(body, { status });
const MAX_AUDIO_BYTES = 5 * 1024 * 1024;
const MAX_HISTORY_LENGTH = 96_000;
const NAVIGATION: Record<SessionContext["role"], readonly string[]> = {
  employee: ["Accueil → Nouvelle dépense", "Dépenses", "Activité", "Profil"],
  manager: ["Accueil", "Exceptions", "Activité", "Profil"],
  accountant: ["Synthèse", "Exports", "Activité", "Profil"],
};

const AUDIO_TYPES = new Set([
  "audio/ogg",
  "audio/mpeg",
  "audio/wav",
  "audio/webm",
  "audio/mp4",
  "audio/flac",
]);

const small = (v: unknown, length: number) =>
  typeof v === "string" ? v.trim().slice(0, length) : "";

export function readDraft(value: unknown): Draft | null {
  if (!value || typeof value !== "object") return null;
  const d = value as Record<string, unknown>;
  const category = small(d.category, 30);
  return {
    id: typeof d.id === "string" &&
        /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(d.id)
      ? d.id
      : crypto.randomUUID(),
    supplier: asTitle(d.supplier) ?? "",
    amountCents: typeof d.amountCents === "number" &&
        Number.isSafeInteger(d.amountCents) && d.amountCents > 0 &&
        d.amountCents < 1_000_000_000
      ? d.amountCents
      : 0,
    category: CATEGORY_NAMES.includes(category) ? category : "",
    project: small(d.project, 80),
    reason: small(d.reason, 200),
  };
}

export async function handle(request: Request): Promise<Response> {
  if (request.method !== "POST") return json({ error: "method" }, 405);
  const authorization = request.headers.get("authorization");
  if (!authorization) return json({ error: "unauthenticated" }, 401);
  const url = env("SUPABASE_URL");
  const asUser = createClient(url, env("SUPABASE_ANON_KEY"), {
    global: { headers: { Authorization: authorization } },
    auth: { persistSession: false },
  });
  const { data: { user } } = await asUser.auth.getUser();
  if (!user) return json({ error: "unauthenticated" }, 401);
  const { data: role, error: roleError } = await asUser.rpc("my_role")
    .overrideTypes<unknown, { merge: false }>();
  if (
    roleError ||
    (role !== "employee" && role !== "manager" && role !== "accountant")
  ) {
    return json({ error: "forbidden" }, 403);
  }

  let body: Record<string, unknown>;
  try {
    // Base64 adds up to a third of the input size.
    const raw = await request.text();
    if (raw.length > 8 * 1024 * 1024) return json({ error: "size" }, 413);
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return json({ error: "body" }, 400);
    }
    body = parsed;
  } catch {
    return json({ error: "body" }, 400);
  }

  const history: Turn[] = Array.isArray(body.history)
    ? body.history.flatMap((value: unknown): Turn[] => {
      if (!value || typeof value !== "object") return [];
      const { author, body } = value as Record<string, unknown>;
      return (author === "person" || author === "rembo") &&
          typeof body === "string" && body.trim()
        ? [{ author, body }]
        : [];
    }).slice(-INAPP_CHAT_HISTORY_LIMIT)
    : [];
  if (JSON.stringify(history).length > MAX_HISTORY_LENGTH) {
    return json({ error: "history_too_long" }, 413);
  }

  const model = engine("CHAT") ??
    (env("CHAT_USE_RECEIPT_ENGINE") === "true" ? engine("RECEIPT") : null);
  if (!model) return json({ error: "not_configured" }, 503);
  const hasAudio = body.audio !== undefined;
  const listener = hasAudio
    ? engine("CHAT_TRANSCRIBE") ??
      (env("CHAT_USE_TRANSCRIBE_ENGINE") === "true"
        ? engine("TRANSCRIBE")
        : null)
    : null;
  let bytes: Uint8Array<ArrayBuffer> | undefined;
  const mime = small(body.mime, 30);
  let message = small(body.message, MAX_MESSAGE_LENGTH + 1);
  const preferredLanguage: Lang = body.language === "ar" ? "ar" : "fr";
  let lang = preferredLanguage;
  if (hasAudio) {
    if (!listener) {
      return json({ error: "audio_not_configured" }, 503);
    }
    if (
      typeof body.audio !== "string" || !AUDIO_TYPES.has(mime) ||
      body.audio.length > Math.ceil(MAX_AUDIO_BYTES / 3) * 4
    ) {
      return json({ error: "audio" }, 400);
    }
    try {
      bytes = decodeBase64(body.audio);
    } catch {
      return json({ error: "audio" }, 400);
    }
    if (!bytes.length || bytes.length > MAX_AUDIO_BYTES || message) {
      return json({ error: "audio" }, 400);
    }
  } else if (!message || message.length > MAX_MESSAGE_LENGTH) {
    return json({ error: "message" }, 400);
  }

  const admin = createClient(url, env("SUPABASE_SERVICE_ROLE_KEY"), {
    auth: { persistSession: false },
  });
  const { data: quota, error: quotaError } = await admin.rpc(
    "take_receipt_reading_logged",
    {
      p_profile: user.id,
      p_limit: 30,
      p_host: model.host,
      p_model: model.model,
    },
  );
  if (quotaError) return json({ error: "server" }, 500);
  if (!quota) return json({ error: "daily_limit" }, 429);

  if (bytes && listener) {
    try {
      const heard = await patiently(
        listener,
        (e) =>
          transcribeAudio(
            e,
            bytes!,
            isGeminiNative(e.base) && mime === "audio/mp4" ? "audio/m4a" : mime,
          ),
        800,
        25_000,
      );
      message = heard.text;
      if (message) lang = heard.language === "fr" ? "fr" : "ar";
    } catch {
      return json({ error: "transcription" }, 502);
    }
  } else {
    lang = messageLang(message, preferredLanguage);
  }
  if (!message) return json({ error: "unheard" }, 422);
  if (message.length > MAX_MESSAGE_LENGTH) return json({ error: "size" }, 413);

  let draft = readDraft(body.draft);
  const respond = async (
    answer: { text: string; spoken: string },
    proposal: Draft | null,
  ) => {
    const speaker = hasAudio ? speechEngine() : null;
    let voice: string | undefined;
    if (speaker && answer.spoken.length <= 600) {
      try {
        const pcm = await patiently(
          speaker,
          (e) => say(e, answer.spoken.replace(/\*\*([^*]+)\*\*/gu, "$1")),
          800,
          15_000,
        );
        if (pcm.samples.length <= pcm.rate * 30) {
          voice = encodeBase64(toWav(pcm));
        }
      } catch {
        // The text remains available if synthesis is out of quota or down.
      }
    }
    return json({ message, draft: proposal, reply: answer.text, voice });
  };

  const list = directExpenseList(message);
  if (list) {
    const answer = await expenseList(
      asUser,
      user.id,
      list,
      summaryDates(list.period, moroccoDay()),
      lang,
    );
    return answer ? respond(answer, draft) : json({ error: "server" }, 500);
  }
  const named = namedExpenseFollowUp(message, history);
  if (named) {
    const answer = await expenseDetails(asUser, user.id, named, lang);
    return answer ? respond(answer, draft) : json({ error: "server" }, 500);
  }

  const result = await understand(
    model,
    history,
    draft,
    message,
    lang === "ar" ? "Modern Standard Arabic" : "French",
    {
      channel: "app",
      session: {
        role,
        navigation: NAVIGATION[role],
        preferred_language: preferredLanguage,
        current_date: moroccoDay(),
      },
    },
  );
  const requested = result?.intent === "other" ? result.lookup : undefined;
  const direct = directExpenseQuestion(message, history);
  if (requested?.kind === "detail") {
    // Older models sometimes omit the date/amount when a follow-up is clear.
    const focus = direct &&
        (!requested.query ||
          requested.query.toLowerCase() === direct.query.toLowerCase())
      ? direct
      : null;
    const answer = await expenseDetails(asUser, user.id, {
      ...requested,
      query: requested.query || focus?.query || "",
      date: requested.date ?? focus?.date,
      amountCents: requested.amountCents ?? focus?.amountCents,
      latest: requested.latest || !!focus?.latest,
    }, lang);
    return answer ? respond(answer, draft) : json({ error: "server" }, 500);
  }
  if (
    direct &&
    (!result ||
      (result.intent === "other" &&
        (!requested || requested.kind === "status")))
  ) {
    const answer = await expenseDetails(asUser, user.id, direct, lang);
    return answer ? respond(answer, draft) : json({ error: "server" }, 500);
  }
  if (!result) return json({ error: "assistant_unavailable" }, 503);

  if (result.intent === "other") {
    if (result.lookup?.kind === "list") {
      const lookup = result.lookup;
      const answer = await expenseList(
        asUser,
        user.id,
        lookup,
        summaryDates(lookup.period, moroccoDay()),
        lang,
      );
      return answer ? respond(answer, draft) : json({ error: "server" }, 500);
    }
    if (result.lookup?.kind === "summary") {
      const { period, query: category } = result.lookup;
      const { from, through } = summaryDates(period, moroccoDay());
      let count = 0;
      let totalCents = 0;
      let after: string | undefined;
      const pageSize = 500;
      // The caller's JWT applies RLS. Keep the scope to their own submitted
      // expenses even when their role can see coworkers' rows.
      while (true) {
        let query = asUser.from("expenses").select("id, amount_cents")
          .eq("employee_id", user.id).neq("status", "draft")
          .gte("expense_date", from).lte("expense_date", through)
          .order("id").limit(pageSize);
        if (category) query = query.eq("category", category);
        if (after) query = query.gt("id", after);
        const { data, error } = await query;
        if (error) return json({ error: "server" }, 500);
        count += data.length;
        totalCents += data.reduce(
          (sum, expense) => sum + expense.amount_cents,
          0,
        );
        if (data.length < pageSize) break;
        after = data.at(-1)!.id;
      }
      const scope = category
        ? ` · ${lang === "ar" ? categoryArabic(category) : category}`
        : "";
      const title = lang === "ar"
        ? `المصاريف المصرّح بها (${from} إلى ${through})${scope}`
        : `Dépenses déclarées du ${from} au ${through}${scope}`;
      const answer = lang === "ar"
        ? `**${title}**\n\n• العدد: ${count}\n• المجموع: ${mad(totalCents)}`
        : `**${title}**\n\n• Nombre de dépenses : ${count}\n• Total : ${
          mad(totalCents)
        }`;
      const spoken = lang === "ar"
        ? `عدد المصاريف المصرّح بها خلال الفترة هو ${count}، بإجمالي ${
          spokenAmount(totalCents, lang)
        }.`
        : `Sur la période, ${count} dépenses déclarées, pour un total de ${
          spokenAmount(totalCents, lang)
        }.`;
      return respond({ text: answer, spoken }, draft);
    }
    if (result.lookup) {
      return json({
        message,
        draft,
        lookup: result.lookup,
        reply: result.reply ?? "",
      });
    }
    return respond(
      same(
        result.reply ??
          (lang === "ar"
            ? "هل يمكنك توضيح ما الذي تريد معرفته أو إنجازه في ريمبو؟"
            : "Pouvez-vous préciser ce que vous souhaitez savoir ou faire dans REMBO ?"),
      ),
      draft,
    );
  }
  if (result.intent === "cancel") {
    return respond(
      same(
        lang === "ar"
          ? "ألغيت المسودة في المحادثة."
          : "Le brouillon de cette conversation est annulé.",
      ),
      null,
    );
  }
  if (result.intent === "nothingPending") {
    return respond(phrase("nothingPending", lang), draft);
  }
  const empty = readDraft({})!;
  draft = result.fields
    ? applyUpdate(
      result.intent === "update" && draft ? draft : empty,
      result.fields,
    )
    : empty;
  return respond(
    nextStep(draft, lang, result.reply ?? "", result.clarification, "app"),
    draft,
  );
}

export function summaryDates(period: SummaryPeriod, today: string) {
  const date = new Date(today + "T00:00:00.000Z");
  let through = today;
  if (period === "today") return { from: today, through: today };
  if (period === "yesterday") {
    date.setUTCDate(date.getUTCDate() - 1);
    const yesterday = date.toISOString().slice(0, 10);
    return { from: yesterday, through: yesterday };
  }
  if (period === "last_7_days") {
    date.setUTCDate(date.getUTCDate() - 6);
  } else {
    date.setUTCDate(1);
    if (period === "last_month") {
      date.setUTCDate(0);
      through = date.toISOString().slice(0, 10);
      date.setUTCDate(1);
    }
  }
  return { from: date.toISOString().slice(0, 10), through };
}

if (import.meta.main) Deno.serve(handle);
