// What REMBO says on WhatsApp, in French and in Arabic, written and spoken.
// The figures come from the database, never from an engine.

import type { Clarification, Draft } from "./conversation.ts";

export type Lang = "fr" | "ar";

/** One reply: the text, and how it is said aloud. */
export type Say = { text: string; spoken: string };

export const langOf = (text: string): Lang =>
  /\p{Script=Arabic}/u.test(text) ? "ar" : "fr";

/** Local rendering hint when there is no explicit model language. */
export function messageLang(text: string, fallback: Lang = "fr"): Lang {
  if (
    langOf(text) === "ar" ||
    /\b(?:chrit|kh(?:e|l)ll?est|ch7al|chhal|bghit|3afak|lbare[7h]|wakha|sme7|wach)\b/iu
      .test(text)
  ) {
    return "ar";
  }
  return text.trim().includes(" ") ||
      /^(?:oui|non|bonjour|salut|merci)[.!]?$/iu.test(text.trim())
    ? "fr"
    : fallback;
}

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
export const categoryArabic = (c: string) => CATEGORY_AR[c] ?? c;
const category = (c: string, lang: Lang) =>
  lang === "ar" ? categoryArabic(c) : c;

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
    supplier: "Quel fournisseur ou prestataire avez-vous payé ?",
    category:
      "C’est du transport, un repas, un hébergement, des fournitures ou autre chose ?",
  },
  ar: {
    amount: "كم دفعت بالدرهم؟",
    supplier: "ما اسم المتجر أو مقدم الخدمة الذي دفعت له؟",
    category: "هل هو نقل، أكل، إقامة، لوازم، أو شيء آخر؟",
  },
};

function summaryRows(
  d: Draft,
  lang: Lang,
  spoken = false,
  channel: "whatsapp" | "app" = "whatsapp",
): string[] {
  const labels = lang === "ar"
    ? ["المورد", "المبلغ", "الفئة", "المشروع أو العميل", "السبب"]
    : ["Fournisseur", "Montant", "Catégorie", "Projet ou client", "Motif"];
  const fill = lang === "ar" ? "يحتاج إلى إكمال" : "À compléter";
  const unset = lang === "ar" ? "غير محدد" : "Non renseigné";
  const amount = d.amountCents > 0
    ? spoken ? spokenAmount(d.amountCents, lang) : mad(d.amountCents)
    : fill;
  const values = [
    d.supplier ||
    (channel === "app" ? fill : lang === "ar" ? unset : "Non spécifié"),
    amount,
    d.category ? category(d.category, lang) : fill,
    d.project || unset,
  ];
  if (d.reason && d.reason !== d.supplier) values.push(d.reason);
  const separator = lang === "ar" ? ": " : " : ";
  return values.map((value, i) => `${labels[i]}${separator}${value}`);
}

export const summary = (
  d: Draft,
  lang: Lang,
  channel: "whatsapp" | "app" = "whatsapp",
) => summaryRows(d, lang, false, channel).map((row) => `• ${row}`).join("\n");

const lines = (...parts: string[]) => parts.filter(Boolean).join("\n");

/** The draft, then one question: what is missing, or « is it right? ». */
export function nextStep(
  d: Draft,
  lang: Lang,
  before = "",
  clarification?: Clarification,
  channel: "whatsapp" | "app" = "whatsapp",
): Say {
  const what = missing(d);
  const said = summaryRows(d, lang, true, channel).join(". ");
  const question = what
    ? clarification?.field === what && langOf(clarification.text) === lang
      ? clarification.text
      : ASK[lang][what]
    : channel === "app"
    ? lang === "ar"
      ? "راجع تفاصيل المصروف في الاستمارة."
      : "Vérifiez les détails de la dépense dans le formulaire."
    : lang === "ar"
    ? "هل هذا صحيح؟ قل «نعم» للتأكيد، أو قل ما يجب تصحيحه."
    : "C’est bien ça ? Répondez « oui » pour confirmer, ou dites ce qu’il faut corriger.";
  const inApp = what && channel === "whatsapp"
    ? lang === "ar"
      ? "يمكنك أيضًا إكمال المسودة من الصفحة الرئيسية في تطبيق ريمبو."
      : "Vous pouvez aussi compléter le brouillon depuis l’accueil de REMBO."
    : "";
  return {
    text: lines(before, summary(d, lang, channel), question, inApp),
    spoken: lines(before, `${said}.`, question, inApp),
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
    text: lines(`${word}.`, summary(d, lang)),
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
