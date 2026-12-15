// Sending schedule: which days/hours the queue may send (sendSchedule.ts).
// Dates are built in local time, the same way the sender reads them.

import { describe, it, expect } from 'vitest';
import {
  DEFAULT_SCHEDULE, OPEN_JITTER_MAX_MS, SCHEDULE_RECHECK_MS, SENDING_SCHEDULE_KEY, describeSchedule, fromTimeInput,
  isWithinSchedule, nextWindowStart, readSchedule, scheduleDecision, toTimeInput, validateSchedule,
  type SendingSchedule,
} from './sendSchedule';

// 2026-12-14 is a Monday.
const at = (day: number, h: number, m = 0) => new Date(2026, 11, day, h, m).getTime();
const MON = 14, TUE = 15, SAT = 19, SUN = 20;

/** Mon–Fri 9:00–17:00, weekend off. */
const weekdays: SendingSchedule = {
  enabled: true,
  days: [0, 1, 2, 3, 4, 5, 6].map((d) => ({ on: d >= 1 && d <= 5, start: 9 * 60, end: 17 * 60 })),
};

describe('readSchedule', () => {
  it('defaults to off, with 9am–8pm every day ready to turn on', () => {
    const s = readSchedule({ settings: {} } as never);
    expect(s.enabled).toBe(false);
    expect(s.days).toHaveLength(7);
    expect(s.days.every((d) => d.on && d.start === 540 && d.end === 1200)).toBe(true);
  });

  it('repairs a partial or garbage value per field', () => {
    const s = readSchedule({ settings: { [SENDING_SCHEDULE_KEY]: { enabled: true, days: [{ on: false }, { start: 'x', end: 99999 }] } } } as never);
    expect(s.enabled).toBe(true);
    expect(s.days[0]).toEqual({ on: false, start: 540, end: 1200 });
    expect(s.days[1]).toEqual({ on: true, start: 540, end: 1440 });
    expect(s.days[6]).toEqual(DEFAULT_SCHEDULE.days[6]);
  });

  it('a null store (unreadable) is no schedule', () => {
    expect(readSchedule(null).enabled).toBe(false);
  });
});

describe('isWithinSchedule', () => {
  it('a disabled schedule always sends — the 3am send still happens when it is off', () => {
    expect(isWithinSchedule({ ...weekdays, enabled: false }, at(MON, 3))).toBe(true);
  });

  it('holds at 3am and 11pm, sends during the day', () => {
    expect(isWithinSchedule(weekdays, at(MON, 3))).toBe(false);
    expect(isWithinSchedule(weekdays, at(MON, 23))).toBe(false);
    expect(isWithinSchedule(weekdays, at(MON, 9))).toBe(true);
    expect(isWithinSchedule(weekdays, at(MON, 16, 59))).toBe(true);
    expect(isWithinSchedule(weekdays, at(MON, 17))).toBe(false); // end is exclusive
  });

  it('a day that is off never sends', () => {
    expect(isWithinSchedule(weekdays, at(SAT, 12))).toBe(false);
  });
});

describe('nextWindowStart', () => {
  it('inside a window is now', () => {
    expect(nextWindowStart(weekdays, at(MON, 10))).toBe(at(MON, 10));
  });
  it('before the window: today at the start', () => {
    expect(nextWindowStart(weekdays, at(MON, 3))).toBe(at(MON, 9));
  });
  it('after the window: tomorrow at the start', () => {
    expect(nextWindowStart(weekdays, at(MON, 23))).toBe(at(TUE, 9));
  });
  it('skips days that are off — Saturday waits for Monday', () => {
    expect(nextWindowStart(weekdays, at(SAT, 12))).toBe(at(MON + 7, 9));
    expect(nextWindowStart(weekdays, at(SUN, 23))).toBe(at(MON + 7, 9));
  });
  it('no day on: never', () => {
    expect(nextWindowStart({ ...weekdays, days: weekdays.days.map((d) => ({ ...d, on: false })) }, at(MON, 3))).toBeUndefined();
  });
});

