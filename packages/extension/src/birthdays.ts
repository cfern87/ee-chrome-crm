// Birthdays (BETA) — the pure half: reading Facebook's birthday data, matching
// it to contacts, and deciding whose birthday is today. No DOM, no chrome APIs.
//
// WHERE THE DATA COMES FROM. Measured live 2026-12-15 on
// facebook.com/events/birthdays (4,048 friends):
//   * The page's inline JSON carries ~3 months (today, recent, upcoming:
//     Dec–Feb on that date, 965 friends) as User nodes with
//     "birthdate":{"day":14,"month":12,"year":1982|null}.
//   * The other months arrive only as the page scrolls, in Facebook's own
//     GraphQL XHR responses (newline-separated JSON, ~1 MB each, root
//     data.viewer.all_friends_by_birthday_month). They never reach the DOM as
//     dates, so a main-world XHR hook has to forward them.
//   * A User node: { id, profile_url, url, name, profile_picture, birthdate }.
//     ~57% carry a year.
//   * An ordinary profile page has "birthdate" only around the birthday itself
//     (present on the day, absent for a March birthday in December), so it is
//     no source for contacts as they are added. The scan's directory is.

import { profileKey } from './csv';
import type { Store, Conversation } from './storage';

/** Fixed id, so two machines turning the feature on create the same field. */
export const BIRTHDAY_FIELD_ID = 'birthday';
/** Stored when Facebook hides the year. A leap year, so Feb 29 stays valid. */
export const UNKNOWN_BIRTH_YEAR = 1904;

export interface Birthdate { month: number; day: number; year: number | null }

export interface BirthdayEntry extends Birthdate {
  /** Facebook account id (fbid). */
  id: string;
  name?: string;
  /** Profile URL: vanity or profile.php?id=. */
  url?: string;
}

function validDate(month: unknown, day: unknown): boolean {
  return typeof month === 'number' && typeof day === 'number' && month >= 1 && month <= 12 && day >= 1 && day <= 31;
}

/** Every User node with an id and a birthdate, anywhere in a parsed JSON value. */
export function collectBirthdays(value: unknown, out: Map<string, BirthdayEntry> = new Map()): Map<string, BirthdayEntry> {
  const stack: unknown[] = [value];
  while (stack.length) {
    const o = stack.pop();
    if (!o || typeof o !== 'object') continue;
    if (Array.isArray(o)) { for (const v of o) stack.push(v); continue; }
    const rec = o as Record<string, any>;
    const b = rec.birthdate;
    if (b && typeof rec.id === 'string' && /^\d+$/.test(rec.id) && validDate(b.month, b.day)) {
      const year = typeof b.year === 'number' && b.year > 1900 ? b.year : null;
      const prev = out.get(rec.id);
      out.set(rec.id, {
        id: rec.id,
        month: b.month,
        day: b.day,
        year: year ?? prev?.year ?? null,
        name: typeof rec.name === 'string' ? rec.name : prev?.name,
        url: typeof rec.url === 'string' ? rec.url : typeof rec.profile_url === 'string' ? rec.profile_url : prev?.url,
      });
    }
    for (const k in rec) {
      const v = rec[k];
      if (v && typeof v === 'object') stack.push(v);
    }
  }
  return out;
}

/**
 * Birthdays in a GraphQL response body or an inline JSON script: one JSON
 * document per line, optionally behind Facebook's "for (;;);" guard. Lines
 * that aren't JSON are skipped.
 */
export function parseBirthdayPayload(text: string, out: Map<string, BirthdayEntry> = new Map()): Map<string, BirthdayEntry> {
  if (!text || text.indexOf('"birthdate"') < 0) return out;
  for (const raw of text.split('\n')) {
    const line = raw.trim().replace(/^for \(;;\);/, '');
    if (!line || line.indexOf('"birthdate"') < 0) continue;
    try { collectBirthdays(JSON.parse(line), out); } catch { /* not JSON */ }
  }
  return out;
}

/** The stored field value: YYYY-MM-DD, with UNKNOWN_BIRTH_YEAR when hidden. */
export function formatBirthday(b: Birthdate): string {
  const y = b.year ?? UNKNOWN_BIRTH_YEAR;
  return `${String(y).padStart(4, '0')}-${String(b.month).padStart(2, '0')}-${String(b.day).padStart(2, '0')}`;
}

