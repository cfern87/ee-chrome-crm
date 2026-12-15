// Sending schedule (Settings → Behavior → Sending schedule): which days of the
// week, and between which times, the send queue is allowed to send.
//
// Why: Facebook flags accounts that message at hours no person keeps — a steady
// trickle at 3am or 11pm reads as an automated tool. Outside the schedule the
// queue simply waits (nothing is skipped or failed) and picks up when the next
// window opens, a few random minutes after the hour so the start isn't
// clockwork either.
//
// Times are the sending computer's local time. Stored in the CRM store like the
// Sending pace, so it follows you between computers. Pure, so it is unit-tested
// without chrome.

import type { Store } from './storage';

export const SENDING_SCHEDULE_KEY = 'sendingSchedule';

/** One weekday's window, as minutes after local midnight. `end` is exclusive. */
export interface DayWindow {
  on: boolean;
  start: number;
  end: number;
}

export interface SendingSchedule {
  enabled: boolean;
  /** Indexed like Date.getDay(): 0 = Sunday … 6 = Saturday. Always 7 entries. */
  days: DayWindow[];
}

export const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
export const DAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const DAY_MIN = 24 * 60;

/** Off until turned on, but pre-filled with a human day: 9am–8pm, every day. */
export const DEFAULT_SCHEDULE: SendingSchedule = {
  enabled: false,
  days: Array.from({ length: 7 }, () => ({ on: true, start: 9 * 60, end: 20 * 60 })),
};

/** Random delay added when a window opens, so sending doesn't start on the dot. */
export const OPEN_JITTER_MAX_MS = 15 * 60_000;

/** Outside the schedule the queue re-checks at least this often, so an edit lands. */
export const SCHEDULE_RECHECK_MS = 5 * 60_000;

function clampMin(v: unknown, fallback: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback;
  return Math.min(DAY_MIN, Math.max(0, Math.round(v)));
}

/** The saved schedule, repaired per field so a partial or older value can't break the sender. */
export function readSchedule(store: Pick<Store, 'settings'> | undefined | null): SendingSchedule {
  const raw = (store?.settings as Record<string, unknown> | undefined)?.[SENDING_SCHEDULE_KEY] as Partial<SendingSchedule> | undefined;
  const rawDays = Array.isArray(raw?.days) ? raw!.days : [];
  return {
    enabled: raw?.enabled === true,
    days: DEFAULT_SCHEDULE.days.map((d, i) => {
      const r = rawDays[i] as Partial<DayWindow> | undefined;
      return {
        on: typeof r?.on === 'boolean' ? r.on : d.on,
        start: clampMin(r?.start, d.start),
        end: clampMin(r?.end, d.end),
      };
    }),
  };
}

/** Why a schedule can't be saved, or null. */
export function validateSchedule(s: SendingSchedule): string | null {
  if (!s.enabled) return null;
  if (!s.days.some((d) => d.on)) return 'Pick at least one day, or turn the schedule off.';
  for (let i = 0; i < 7; i++) {
    const d = s.days[i];
    if (d.on && d.end <= d.start) return `${DAY_NAMES[i]}: the end time has to be after the start time.`;
  }
  return null;
}

/** Whether the queue may send at `at` (local time). A disabled schedule always may. */
export function isWithinSchedule(s: SendingSchedule, at: number): boolean {
  if (!s.enabled) return true;
  const d = new Date(at);
  const w = s.days[d.getDay()];
  if (!w?.on || w.end <= w.start) return false;
  const m = d.getHours() * 60 + d.getMinutes();
  return m >= w.start && m < w.end;
}

/**
 * When the next window opens after `now` (epoch ms, local time), or undefined
 * when no day can ever send. Already inside a window → `now`.
 */
export function nextWindowStart(s: SendingSchedule, now: number): number | undefined {
  if (isWithinSchedule(s, now)) return now;
  const base = new Date(now);
  for (let offset = 0; offset <= 7; offset++) {
    const day = new Date(base.getFullYear(), base.getMonth(), base.getDate() + offset);
    const w = s.days[day.getDay()];
    if (!w?.on || w.end <= w.start) continue;
    const open = new Date(day.getFullYear(), day.getMonth(), day.getDate(), Math.floor(w.start / 60), w.start % 60).getTime();
    if (open > now) return open;
  }
  return undefined;
}

/** "9:00 AM" */
export function formatMinutes(m: number): string {
  const h = Math.floor(m / 60) % 24;
  const mm = m % 60;
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${String(mm).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}

/** "HH:MM" for <input type="time">. */
export function toTimeInput(m: number): string {
  const c = Math.min(DAY_MIN - 1, m);
  return `${String(Math.floor(c / 60)).padStart(2, '0')}:${String(c % 60).padStart(2, '0')}`;
}

/** "HH:MM" from <input type="time"> → minutes; NaN when empty or malformed. */
export function fromTimeInput(v: string): number {
  const m = /^(\d{1,2}):(\d{2})/.exec(v);
  if (!m) return NaN;
  return Number(m[1]) * 60 + Number(m[2]);
}

/** A one-line summary: "Sends Mon–Fri 9:00 AM–8:00 PM" style, or "any time". */
export function describeSchedule(s: SendingSchedule): string {
  if (!s.enabled) return 'Sends any time of day';
  const on = s.days.map((d, i) => ({ ...d, i })).filter((d) => d.on);
  if (!on.length) return 'Never sends';
  const sameHours = on.every((d) => d.start === on[0].start && d.end === on[0].end);
  if (sameHours) {
    const days = on.length === 7 ? 'every day' : on.map((d) => DAY_SHORT[d.i]).join(', ');
    return `Sends ${days}, ${formatMinutes(on[0].start)}–${formatMinutes(on[0].end)}`;
  }
  return `Sends ${on.map((d) => `${DAY_SHORT[d.i]} ${formatMinutes(d.start)}–${formatMinutes(d.end)}`).join('; ')}`;
}

/** `send` false: hold until `until` (undefined = no window ever opens), checking again within `recheckIn` ms. */
export interface ScheduleDecision {
  send: boolean;
  until?: number;
  recheckIn?: number;
}

/**
 * The sender's decision for one pass.
 *  - `send`: inside the schedule and past any opening jitter.
 *  - `wait`: hold until `until` (the window opening plus jitter); re-check by `recheckIn`.
 *
 * `prevWait` is the wait recorded last pass. Once a window opens we keep
 * serving that wait's jitter, but only when it is no further away than the
 * jitter could be — an edited schedule never leaves the queue stuck on an old
 * opening time.
 */
export function scheduleDecision(
  s: SendingSchedule,
  now: number,
  prevWait: number | undefined,
  rand: () => number = Math.random,
): ScheduleDecision {
  if (isWithinSchedule(s, now)) {
    if (prevWait && prevWait > now && prevWait - now <= OPEN_JITTER_MAX_MS) {
      return { send: false, until: prevWait, recheckIn: Math.min(prevWait - now, SCHEDULE_RECHECK_MS) };
    }
    return { send: true };
  }
  const open = nextWindowStart(s, now);
  if (open === undefined) return { send: false, until: undefined, recheckIn: SCHEDULE_RECHECK_MS };
  // Keep last pass's jittered time if it still belongs to this same opening.
  const until = prevWait && prevWait >= open && prevWait - open <= OPEN_JITTER_MAX_MS
    ? prevWait
    : open + Math.floor(rand() * OPEN_JITTER_MAX_MS);
  return { send: false, until, recheckIn: Math.max(1_000, Math.min(until - now, SCHEDULE_RECHECK_MS)) };
}
