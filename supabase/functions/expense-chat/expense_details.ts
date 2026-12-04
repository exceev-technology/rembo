import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import type {
  ExpenseDetailLookup,
  Turn,
} from "../whatsapp-webhook/conversation.ts";
import {
  categoryArabic,
  type Lang,
  mad,
  same,
} from "../whatsapp-webhook/phrases.ts";

const fields = {
  supplier: ["Fournisseur", "المورد"],
  amount: ["Montant", "المبلغ"],
  date: ["Date", "التاريخ"],
  category: ["Catégorie", "الفئة"],
  project: ["Projet ou client", "المشروع أو العميل"],
  reason: ["Motif", "سبب المصروف"],
  status: ["Statut", "الحالة"],
  receipt: ["Justificatif", "المستند الإثباتي"],
  vat: ["TVA", "الضريبة على القيمة المضافة"],
  decision_reason: ["Motif de la décision", "سبب القرار"],
} as const;

const statuses: Record<string, [string, string]> = {
  draft: ["Brouillon", "مسودة"],
  submitted: ["Soumise", "تم التصريح بها"],
  needs_review: ["À examiner", "قيد المراجعة"],
  approved: ["Validée", "معتمدة"],
  rejected: ["Rejetée", "مرفوضة"],
  exported: ["Exportée", "مُصدَّرة"],
};

type Expense = {
  id: string;
  supplier_name: string;
  expense_date: string | null;
  amount_cents: number;
  vat_cents: number;
  currency: string;
  foreign_amount_cents: number | null;
  category: string;
  project: string;
  reason: string;
  status: string;
  receipt_path: string | null;
  flags: unknown;
};

