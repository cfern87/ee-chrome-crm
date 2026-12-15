import { describe, it, expect } from 'vitest';
import {
  parseBirthdayPayload, formatBirthday, parseBirthday, indexDirectory, birthdayWrites, isBirthdayOn, birthdaysOn,
  BIRTHDAY_FIELD_ID, parseBirthdayText, toDirectory, directoryEntries, birthdayScanDue, birthdayTriggerHits,
  markBirthdayFired, onceThisYear, upcomingBirthdays, BIRTHDAY_RESCAN_MS,
} from './birthdays';
import { normalizeAutomation, describeTriggers } from './automations';

const node = (id: string, url: string, month: number, day: number, year: number | null) =>
  ({ __typename: 'User', id, profile_url: url, url, name: 'N' + id, profile_picture: { uri: 'x' }, birthdate: { day, month, year } });

const payload = [
  'for (;;);' + JSON.stringify({ data: { viewer: { all_friends_by_birthday_month: { edges: [{ node: { friends: { edges: [
    { node: node('111', 'https://www.facebook.com/jane.doe', 3, 14, 1982) },
    { node: node('222', 'https://www.facebook.com/profile.php?id=222', 2, 29, null) },
  ] } } }] } } } }),
  'not json',
  JSON.stringify({ label: 'x', data: { birthdate: { day: 1, month: 1 } } }),
].join('\n');

const store = (convs: Record<string, any>, withField = true) => ({
  conversations: convs,
  fieldDefs: withField ? { [BIRTHDAY_FIELD_ID]: { id: BIRTHDAY_FIELD_ID, name: 'Birthday', type: 'date', order: 0, createdAt: 0 } } : {},
} as any);

