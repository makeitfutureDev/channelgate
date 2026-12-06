// Formatting shared by every dashboard page: clocks, ages, dates, counts, money and lists. Pure
// functions (no DOM), so they are tested in Node as well. Dates use the browser's locale and time
// zone; the clocks match the server-rendered Activity pages ("4m 12s", "5m", "8h", "6d").

// A running clock: "42s", "4m 12s", "3h 05m", "2d 4h".
export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor((Number.isFinite(ms) ? ms : 0) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h ${String(minutes % 60).padStart(2, "0")}m` : `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

// One date format per locale and options, built once.
const intlCache = new Map<string, Intl.DateTimeFormat>();
function dateFormat(options: Intl.DateTimeFormatOptions, locale?: string): Intl.DateTimeFormat {
  const key = `${locale ?? ""}|${JSON.stringify(options)}`;
  let format = intlCache.get(key);
  if (!format) { format = new Intl.DateTimeFormat(locale, options); intlCache.set(key, format); }
  return format;
}

// How long ago: "now", "5m", "8h", "6d", then the short date ("Dec 6").
export function formatAgo(stamp: number, now: number = Date.now(), locale?: string): string {
  const minutes = Math.floor((now - stamp) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h`;
  if (minutes < 10_080) return `${Math.floor(minutes / 1440)}d`;
  return formatShortDate(stamp, locale);
}

export function formatShortDate(stamp: number | Date, locale?: string): string {
  return dateFormat({ month: "short", day: "numeric" }, locale).format(stamp);
}

// "Dec 6, 3:04 PM" in the browser's locale.
export function formatDateTime(stamp: number | Date, locale?: string): string {
  return dateFormat({ month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }, locale).format(stamp);
}

export function formatDate(stamp: number | Date, locale?: string): string {
  return dateFormat({ year: "numeric", month: "short", day: "numeric" }, locale).format(stamp);
}

// A whole count with grouping ("12,345").
export function formatCount(value: number, locale?: string): string {
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(Number.isFinite(value) ? value : 0);
}

// A large count compactly: "950", "12.3K", "4.5M".
export function formatCompact(value: number, locale?: string): string {
  return new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 }).format(Number.isFinite(value) ? value : 0);
}

// US dollars: two decimals, four below one cent so small costs do not read as zero.
export function formatUsd(value: number, locale?: string): string {
  const amount = Number.isFinite(value) ? value : 0;
  const digits = amount !== 0 && Math.abs(amount) < 0.01 ? 4 : 2;
  return new Intl.NumberFormat(locale, { style: "currency", currency: "USD", minimumFractionDigits: digits, maximumFractionDigits: digits }).format(amount);
}

// "1 thread", "2 threads"; the plural defaults to the word plus "s".
export function plural(count: number, word: string, many: string = `${word}s`): string {
  return `${count} ${count === 1 ? word : many}`;
}

// "A", "A and B", "A, B and C" (no repeats, empty items dropped).
export function joinList(items: readonly string[], conjunction: string = "and"): string {
  const list = [...new Set(items.map(item => String(item ?? "").trim()).filter(Boolean))];
  if (list.length <= 1) return list[0] ?? "";
  return `${list.slice(0, -1).join(", ")} ${conjunction} ${list.at(-1)}`;
}
