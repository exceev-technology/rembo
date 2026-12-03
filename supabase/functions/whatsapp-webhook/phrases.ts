// What REMBO says on WhatsApp, in French and in Arabic, written and spoken.
// The figures come from the database, never from an engine.

import type { Clarification, Draft } from "./conversation.ts";

export type Lang = "fr" | "ar";

/** One reply: the text, and how it is said aloud. */
export type Say = { text: string; spoken: string };

export const langOf = (text: string): Lang => /[؀-ۿ]/.test(text) ? "ar" : "fr";

export const same = (text: string): Say => ({ text, spoken: text });

export const mad = (cents: number) =>
  `${Math.floor(cents / 100)},${String(cents % 100).padStart(2, "0")} MAD`;

/** An amount as it is said: « 45 dirhams et 50 centimes ». */
export function spokenAmount(cents: number, lang: Lang) {
  const units = Math.floor(cents / 100);
  const rest = cents % 100;
  return lang === "ar"
    ? `${units} درهم${rest ? ` و ${rest} سنتيم` : ""}`
    : `${units} dirhams${rest ? ` et ${rest} centimes` : ""}`;
}

const CATEGORY_AR: Record<string, string> = {
  Transport: "النقل",
  Repas: "الأكل",
  Hébergement: "الإقامة",
  Fournitures: "اللوازم",
  Autre: "أخرى",
};
const category = (c: string, lang: Lang) =>
  lang === "ar" ? CATEGORY_AR[c] ?? c : c;

/** The first thing still missing before the expense can be confirmed. */
export type Missing = "amount" | "supplier" | "category" | null;
export const missing = (d: Draft): Missing =>
  d.amountCents <= 0
    ? "amount"
    : !d.supplier.trim()
    ? "supplier"
    : !d.category
    ? "category"
    : null;

const ASK: Record<Lang, Record<"amount" | "supplier" | "category", string>> = {
  fr: {
    amount: "Combien avez-vous payé, en dirhams ?",
    supplier: "C’était pour quoi, ou chez qui ?",
    category:
      "C’est du transport, un repas, un hébergement, des fournitures ou autre chose ?",
  },
  ar: {
    amount: "كم دفعت بالدرهم؟",
    supplier: "ما هو هذا المصروف، أو عند من دفعت؟",
    category: "هل هو نقل، أكل، إقامة، لوازم، أو شيء آخر؟",
  },
};

export const summary = (d: Draft, lang: Lang) =>
  [
    d.supplier,
    d.amountCents > 0 ? mad(d.amountCents) : "",
    d.category ? category(d.category, lang) : "",
    d.project,
  ].filter(Boolean).join(" · ");

const lines = (...parts: string[]) => parts.filter(Boolean).join("\n");

/** The draft, then one question: what is missing, or « is it right? ». */
export function nextStep(
  d: Draft,
  lang: Lang,
  before = "",
  clarification?: Clarification,
): Say {
  const what = missing(d);
  const said = [
    d.supplier,
    d.amountCents > 0 ? spokenAmount(d.amountCents, lang) : "",
    d.project,
  ].filter(Boolean).join(lang === "ar" ? "، " : ", ");
  const question = what
    ? clarification?.field === what && langOf(clarification.text) === lang
      ? clarification.text
      : ASK[lang][what]
    : lang === "ar"
    ? "هل هذا صحيح؟ قل «نعم» للتأكيد، أو قل ما يجب تصحيحه."
    : "C’est bien ça ? Répondez « oui » pour confirmer, ou dites ce qu’il faut corriger.";
  return {
    text: lines(before, summary(d, lang), question),
    spoken: lines(before, said ? `${said}.` : "", question),
  };
}

type Key =
  | "noted"
  | "other"
  | "nothingPending"
  | "correct"
  | "unheard"
  | "tooLong"
  | "noFile"
  | "fileNotKept"
  | "limit"
  | "failed"
  | "incomplete"
  | "compliant"
  | "sent"
  | "kept"
  | "voiceOnly"
  | "managers"
  | "kinds";