export function parseBirthday(value: string | undefined): Birthdate | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec((value || '').trim());
  if (!m) return null;
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (!validDate(month, day)) return null;
  const year = Number(m[1]);
  return { month, day, year: year === UNKNOWN_BIRTH_YEAR ? null : year };
}

/** The keys a directory entry can be found under (lower case). */
export function entryKeys(e: Pick<BirthdayEntry, 'id' | 'url'>): string[] {
  const keys = [e.id.toLowerCase()];
  const pk = profileKey(e.url);
  if (pk) keys.push(pk);
  return keys;
}

function threadSegment(chatUrl: string | undefined): string | null {
  const m = /\/t\/(?:e2ee\/)?([^/?#]+)/i.exec(chatUrl || '');
  return m ? m[1].toLowerCase() : null;
}

/** The keys a contact can be matched by (lower case). */
export function contactKeys(c: Conversation): string[] {
  const anyc = c as Conversation & { fbUserId?: string; fbUsername?: string; resolvedThreadId?: string };
  const keys = new Set<string>();
  for (const v of [c.id, c.participantId, anyc.resolvedThreadId, anyc.fbUserId, threadSegment(c.chatUrl)]) {
    if (v) keys.add(String(v).toLowerCase());
  }
  const pk = profileKey(c.profileUrl);
  if (pk) keys.add(pk);
  if (anyc.fbUsername) {
    const uk = profileKey(`https://www.facebook.com/${anyc.fbUsername}`);
    if (uk) keys.add(uk);
  }
  return [...keys];
}

export function indexDirectory(entries: Iterable<BirthdayEntry>): Map<string, BirthdayEntry> {
  const idx = new Map<string, BirthdayEntry>();
  for (const e of entries) for (const k of entryKeys(e)) idx.set(k, e);
  return idx;
}

/**
 * The Birthday values to write. Fills an empty field, and upgrades a
 * year-unknown value when the same month/day now comes with a year. Never
 * overwrites a different date: that one was typed by hand.
 */
export function birthdayWrites(
  store: Pick<Store, 'conversations' | 'fieldDefs'>,
  directory: Map<string, BirthdayEntry>,
  onlyIds?: Iterable<string>,
): Array<{ conversationId: string; value: string }> {
  if (!store.fieldDefs[BIRTHDAY_FIELD_ID]) return [];
  const ids = onlyIds ? [...onlyIds] : Object.keys(store.conversations);
  const out: Array<{ conversationId: string; value: string }> = [];
  for (const id of ids) {
    const conv = store.conversations[id];
    if (!conv) continue;
    let hit: BirthdayEntry | undefined;
    for (const k of contactKeys(conv)) { hit = directory.get(k); if (hit) break; }
    if (!hit) continue;
    const current = parseBirthday(conv.customFields?.[BIRTHDAY_FIELD_ID]);
    const value = formatBirthday(hit);
    if (!current) { out.push({ conversationId: id, value }); continue; }
    if (current.year === null && hit.year !== null && current.month === hit.month && current.day === hit.day) {
      out.push({ conversationId: id, value });
    }
  }
  return out;
}

function isLeap(y: number): boolean {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

/** Is `b` celebrated on `date` (local)? Feb 29 birthdays fall on Feb 28 in other years. */
export function isBirthdayOn(b: Birthdate, date: Date): boolean {
  const month = date.getMonth() + 1;
  const day = date.getDate();
  if (b.month === 2 && b.day === 29 && !isLeap(date.getFullYear())) return month === 2 && day === 28;
  return b.month === month && b.day === day;
}

/** Contacts whose birthday is on `date`. */
export function birthdaysOn(store: Pick<Store, 'conversations'>, date: Date): string[] {
  const out: string[] = [];
  for (const [id, conv] of Object.entries(store.conversations)) {
    if (conv.archived) continue;
    const b = parseBirthday(conv.customFields?.[BIRTHDAY_FIELD_ID]);
    if (b && isBirthdayOn(b, date)) out.push(id);
  }
  return out;
}
