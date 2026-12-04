import { createClient } from "jsr:@supabase/supabase-js@2";
import { decodeBase64, encodeBase64 } from "jsr:@std/encoding@1/base64";
import {
  engine,
  isGeminiNative,
  patiently,
  transcribeAudio,
} from "../_shared/engines.ts";
import { say, speechEngine, toWav } from "../_shared/speech.ts";
import {
  applyUpdate,
  asTitle,
  CATEGORY_NAMES,
  type Draft,
  MAX_MESSAGE_LENGTH,
  type Turn,
  understand,
} from "../whatsapp-webhook/conversation.ts";
import {
  type Lang,
  langOf,
  nextStep,
  phrase,
  same,
} from "../whatsapp-webhook/phrases.ts";

const env = (name: string) => Deno.env.get(name) ?? "";
const json = (body: unknown, status = 200) => Response.json(body, { status });
const MAX_AUDIO_BYTES = 5 * 1024 * 1024;
const MAX_HISTORY_LENGTH = 96_000;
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
  const { data: role, error: roleError } = await asUser.rpc("my_role");
  if (roleError || !role) return json({ error: "forbidden" }, 403);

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
    })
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
  let lang: Lang = body.language === "ar" ? "ar" : "fr";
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
  } else if (langOf(message) === "ar") {
    lang = "ar";
  }
  if (!message) return json({ error: "unheard" }, 422);
  if (message.length > MAX_MESSAGE_LENGTH) return json({ error: "size" }, 413);

  let draft = readDraft(body.draft);
  const result = await understand(
    model,
    history,
    draft,
    message,
    lang === "ar" ? "Modern Standard Arabic" : "French",
    true,
  );
  if (!result) return json({ error: "assistant_unavailable" }, 503);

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

  if (result.intent === "other") {
    if (result.lookup) {
      return json({
        message,
        draft,
        lookup: result.lookup,
        reply: result.reply ?? "",
      });
    }
    return respond(
      result.reply ? same(result.reply) : phrase("other", lang),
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

if (import.meta.main) Deno.serve(handle);
