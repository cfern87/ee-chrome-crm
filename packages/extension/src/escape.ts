// Output encoding for the string-built UI (the Messenger panel, help pages).
//
// WHY ONE MODULE: the panel used to escape by round-tripping through a text
// node (`textContent` → `innerHTML`). That escapes & < > but NOT quotes, and
// the same helper was used inside double-quoted attributes, so a tag, group,
// preset or team-workspace name containing `"` could add attributes of its own
// to the panel. Team members, imports and Drive sync all supply those names.
// See docs/SECURITY_REVIEW_2026-12-03.md (B1, B2, B6, B10).

/** Escape for HTML text AND quoted attribute values (both quote styles). */
export function escapeHtml(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

/** True for a #rgb / #rgba / #rrggbb / #rrggbbaa colour and nothing else. */
export function isHexColor(c: unknown): c is string {
  return typeof c === 'string' && HEX_COLOR.test(c.trim());
}

/**
 * A colour safe to put inside `style="…"` or `value="…"`: the input when it is
 * a plain hex colour, otherwise `fallback`. Everything stored as a colour goes
 * through this before reaching markup.
 */
export function safeColor(c: unknown, fallback = '#6b7280'): string {
  return isHexColor(c) ? (c as string).trim() : fallback;
}

/**
 * A link target safe for `href`: http(s) and mailto only. Anything else
 * (javascript:, data:, vbscript:, relative junk) returns undefined so the
 * caller renders plain text instead of a link.
 */
export function safeHref(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const s = raw.trim();
  if (!s) return undefined;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return undefined;
  }
  return u.protocol === 'https:' || u.protocol === 'http:' || u.protocol === 'mailto:' ? u.href : undefined;
}

/** Ids we generate are short and plain; anything else is refused as a key. */
const SAFE_ID = /^[A-Za-z0-9_:.@|-]{1,200}$/;
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isSafeId(id: unknown): id is string {
  return typeof id === 'string' && SAFE_ID.test(id) && !RESERVED_KEYS.has(id);
}

/** A value for a double-quoted CSS attribute selector: [data-x="…"]. */
export function cssAttrValue(s: unknown): string {
  return String(s ?? '').replace(/["\\]/g, '\\$&').replace(/\n/g, '\\a ');
}
