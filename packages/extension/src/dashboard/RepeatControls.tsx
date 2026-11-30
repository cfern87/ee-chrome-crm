// Compose → Start sending → "Repeating": how often, roughly when, and who
// gets it each run. Saved as an action (composeRepeat.ts).

import React from 'react';
import {
  SCHEDULE_OPTIONS, MESSAGE_CAP_OPTIONS, DAILY_MINUTES, MONTH_NAMES, WEEKDAY_NAMES, formatHour, isCalendarMinutes, ordinal,
  type CalendarRule,
} from '../automations';
import { withFrequency, type RepeatDraft } from '../composeRepeat';
import { repeatTooOften } from '../actionMessages';
import { nextRunAt } from '../upcoming';
import { formatDateTime } from './shared';
import { color } from '../ui/tokens';

const selectStyle: React.CSSProperties = { padding: '5px 7px', border: `1px solid ${color.border.control}`, borderRadius: 6, fontSize: 12 };

/** When the action would first run if saved now. */
export function firstRunText(r: RepeatDraft, now = Date.now()): string {
  const next = nextRunAt({ enabled: true, createdAt: now, everyMinutes: r.everyMinutes, calendar: r.calendar, runAtHour: r.runAtHour } as never, undefined, now);
  if (next === null) return '';
  return next <= now ? 'First run: within 5 minutes of saving.' : `First run: about ${formatDateTime(next)}.`;
}

export function RepeatControls({ value, onChange, hasMessage }: {
  value: RepeatDraft;
  onChange: (r: RepeatDraft) => void;
  hasMessage: boolean;
}) {
  const r = value;
  const set = (p: Partial<RepeatDraft>) => onChange({ ...r, ...p });
  const setCal = (calendar: CalendarRule) => set({ calendar });
  const cal = r.calendar;
  const timed = r.everyMinutes === DAILY_MINUTES || isCalendarMinutes(r.everyMinutes);
  const tooOften = repeatTooOften({ everyMinutes: r.everyMinutes, message: { template: hasMessage ? 'x' : '', skipIfUnread: false, dryRun: false, oncePerContact: r.oncePerContact, maxPerRun: r.maxPerRun } });
  const field = (label: string, control: React.ReactNode) => (
    <label style={{ display: 'inline-flex', flexDirection: 'column', gap: 3, fontSize: 11, color: color.text.muted }}>
      {label}
      {control}
    </label>
  );

  return (
    <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'flex-end' }}>
        {field('How often', (
          <select aria-label="How often" value={r.everyMinutes} onChange={(e) => onChange(withFrequency(r, Number(e.target.value)))} style={selectStyle}>
            {SCHEDULE_OPTIONS.filter((o) => o.minutes > 0).map((o) => <option key={o.minutes} value={o.minutes}>{o.label}</option>)}
          </select>
        ))}
        {cal?.every === 'week' && field('On', (
          <select aria-label="Weekday" value={cal.weekday} onChange={(e) => setCal({ every: 'week', weekday: Number(e.target.value) })} style={selectStyle}>
            {[1, 2, 3, 4, 5, 6, 0].map((w) => <option key={w} value={w}>{WEEKDAY_NAMES[w]}</option>)}
          </select>
        ))}
        {cal?.every === 'year' && field('Month', (
          <select aria-label="Month" value={cal.month} onChange={(e) => setCal({ ...cal, month: Number(e.target.value) })} style={selectStyle}>
            {MONTH_NAMES.map((m, i) => <option key={m} value={i}>{m}</option>)}
          </select>
        ))}
        {/* The same choices as the Actions editor: a date, or "the first Monday". */}
        {cal && cal.every !== 'week' && field('Falls on', (
          <select
            aria-label="Falls on"
            value={cal.on.kind}
            onChange={(e) => setCal({ ...cal, on: e.target.value === 'weekday' ? { kind: 'weekday', nth: 1, weekday: 1 } : { kind: 'day', day: 1 } })}
            style={selectStyle}
          >
            <option value="day">A date</option>
            <option value="weekday">A weekday, e.g. the first Monday</option>
          </select>
        ))}
        {cal && cal.every !== 'week' && cal.on.kind === 'day' && field('Day', (
          <select
            aria-label="Day of the month"
            value={cal.on.day}
            onChange={(e) => setCal({ ...cal, on: { kind: 'day', day: Number(e.target.value) } })}
            style={selectStyle}
          >
            {Array.from({ length: 31 }, (_, i) => i + 1).map((n) => <option key={n} value={n}>{ordinal(n)}</option>)}
            <option value={-1}>Last day</option>
          </select>
        ))}
        {cal && cal.every !== 'week' && cal.on.kind === 'weekday' && (() => {
          const on = cal.on;
          return (
            <>
              {field('Which', (
                <select aria-label="Which" value={on.nth} onChange={(e) => setCal({ ...cal, on: { ...on, nth: Number(e.target.value) } })} style={selectStyle}>
                  <option value={1}>First</option>
                  <option value={2}>Second</option>
                  <option value={3}>Third</option>
                  <option value={4}>Fourth</option>
                  <option value={-1}>Last</option>
                </select>
              ))}
              {field('Weekday', (
                <select aria-label="Weekday of the month" value={on.weekday} onChange={(e) => setCal({ ...cal, on: { ...on, weekday: Number(e.target.value) } })} style={selectStyle}>
                  {[1, 2, 3, 4, 5, 6, 0].map((w) => <option key={w} value={w}>{WEEKDAY_NAMES[w]}</option>)}
                </select>
              ))}
            </>
          );
        })()}
        {timed && field('At about', (
          <select
            aria-label="At about"
            value={r.runAtHour ?? ''}
            onChange={(e) => {
              const { runAtHour: _h, ...rest } = r;
              onChange(e.target.value === '' ? rest : { ...rest, runAtHour: Number(e.target.value) });
            }}
            style={selectStyle}
          >
            <option value="">Any time</option>
            {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{formatHour(h)}</option>)}
          </select>
        ))}
      </div>
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'flex-end' }}>
        {field('Who gets it each run', (
          <select aria-label="Who gets it each run" value={r.oncePerContact ? 'new' : 'every'} onChange={(e) => set({ oncePerContact: e.target.value === 'new' })} style={selectStyle}>
            <option value="new">Only people it hasn’t messaged yet</option>
            <option value="every">Everyone who matches, every run</option>
          </select>
        ))}
        {field('At most, per run', (
          <select aria-label="At most, per run" value={r.maxPerRun} onChange={(e) => set({ maxPerRun: Number(e.target.value) })} style={selectStyle}>
            {MESSAGE_CAP_OPTIONS.map((n) => <option key={n} value={n}>{n} contacts</option>)}
          </select>
        ))}
      </div>
      <div style={{ fontSize: 12, color: tooOften ? color.danger.base : color.accent.hover, lineHeight: 1.4 }}>
        {tooOften || (
          <>
            {firstRunText(r)}{' '}
            {r.oncePerContact
              ? 'Each run messages people who match the saved search and haven’t had it from this yet.'
              : 'Each run messages everyone who matches; whoever had it longest ago goes first.'}
            {' '}Repeating sends use your Settings pace, and run on the computer that sends your campaigns.
          </>
        )}
      </div>
    </div>
  );
}
