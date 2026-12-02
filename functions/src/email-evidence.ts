import { cleanText } from "./email-content";

const FORWARD_MARKER = /^-{2,}[ \t]*(?:forwarded|original) message[ \t]*-{2,}[ \t]*$/im;
const CURRENCIES = new Set((Intl as unknown as { supportedValuesOf: (key: string) => string[] }).supportedValuesOf("currency"));
let months: Map<string, number> | undefined;
function monthNumber(name: string): number | undefined {
  if (!months) {
    months = new Map();
    for (const locale of ["en", "fr", "es", "de", "pt", "it", "nl", "sw"]) {
      for (const month of ["short", "long"] as const) {
        const formatter = new Intl.DateTimeFormat(locale, { month, timeZone: "UTC" });
        for (let index = 0; index < 12; index++) {
          months.set(formatter.format(new Date(Date.UTC(2024, index, 1))).replace(/\./g, "").toLowerCase(), index + 1);
        }
      }
    }
    months.set("sept", 9);
  }
  return months.get(name.replace(/\./g, "").toLowerCase());
}

/** Forwarding headers describe delivery, never the underlying transaction. */
export function emailEvidenceBody(text: string): string {
  const sections = cleanText(text).split(FORWARD_MARKER);
  return sections.map((section, index) => {
    if (sections.length > 1 && index === 0) return "";
    if (index === 0 && !/^From:/i.test(section.trimStart())) return section;
    const lines = section.trimStart().split("\n");
    while (lines.length && /^(?:From|Date|Sent|Subject|To|Cc|Bcc):|^\s*$/i.test(lines[0])) lines.shift();
    return lines.join("\n");
  }).join("\n").trim();
}

export function quotedEmailEvidence(value: unknown, text: string): string | undefined {
  if (typeof value !== "string" || value.length > 500 || !value.trim()) return undefined;
  const normalize = (s: string) => cleanText(s).replace(/[|*\s]+/g, " ").trim().toLowerCase();
  const quote = normalize(value);
  return quote && normalize(text).includes(quote) ? value.trim() : undefined;
}

/** Inspect the actual source clause even when AI quotes only a bare value. */
export function emailEvidenceContext(quote: string, body: string): string {
  const normalize = (s: string) => cleanText(s).replace(/[|*\s]+/g, " ").trim().toLowerCase();
  const lines = body.split(/\n+/).map(normalize).filter(Boolean);
  const joined = lines.join(" ");
  const needle = normalize(quote);
  if (!needle || !lines.length) return "";
  const contexts = new Set<string>();
  const ranges = new Set<string>();
  let firstLine = 0, offset = 0;
  let start = joined.indexOf(needle);
  while (start >= 0) {
    while (firstLine < lines.length - 1 && offset + lines[firstLine].length <= start) {
      offset += lines[firstLine++].length + 1;
    }
    let lastLine = firstLine, end = offset + lines[firstLine].length;
    while (lastLine < lines.length - 1 && end < start + needle.length) end += lines[++lastLine].length + 1;
    const range = `${firstLine}:${lastLine}`;
    if (!ranges.has(range)) {
      ranges.add(range);
      const contextStart = !/\p{L}/u.test(lines[firstLine]) && firstLine > 0 ? firstLine - 1 : firstLine;
      contexts.add(lines.slice(contextStart, lastLine + 1).join(" "));
    }
    start = joined.indexOf(needle, start + needle.length);
  }
  return [...contexts].join("\n");
}

/** Parse calendar components, not Date's permissive rollover or local timezone. */
export function emailEvidenceDates(text: string, usFormat = false): string[] {
  const found = new Set<string>();
  const add = (y: number, m: number, d: number) => {
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (y >= 1990 && y <= 2100 && dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d) {
      found.add(dt.toISOString().slice(0, 10));
    }
  };
  for (const match of text.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) add(+match[1], +match[2], +match[3]);
  for (const match of text.matchAll(/\b(\d{1,2})[/-](\d{1,2})[/-](\d{4})\b/g)) {
    const a = +match[1], b = +match[2];
    if (a > 12) add(+match[3], b, a);
    else if (b > 12 || usFormat || a === b) add(+match[3], a, b);
  }
  for (const match of text.matchAll(/([\p{L}.]+)[ \t]+(\d{1,2})(?:st|nd|rd|th|er)?,?[ \t]+(\d{4})\b/giu)) {
    const month = monthNumber(match[1]);
    if (month) add(+match[3], month, +match[2]);
  }
  for (const match of text.matchAll(/\b(\d{1,2})(?:st|nd|rd|th|er)?[ \t]+(?:de[ \t]+)?([\p{L}.]+),?[ \t]+(?:de[ \t]+)?(\d{4})\b/giu)) {
    const month = monthNumber(match[2]);
    if (month) add(+match[3], month, +match[1]);
  }
  return [...found];
}

// These vetoes protect financial meaning; positive wording is interpreted by AI,
// rather than requiring each merchant to use one of our preferred labels.
export function unrelatedAmountEvidence(quote: string): boolean {
  return /\b(?:subtotal|balance|rewards?|cashback|tracking|confirmation number|payment id|card number|amount due|minimum payment|scheduled|pending|authorization|declined|failed|unsuccessful|not (?:paid|charged|received)|could not (?:charge|collect|process))\b/i.test(quote);
}

export function unrelatedDateEvidence(quote: string): boolean {
  return /^(?:From|Sent|Subject|To|Cc):/im.test(quote)
    || /\b(?:forwarded|delivery|shipping|estimated|expected|scheduled|available|availability|payout|due date|payment due)\b/i.test(quote);
}

/** Match whole numeric tokens so 25 cannot be grounded in an ID or in 125.00. */
export function emailEvidenceNumbers(quote: string): string[] {
  const money = quote.replace(/\b[A-Z]{3}(?=\d)|(?<=\d)[A-Z]{3}\b/gi, code => CURRENCIES.has(code.toUpperCase()) ? " " : code);
  return [...money.matchAll(/(?<![\p{L}\p{N}.,-])\d+(?:[.,]\d+)*(?![\p{L}\p{N}]|[.,/-]\d)/gu)].map(match => match[0]);
}