describe('birthdays', () => {
  it('parses Facebook birthday payloads', () => {
    const m = parseBirthdayPayload(payload);
    expect(m.size).toBe(2);
    expect(m.get('111')).toMatchObject({ month: 3, day: 14, year: 1982 });
    expect(m.get('222')).toMatchObject({ month: 2, day: 29, year: null });
  });

  it('round-trips the stored value, unknown year included', () => {
    expect(formatBirthday({ month: 2, day: 29, year: null })).toBe('1904-02-29');
    expect(parseBirthday('1904-02-29')).toEqual({ month: 2, day: 29, year: null });
    expect(parseBirthday('1982-03-14')).toEqual({ month: 3, day: 14, year: 1982 });
    expect(parseBirthday('garbage')).toBeNull();
  });

  it('matches by vanity profile url, fbid, and chat link; never overwrites a different date', () => {
    const dir = indexDirectory(parseBirthdayPayload(payload).values());
    const s = store({
      a: { id: 'a', participantId: 'a', profileUrl: 'https://www.facebook.com/Jane.Doe' },
      b: { id: 'x', participantId: 'x', chatUrl: 'https://www.facebook.com/messages/t/222/' },
      c: { id: '111', participantId: '111', customFields: { [BIRTHDAY_FIELD_ID]: '1990-07-04' } },
      d: { id: 'zzz', participantId: 'zzz' },
    });
    expect(birthdayWrites(s, dir)).toEqual([
      { conversationId: 'a', value: '1982-03-14' },
      { conversationId: 'b', value: '1904-02-29' },
    ]);
  });

  it('upgrades a year-unknown value when the year turns up', () => {
    const dir = indexDirectory(parseBirthdayPayload(payload).values());
    const s = store({ c: { id: '111', participantId: '111', customFields: { [BIRTHDAY_FIELD_ID]: '1904-03-14' } } });
    expect(birthdayWrites(s, dir)).toEqual([{ conversationId: 'c', value: '1982-03-14' }]);
  });

  it('writes nothing until the Birthday field exists', () => {
    const dir = indexDirectory(parseBirthdayPayload(payload).values());
    expect(birthdayWrites(store({ a: { id: '111', participantId: '111' } }, false), dir)).toEqual([]);
  });

  it('celebrates Feb 29 on Feb 28 in non-leap years', () => {
    const b = { month: 2, day: 29, year: null };
    expect(isBirthdayOn(b, new Date(2027, 1, 28))).toBe(true);
    expect(isBirthdayOn(b, new Date(2028, 1, 28))).toBe(false);
    expect(isBirthdayOn(b, new Date(2028, 1, 29))).toBe(true);
  });

  it('lists today’s birthdays, skipping archived contacts', () => {
    const s = store({
      a: { id: 'a', customFields: { [BIRTHDAY_FIELD_ID]: '1982-12-15' } },
      b: { id: 'b', archived: true, customFields: { [BIRTHDAY_FIELD_ID]: '1904-12-15' } },
      c: { id: 'c', customFields: { [BIRTHDAY_FIELD_ID]: '1904-12-16' } },
    });
    expect(birthdaysOn(s, new Date(2026, 11, 15))).toEqual(['a']);
  });

  it('falls back to reading page source that is not clean JSON', () => {
    const html = '<script>x({"__typename":"User","id":"333","url":"https:\\/\\/www.facebook.com\\/sam.x","name":"Sam","profile_picture":{"uri":"u"},"birthdate":{"day":5,"month":6,"text":"June 5","year":null}})</script>';
    expect(parseBirthdayText(html).get('333')).toMatchObject({ month: 6, day: 5, year: null, url: 'https://www.facebook.com/sam.x', name: 'Sam' });
  });

  it('keeps the directory compact and readable', () => {
    const entries = [...parseBirthdayPayload(payload).values()];
    const back = directoryEntries(toDirectory(entries, 5));
    expect(back.map((e) => [e.id, e.month, e.day, e.year]).sort((x, y) => String(x[0]).localeCompare(String(y[0])))).toEqual([['111', 3, 14, 1982], ['222', 2, 29, null]]);
    expect(directoryEntries(null)).toEqual([]);
  });

  it('scans weekly, retries a failure after a wait, never twice at once', () => {
    const now = 10 * BIRTHDAY_RESCAN_MS;
    expect(birthdayScanDue(null, null, now)).toBe(true);
    expect(birthdayScanDue(null, { scannedAt: now - 1000, rows: [] }, now)).toBe(false);
    expect(birthdayScanDue(null, { scannedAt: now - BIRTHDAY_RESCAN_MS, rows: [] }, now)).toBe(true);
    expect(birthdayScanDue({ running: true, startedAt: now - 60_000 }, null, now)).toBe(false);
    expect(birthdayScanDue({ running: false, error: 'x', finishedAt: now - 60_000 }, null, now)).toBe(false);
  });

  it('fires each birthday action once per contact per year, from its hour', () => {
    const s = store({ a: { id: 'a', customFields: { [BIRTHDAY_FIELD_ID]: '1904-12-15' } } });
    const acts = [{ id: 'A', enabled: true, onBirthday: true, birthdayHour: 9 }, { id: 'B', enabled: false, onBirthday: true }];
    expect(birthdayTriggerHits(s, acts, {}, new Date(2026, 11, 15, 8))).toEqual([]);
    expect(birthdayTriggerHits(s, acts, {}, new Date(2026, 11, 15, 10))).toEqual([{ automationId: 'A', ids: ['a'] }]);
    const fired = markBirthdayFired({ 'A|old': 2020 }, 'A', ['a'], 2026);
    expect(fired).toEqual({ 'A|a': 2026 });
    expect(birthdayTriggerHits(s, acts, fired, new Date(2026, 11, 15, 10))).toEqual([]);
    expect(birthdayTriggerHits(s, acts, fired, new Date(2027, 11, 15, 10))).toEqual([{ automationId: 'A', ids: ['a'] }]);
  });

  it('treats "once per contact" as once a year', () => {
    const now = Date.UTC(2026, 11, 15);
    const last = new Map([['recent', now - 10 * 86_400_000], ['lastYear', now - 365 * 86_400_000]]);
    expect([...onceThisYear(new Set(['recent', 'lastYear', 'unknown']), last, now)]).toEqual(['recent']);
  });

  it('lists the next birthdays soonest first', () => {
    const s = store({
      a: { id: 'a', customFields: { [BIRTHDAY_FIELD_ID]: '1990-12-20' } },
      b: { id: 'b', customFields: { [BIRTHDAY_FIELD_ID]: '1904-12-15' } },
      c: { id: 'c', customFields: { [BIRTHDAY_FIELD_ID]: '1904-03-01' } },
    });
    expect(upcomingBirthdays(s, new Date(2026, 11, 15), 30).map((u) => [u.id, u.inDays])).toEqual([['b', 0], ['a', 5]]);
  });

  it('keeps the birthday trigger on an action through a save, and names it', () => {
    const a = normalizeAutomation({ id: 'x', name: 'Greet', kind: 'search', onBirthday: true, birthdayHour: 8, steps: [], tagTriggers: [] })!;
    expect(a.onBirthday).toBe(true);
    expect(a.birthdayHour).toBe(8);
    expect(describeTriggers(a, { tags: {}, savedSearches: {} } as any).join()).toMatch(/birthday/i);
    const b = normalizeAutomation({ id: 'y', name: 'x', kind: 'search', onBirthday: false, birthdayHour: 99, steps: [], tagTriggers: [] })!;
    expect(b.onBirthday).toBeUndefined();
    expect(b.birthdayHour).toBeUndefined();
  });
});
