import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import type {
  Lookup,
  SummaryPeriod,
} from "../whatsapp-webhook/conversation.ts";

const EXPENSE_FIELDS =
  "id,supplier_name,expense_date,amount_cents,vat_cents,currency,foreign_amount_cents,category,project,reason,status,receipt_path,flags";
const PAGE_SIZE = 500;
const LIST_LIMIT = 12;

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

async function policyFacts(asUser: SupabaseClient, category: string) {
  // The same authenticated RLS reads as the policy screen. Never use the
  // service account for the facts supplied to Gemini.
  const company = asUser.from("companies")
    .select("deadline_days,project_required").maybeSingle();
  let rules = asUser.from("policies").select(
    "category,limit_cents,receipt_required",
  );
  if (category) rules = rules.eq("category", category);
  const [
    { data: settings, error: settingsError },
    { data: categories, error: ruleError },
  ] = await Promise.all([company, rules]);
  if (settingsError || ruleError) return null;
  return { settings, categories, currency: "MAD" };
}

async function summaryFacts(
  asUser: SupabaseClient,
  userId: string,
  lookup: Extract<Lookup, { kind: "summary" }>,
  today: string,
) {
  const { from, through } = summaryDates(lookup.period, today);
  let after: string | undefined;
  let count = 0;
  let totalCents = 0;
  while (true) {
    let query = asUser.from("expenses").select("id,amount_cents")
      .eq("employee_id", userId).neq("status", "draft")
      .gte("expense_date", from).lte("expense_date", through)
      .order("id").limit(PAGE_SIZE);
    if (lookup.query) query = query.eq("category", lookup.query);
    if (after) query = query.gt("id", after);
    const { data, error } = await query;
    if (error) return null;
    count += data.length;
    totalCents += data.reduce((sum, row) => sum + row.amount_cents, 0);
    if (data.length < PAGE_SIZE) break;
    after = data.at(-1)!.id;
  }
  return {
    from,
    through,
    count,
    total_cents: totalCents,
    currency: "MAD",
    excludes_drafts: true,
  };
}

/** Execute only the validated, read-only lookup chosen by Gemini. */
export async function expenseFacts(
  asUser: SupabaseClient,
  userId: string,
  lookup: Lookup,
  today: string,
) {
  if (lookup.kind === "policy") return policyFacts(asUser, lookup.query);
  if (lookup.kind === "summary") {
    return summaryFacts(asUser, userId, lookup, today);
  }

  let query = asUser.from("expenses").select(EXPENSE_FIELDS).eq(
    "employee_id",
    userId,
  );
  const period = "period" in lookup && lookup.period
    ? summaryDates(lookup.period, today)
    : null;
  if (period) {
    query = query.gte("expense_date", period.from).lte(
      "expense_date",
      period.through,
    );
  }
  if (lookup.kind === "list" && lookup.query) {
    query = query.eq("category", lookup.query);
  }
  if (lookup.kind === "detail") {
    if (lookup.date) query = query.eq("expense_date", lookup.date);
    if (lookup.amountCents !== undefined) {
      query = query.eq("amount_cents", lookup.amountCents);
    }
    if (
      !lookup.query && !lookup.date && lookup.amountCents === undefined &&
      !lookup.latest && !period
    ) {
      return { missing_reference: true, expenses: [] };
    }
  }
  if (lookup.kind !== "list") {
    // Tokenization is only used to construct a safe search filter. It does
    // not classify the message or decide how to reply.
    const terms = lookup.query.match(/[\p{L}\p{N}\p{M}]+/gu)?.slice(0, 8) ?? [];
    for (const term of terms) {
      query = query.or(
        ["supplier_name", "category", "project", "reason"].map((column) =>
          `${column}.ilike.*${term}*`
        ).join(","),
      );
    }
  }
  const latest = lookup.kind === "detail" && lookup.latest;
  const limit = latest ? 1 : LIST_LIMIT;
  const { data, error } = await query
    .order("expense_date", { ascending: false, nullsFirst: false })
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(latest ? 1 : limit + 1).overrideTypes<Expense[], { merge: false }>();
  if (error) return null;

  const expenses = data.slice(0, limit).map((
    { id: _id, receipt_path, flags, ...fields },
  ) => ({
    ...fields,
    supplier_name: fields.supplier_name.slice(0, 150),
    project: fields.project.slice(0, 120),
    has_receipt: Boolean(receipt_path),
    review_notes: lookup.kind === "detail" &&
        (lookup.field === "all" || lookup.field === "decision_reason") &&
        Array.isArray(flags)
      ? flags.flatMap((flag: unknown) =>
        flag && typeof flag === "object" && "message" in flag &&
          typeof flag.message === "string"
          ? [flag.message.slice(0, 300)]
          : []
      ).slice(0, 6)
      : undefined,
  }));

  let decisionReason: string | null = null;
  if (
    lookup.kind === "detail" &&
    (lookup.field === "all" || lookup.field === "decision_reason") &&
    data.length === 1 && data[0].status === "rejected"
  ) {
    const { data: events, error: eventError } = await asUser.from(
      "status_events",
    )
      .select("reason").eq("expense_id", data[0].id).eq("to_status", "rejected")
      .order("created_at", { ascending: false }).order("id", {
        ascending: false,
      })
      .limit(1).overrideTypes<{ reason: string | null }[], { merge: false }>();
    if (eventError) return null;
    decisionReason = events[0]?.reason?.slice(0, 300) ?? null;
  }
  return {
    period,
    expenses,
    truncated: data.length > limit,
    ambiguous: lookup.kind === "detail" && expenses.length > 1,
    decision_reason: decisionReason,
    accounting_currency: "MAD",
  };
}
