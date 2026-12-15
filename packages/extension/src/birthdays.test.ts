import { describe, it, expect } from 'vitest';
import {
  parseBirthdayPayload, formatBirthday, parseBirthday, indexDirectory, birthdayWrites, isBirthdayOn, birthdaysOn,
  BIRTHDAY_FIELD_ID,
} from './birthdays';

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
});
