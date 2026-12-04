const timeZone = "Africa/Casablanca";
const dateFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const weekdayFormat = new Intl.DateTimeFormat("fr-FR", {
  timeZone,
  weekday: "long",
});

export function moroccoDay(at = new Date()) {
  return dateFormat.format(at);
}

export function moroccoWeekday(at: Date) {
  return weekdayFormat.format(at);
}

/** Explicit relative phrases that the server can resolve without a model. */
export function relativeExpenseDay(message: string, reference: Date) {
  const text = message.normalize("NFKC").replace(
    /[٠-٩۰-۹]/g,
    (digit) => String("٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹".indexOf(digit) % 10),
  ).replace(/\p{M}/gu, "").toLowerCase();
  const offsets = new Set<number>();
  // Avant-hier and il y a ... take priority over simple substrings.
  const rest = text.replace(
    /\bavant[- ]hier\b|\bil y a (\d{1,4}|deux|un) jours?\b|منذ (\d{1,4}) أيام|منذ يومين/gu,
    (_match, french, arabic) => {
      const count = french ?? arabic;
      offsets.add(
        !count || count === "deux" ? 2 : count === "un" ? 1 : Number(count),
      );
      return "";
    },
  );
  if (/\bhier\b|\b(?:l?bare[7h]|lbar[7h])\b|أمس|البارح/u.test(rest)) {
    offsets.add(1);
  }
  if (/\baujourd['’]hui\b|اليوم/u.test(rest)) offsets.add(0);
  if (offsets.size !== 1) return null;
  const day = new Date(moroccoDay(reference) + "T00:00:00.000Z");
  day.setUTCDate(day.getUTCDate() - [...offsets][0]);
  return day.getUTCFullYear() >= 2000 ? day.toISOString().slice(0, 10) : null;
}