const PHRASES: Record<Key, Record<Lang, string>> = {
  tooLong: {
    fr:
      "Ce message est trop long. Envoyez une version plus courte, avec une dépense par message.",
    ar: "هذه الرسالة طويلة. أرسل رسالة أقصر، بمصروف واحد في كل رسالة.",
  },
  noted: { fr: "C’est noté.", ar: "تم التسجيل." },
  other: {
    fr:
      "Dites-moi votre dépense : ce que vous avez acheté et combien vous avez payé. Vous pouvez aussi envoyer la photo du ticket.",
    ar: "قل لي ما هو المصروف وكم دفعت. يمكنك أيضا إرسال صورة الفاتورة.",
  },
  nothingPending: {
    fr: "Aucune dépense en attente de confirmation.",
    ar: "لا يوجد أي مصروف في انتظار التأكيد.",
  },
  correct: {
    fr: "D’accord. Que faut-il corriger ?",
    ar: "حسنا. ما الذي يجب تصحيحه؟",
  },
  unheard: {
    fr: "Je n’ai pas bien compris. Pouvez-vous répéter ?",
    ar: "لم أفهم جيدا. هل يمكنك أن تعيد؟",
  },
  noFile: {
    fr: "Le fichier n’a pas pu être récupéré. Réessayez.",
    ar: "لم أتمكن من استقبال الملف. حاول مرة أخرى.",
  },
  fileNotKept: {
    fr:
      "La dépense est créée, mais le fichier n’a pas pu être enregistré. Ajoutez-le dans l’application.",
    ar: "تم إنشاء المصروف، لكن لم يتم حفظ الملف. أضفه في التطبيق.",
  },
  limit: {
    fr:
      "Vous avez atteint la limite de lectures du jour. Écrivez votre dépense, ou réessayez demain.",
    ar: "لقد وصلت إلى الحد اليومي. اكتب المصروف أو حاول غدا.",
  },
  failed: {
    fr: "Un problème est survenu. Réessayez dans un instant.",
    ar: "حدث مشكل. حاول مرة أخرى بعد قليل.",
  },
  incomplete: {
    fr: "La dépense n’a pas pu être envoyée. Complétez-la dans l’application.",
    ar: "لم يتم إرسال المصروف. أكمله في التطبيق.",
  },
  compliant: {
    fr: "Dépense conforme, en attente de validation par votre responsable.",
    ar: "المصروف مطابق للقواعد، وهو في انتظار موافقة المسؤول.",
  },
  sent: {
    fr: "Dépense transmise à votre responsable pour décision.",
    ar: "تم إرسال المصروف إلى المسؤول ليقرر.",
  },
  kept: {
    fr: "La dépense précédente reste en brouillon dans l’application.",
    ar: "المصروف السابق بقي كمسودة في التطبيق.",
  },
  voiceOnly: {
    fr:
      "Message vocal reçu. Ouvrez REMBO pour compléter et confirmer la dépense.",
    ar: "تم استلام الرسالة الصوتية. افتح التطبيق لإكمال المصروف.",
  },
  managers: {
    fr:
      "Dans votre entreprise, les responsables ne déclarent pas de dépenses dans REMBO.",
    ar: "في شركتك، المسؤولون لا يصرحون بالمصاريف في التطبيق.",
  },
  kinds: {
    fr: "Envoyez un message, une note vocale ou la photo d’un ticket.",
    ar: "أرسل رسالة أو تسجيلا صوتيا أو صورة الفاتورة.",
  },
};

export const phrase = (key: Key, lang: Lang): Say => same(PHRASES[key][lang]);

export function validated(cents: number, lang: Lang): Say {
  const word = lang === "ar" ? "تمت الموافقة على المصروف" : "Dépense validée";
  return {
    text: `${word} : ${mad(cents)}.`,
    spoken: `${word} : ${spokenAmount(cents, lang)}.`,
  };
}

export function cancelled(d: Draft, lang: Lang): Say {
  const word = lang === "ar" ? "تم إلغاء المصروف" : "Dépense annulée";
  const said = [
    d.supplier,
    d.amountCents > 0 ? spokenAmount(d.amountCents, lang) : "",
  ].filter(Boolean).join(", ");
  return {
    text: `${word} : ${summary(d, lang)}.`,
    spoken: `${word} : ${said}.`,
  };
}

// --- Yes and no -------------------------------------------------------------

const words = (t: string) =>
  t.toLowerCase().normalize("NFC").replace(/[أإآ]/g, "ا")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim().split(" ").filter(Boolean);
const set = (list: string) => new Set(list.split(" "));
const YES = set(
  "oui ouais ok okay accord confirme valide yes wah iyeh wakha waha " +
    "نعم واه اه ايه واخا موافق",
);
const POLITE = set(
  "c est bon d je parfait exact merci bien ça ca صحيح شكرا مزيان",
);
const NO = set("non no nan لا");

/** A clear agreement and nothing else: « oui mais 50 » is not one. Never
 * left to an engine, as it sends the expense. */
export function isYes(text: string) {
  const all = words(text);
  if (all.length === 0 || all.length > 6) return false;
  return all.every((w) => YES.has(w) || POLITE.has(w)) &&
      (all.some((w) => YES.has(w)) ||
        /^c est bon( merci)?$/.test(all.join(" "))) ||
    // « ah » alone agrees in darija; « ah bon », « ah la » do not.
    all.join(" ") === "ah";
}

export function isNo(text: string) {
  const all = words(text);
  return all.length <= 3 && all.some((w) => NO.has(w)) &&
    all.every((w) => NO.has(w) || w === "merci" || w === "شكرا");
}
