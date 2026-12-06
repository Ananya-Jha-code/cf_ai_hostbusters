// Opaque list cursors (DESIGN §11). Pure. A cursor is base64url (no
// padding) of the JSON array [created_at, id], the key the list is ordered
// by. Clients must treat it as opaque; anything that does not decode to
// exactly two non-negative safe integers is refused.

export interface Cursor {
  createdAt: number;
  id: number;
}

const MAX_CURSOR_CHARS = 64;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

export function encodeCursor(cursor: Cursor): string {
  return btoa(JSON.stringify([cursor.createdAt, cursor.id]))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

export function decodeCursor(
  text: string
): { ok: true; cursor: Cursor } | { ok: false } {
  if (
    text.length === 0 ||
    text.length > MAX_CURSOR_CHARS ||
    !BASE64URL.test(text)
  ) {
    return { ok: false };
  }
  let value: unknown;
  try {
    const padded = text.replaceAll("-", "+").replaceAll("_", "/");
    value = JSON.parse(
      atob(padded + "=".repeat((4 - (padded.length % 4)) % 4))
    );
  } catch {
    return { ok: false };
  }
  if (!Array.isArray(value) || value.length !== 2 || !value.every(isUint)) {
    return { ok: false };
  }
  return { ok: true, cursor: { createdAt: value[0], id: value[1] } };
}

function isUint(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}