const clean = (value: string) =>
  value.replace(/[\r\n\u2028\u2029*#•·]/gu, " ").replace(/\s+/g, " ").trim();

const select = (lang: Lang, fr: string, ar: string) => lang === "ar" ? ar : fr;

type DetailField = ExpenseDetailLookup["field"];

/** Fallback for direct field questions when an older model omits the lookup. */
export function directExpenseQuestion(
  message: string,
  history: Turn[],
): ExpenseDetailLookup | null {
  const normalized = message.trim().replace(/[\s?؟!.]+$/u, "");
  const patterns: [DetailField, RegExp][] = [
    [
      "decision_reason",
      /\b(?:pourquoi|raison de son rejet|motif du rejet)\b|(?:لماذا|علاش|سبب الرفض)/iu,
    ],
    ["vat", /\b(?:tva|taxe)\b|(?:ضريبة)/iu],
    ["receipt", /\b(?:justificatif|facture|ticket)\b|(?:المستند|فاتورة|وصل)/iu],
    ["reason", /\b(?:motif|raison)\b|(?:سبب|علاش)/iu],
    ["project", /\b(?:projet|client)\b|(?:مشروع|عميل)/iu],
    ["category", /\b(?:catégorie)\b|(?:فئة)/iu],
    ["supplier", /\b(?:fournisseur|prestataire)\b|(?:المورد)/iu],
    ["date", /\b(?:quand|date)\b|(?:متى|إمتى|تاريخ)/iu],
    ["amount", /\b(?:montant|combien|coût)\b|(?:مبلغ|شحال|كم)/iu],
    ["status", /\b(?:statut|état|validée?|rejetée?)\b|(?:حالة|تقبلات|ترفضات)/iu],
    ["all", /\b(?:détails?|informations?)\b|(?:تفاصيل|معلومات)/iu],
  ];
  const field = patterns.find(([, pattern]) => pattern.test(normalized))?.[0];
  if (!field) return null;
  const subject = normalized.match(
    /(?:\b(?:ma|la|cette|une)\s+(?:dernière\s+)?dépense\b|(?:هاد المصروف|المصروف|هذه النفقة|هاد النفقة))(?:\s+(?:de|chez|sur|pour|du|dyal|ديال|من|عند))?\s*(.*)$/iu,
  );
  const last = history.at(-1)?.author === "rembo" ? history.at(-1)?.body : "";
  const recent = last?.match(
    /^\*\*(?:Dépense|مصروف) · ([^·\n]+) · (\d{4}-\d\d-\d\d|—) · (\d+,\d\d) MAD\*\*/u,
  );
  const followUp =
    /^(?:et\s+|aussi\s+|وماذا عن\s+|و(?:السبب|المبلغ|التاريخ|المورد|الفئة|المشروع|الحالة))/iu
      .test(normalized);
  if (!subject && !(followUp && recent)) return null;
  if (
    !followUp && !/[?؟]/u.test(message) &&
    !/^(?:donne|dis|montre|affiche|cherche|quel|combien|pourquoi|\w+[- ]moi)\b|^(?:علاش|بغيت|كم|أريد|ما)/iu
      .test(normalized)
  ) return null;
  const query =
    subject?.[1]?.replace(/^(?:moi|enregistrée?|concernée?)$/iu, "") ??
      recent?.[1] ?? "";
  return {
    kind: "detail",
    field,
    query: query.trim().slice(0, 80),
    latest: /\bdernière\s+dépense\b|آخر مصروف/iu.test(normalized),
    ...(followUp && !subject && recent
      ? {
        ...(recent[2] !== "—" ? { date: recent[2] } : {}),
        amountCents: Math.round(Number(recent[3].replace(",", ".")) * 100),
      }
      : {}),
  };
}

export async function expenseDetails(
  asUser: SupabaseClient,
  userId: string,
  lookup: ExpenseDetailLookup,
  lang: Lang,
) {
  const title = (e: Expense) =>
    clean(e.supplier_name) || clean(e.category) ||
    select(lang, "Fournisseur non renseigné", "المورد غير محدد");
  const caption = (e: Expense) =>
    `${title(e)} · ${e.expense_date ?? "—"} · ${mad(e.amount_cents)}`;
  const terms = lookup.query.match(/[\p{L}\p{N}\p{M}]+/gu)?.slice(0, 8) ?? [];
  if (
    !terms.length && !lookup.date && lookup.amountCents === undefined &&
    !lookup.latest
  ) {
    return same(
      select(
        lang,
        "De quelle dépense s’agit-il ? Donne-moi par exemple le fournisseur, la date ou le montant.",
        "عن أي مصروف تسأل؟ اذكر اسم المورد أو تاريخ المصروف أو مبلغه.",
      ),
    );
  }
  let query = asUser.from("expenses").select(
    "id,supplier_name,expense_date,amount_cents,vat_cents,currency,foreign_amount_cents,category,project,reason,status,receipt_path,flags",
  ).eq("employee_id", userId);
  if (lookup.date) query = query.eq("expense_date", lookup.date);
  if (lookup.amountCents !== undefined) {
    query = query.eq("amount_cents", lookup.amountCents);
  }
  // Tokens contain only letters, combining marks and digits. The filter syntax
  // and columns are fixed here; model output cannot add PostgREST expressions.
  for (const term of terms) {
    query = query.or(
      ["supplier_name", "category", "project", "reason"].map((column) =>
        `${column}.ilike.*${term}*`
      ).join(","),
    );
  }
  const { data, error } = await query
    .order("expense_date", { ascending: false, nullsFirst: false })
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(lookup.latest ? 1 : 4).overrideTypes<Expense[], { merge: false }>();
  if (error) return null;
  if (!data.length) {
    return same(select(
      lang,
      "Je ne trouve aucune dépense personnelle avec ces critères. Quel fournisseur, quelle date ou quel montant dois-je chercher ?",
      "لم أجد مصروفًا شخصيًا بهذه المواصفات. ما اسم المورد أو التاريخ أو المبلغ الذي أبحث عنه؟",
    ));
  }
  if (data.length > 1) {
    const question = select(
      lang,
      "J’ai trouvé plusieurs dépenses. Laquelle veux-tu consulter ? Précise la date ou le montant.",
      "وجدت عدة مصاريف. أيّها تقصد؟ حدّد التاريخ أو المبلغ.",
    );
    return {
      text: `${question}\n\n${data.map((e) => `• ${caption(e)}`).join("\n")}`,
      spoken: question,
    };
  }
  const e = data[0];
  const langIndex = lang === "ar" ? 1 : 0;
  const label = (key: keyof typeof fields) => fields[key][langIndex];
  const status = statuses[e.status]?.[langIndex];
  const values: Partial<Record<keyof typeof fields, string | null>> = {
    supplier: clean(e.supplier_name),
    amount:
      e.status === "draft" && e.amount_cents === 0 && !e.foreign_amount_cents
        ? null
        : e.currency !== "MAD" && e.foreign_amount_cents != null
        ? mad(e.foreign_amount_cents).replace(/MAD$/, e.currency) +
          (e.amount_cents > 0 ? ` (${mad(e.amount_cents)})` : "")
        : mad(e.amount_cents),
    date: e.expense_date,
    category: lang === "ar" ? categoryArabic(e.category) : e.category,
    project: clean(e.project),
    reason: clean(e.reason),
    status,
    receipt: e.receipt_path
      ? select(lang, "Joint à la dépense", "مرفق بالمصروف")
      : select(lang, "Aucun justificatif joint", "لا يوجد مستند مرفق"),
    vat: e.vat_cents > 0 ? mad(e.vat_cents) : null,
  };
  if (lookup.field === "decision_reason") {
    if (e.status === "rejected") {
      const { data: events, error: eventError } = await asUser.from(
        "status_events",
      )
        .select("reason").eq("expense_id", e.id).eq("to_status", "rejected")
        .order("created_at", { ascending: false }).order("id", {
          ascending: false,
        })
        .limit(1).overrideTypes<
        { reason: string | null }[],
        { merge: false }
      >();
      if (eventError) return null;
      values.decision_reason = clean(events[0]?.reason ?? "");
    } else if (e.status === "needs_review" && Array.isArray(e.flags)) {
      values.decision_reason = e.flags.flatMap((flag: unknown) =>
        flag && typeof flag === "object" && "message" in flag &&
          typeof flag.message === "string"
          ? [clean(flag.message)]
          : []
      ).filter(Boolean).join(" · ");
    }
  }
  const missing = select(
    lang,
    "Non renseigné dans cette dépense",
    "غير مسجّل في هذا المصروف",
  );
  const rows = lookup.field === "all"
    ? ([
      "supplier",
      "amount",
      "date",
      "category",
      "project",
      "reason",
      "status",
      "receipt",
    ] as const)
      .map((key) => `• **${label(key)}** : ${values[key] || missing}`)
    : [`**${label(lookup.field)}** : ${values[lookup.field] || missing}`];
  if (lookup.field === "decision_reason" && status) {
    rows.unshift(`**${label("status")}** : ${status}`);
  }
  const heading = select(lang, "Dépense", "مصروف");
  return {
    text: `**${heading} · ${caption(e)}**\n\n${rows.join("\n")}`,
    spoken: `${title(e)}. ${rows.join(". ")}`,
  };
}
