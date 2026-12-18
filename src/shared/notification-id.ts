// Shared by the backend, the renderer, and the Electron main process.
// IDs above Number.MAX_SAFE_INTEGER are canonical unsigned decimal strings.
export type NotificationId = number | string;

const SAFE_MAX = BigInt(Number.MAX_SAFE_INTEGER);

/** Exact unsigned decimal text; never rounds large identifiers through Number. */
export function notificationIdText(value: unknown): string {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0) return "";
    try {
      return BigInt(value).toString();
    } catch {
      return "";
    }
  }
  if (typeof value === "bigint") return value >= 0n ? value.toString() : "";
  if (typeof value !== "string") return "";
  const text = value.trim();
  if (!/^\d+$/.test(text)) return "";
  return text.replace(/^0+(?=\d)/, "");
}

/** Safe integers stay numbers for existing callers; larger IDs stay exact decimal strings. */
export function normalizeNotificationId(value: unknown): NotificationId {
  const text = notificationIdText(value);
  if (!text || text === "0") return 0;
  const integer = BigInt(text);
  return integer <= SAFE_MAX ? Number(integer) : text;
}

export function compareNotificationIds(left: unknown, right: unknown): number {
  const a = notificationIdText(left);
  const b = notificationIdText(right);
  if (a === b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  return a.length === b.length ? (a < b ? -1 : 1) : (a.length < b.length ? -1 : 1);
}

export function newerNotificationId(current: unknown, candidate: unknown): NotificationId {
  const kept = normalizeNotificationId(current);
  const next = normalizeNotificationId(candidate);
  return next !== 0 && compareNotificationIds(next, kept) > 0 ? next : kept;
}