describe('scheduleDecision', () => {
  const half = () => 0.5;

  it('inside the window with no pending wait: send', () => {
    expect(scheduleDecision(weekdays, at(MON, 10), undefined)).toEqual({ send: true });
  });

  it('outside: wait for the opening plus jitter, re-checking every few minutes', () => {
    const d = scheduleDecision(weekdays, at(MON, 3), undefined, half);
    expect(d.send).toBe(false);
    if (d.send) return;
    expect(d.until).toBe(at(MON, 9) + OPEN_JITTER_MAX_MS / 2);
    expect(d.recheckIn).toBe(SCHEDULE_RECHECK_MS);
  });

  it('keeps the same jittered time across passes rather than re-rolling it', () => {
    const first = scheduleDecision(weekdays, at(MON, 3), undefined, half);
    if (first.send) throw new Error('expected wait');
    const again = scheduleDecision(weekdays, at(MON, 4), first.until, () => 0);
    expect(again).toMatchObject({ send: false, until: first.until });
  });

  it('serves the opening jitter once the window opens, then sends', () => {
    const until = at(MON, 9, 7);
    expect(scheduleDecision(weekdays, at(MON, 9, 1), until)).toMatchObject({ send: false, until });
    expect(scheduleDecision(weekdays, at(MON, 9, 7), until)).toEqual({ send: true });
  });

  it('an edited schedule is not stuck on an old, far-off opening', () => {
    // Waiting for Tuesday 9am, then the user allows Monday evenings too.
    const stale = at(TUE, 9, 5);
    const evenings = { ...weekdays, days: weekdays.days.map((d) => ({ ...d, end: 22 * 60 })) };
    expect(scheduleDecision(evenings, at(MON, 18), stale)).toEqual({ send: true });
    // And re-rolls when the stale wait belongs to a different opening.
    const earlier = { ...weekdays, days: weekdays.days.map((d) => ({ ...d, start: 7 * 60 })) };
    const d = scheduleDecision(earlier, at(MON, 23), stale, () => 0);
    expect(d).toMatchObject({ send: false, until: at(TUE, 7) });
  });

  it('no day on: waits without an end time and keeps re-checking', () => {
    const none = { ...weekdays, days: weekdays.days.map((d) => ({ ...d, on: false })) };
    expect(scheduleDecision(none, at(MON, 10), undefined)).toEqual({ send: false, until: undefined, recheckIn: SCHEDULE_RECHECK_MS });
  });
});

describe('validation and wording', () => {
  it('needs at least one day, and an end after the start', () => {
    expect(validateSchedule(weekdays)).toBeNull();
    expect(validateSchedule({ ...weekdays, days: weekdays.days.map((d) => ({ ...d, on: false })) })).toMatch(/at least one day/);
    const bad = { ...weekdays, days: weekdays.days.map((d, i) => (i === 1 ? { ...d, end: 8 * 60 } : d)) };
    expect(validateSchedule(bad)).toMatch(/Monday/);
    expect(validateSchedule({ ...bad, enabled: false })).toBeNull();
  });

  it('describes the schedule in one line', () => {
    expect(describeSchedule({ ...weekdays, enabled: false })).toBe('Sends any time of day');
    expect(describeSchedule(weekdays)).toBe('Sends Mon, Tue, Wed, Thu, Fri, 9:00 AM–5:00 PM');
    expect(describeSchedule({ ...DEFAULT_SCHEDULE, enabled: true })).toBe('Sends every day, 9:00 AM–8:00 PM');
  });

  it('round-trips time inputs', () => {
    expect(toTimeInput(9 * 60 + 5)).toBe('09:05');
    expect(toTimeInput(24 * 60)).toBe('23:59');
    expect(fromTimeInput('20:30')).toBe(20 * 60 + 30);
    expect(Number.isNaN(fromTimeInput(''))).toBe(true);
  });
});
