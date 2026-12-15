// Settings → Behavior → Sending schedule (sendSchedule.ts): the days of the
// week and the hours the send queue may send. Stored in the CRM store like the
// Sending pace, and read by the sender before every send, so a change here
// reaches campaigns already running (within a few minutes if the queue is
// already waiting for a window).

import React, { useEffect, useState } from 'react';
import type { Store, SaveResult } from '../storage';
import {
  DAY_NAMES, DEFAULT_SCHEDULE, SENDING_SCHEDULE_KEY, describeSchedule, fromTimeInput, readSchedule, toTimeInput,
  validateSchedule, type SendingSchedule,
} from '../sendSchedule';
import { Banner, Button, Card, Stack, Text, Toggle, color, space } from '../ui/primitives';

/** Monday first — how a working week reads. */
const DISPLAY_ORDER = [1, 2, 3, 4, 5, 6, 0];

export function SendingScheduleSettings({ store, updateStore }: { store: Store; updateStore: (s: Store) => Promise<SaveResult> }) {
  const saved = readSchedule(store);
  const savedKey = JSON.stringify(saved);
  const [draft, setDraft] = useState<SendingSchedule>(saved);
  const [status, setStatus] = useState<string | null>(null);
  useEffect(() => { setDraft(saved); }, [savedKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const invalid = validateSchedule(draft);
  const dirty = JSON.stringify(draft) !== savedKey;
  const off = !draft.enabled;

  const setDay = (i: number, patch: Partial<SendingSchedule['days'][number]>) =>
    setDraft({ ...draft, days: draft.days.map((d, j) => (j === i ? { ...d, ...patch } : d)) });

  const save = async () => {
    if (invalid) return;
    await updateStore({
      ...store,
      settings: { ...(store.settings as Record<string, unknown>), [SENDING_SCHEDULE_KEY]: draft },
    });
    setStatus(draft.enabled
      ? 'Saved. Sending holds outside these hours and picks up when the next window opens.'
      : 'Saved. Sending can happen at any time of day.');
    window.setTimeout(() => setStatus(null), 4000);
  };

  /** Copy the first ticked day's hours onto every ticked day. */
  const sameHoursForAll = () => {
    const first = DISPLAY_ORDER.map((i) => draft.days[i]).find((d) => d.on);
    if (!first) return;
    setDraft({ ...draft, days: draft.days.map((d) => (d.on ? { ...d, start: first.start, end: first.end } : d)) });
  };

  const timeInput = (i: number, key: 'start' | 'end') => (
    <input
      type="time"
      aria-label={`${DAY_NAMES[i]} ${key === 'start' ? 'from' : 'until'}`}
      value={toTimeInput(draft.days[i][key])}
      disabled={off || !draft.days[i].on}
      onChange={(e) => {
        const m = fromTimeInput(e.target.value);
        if (Number.isFinite(m)) setDay(i, { [key]: m });
      }}
      style={{
        font: 'inherit', fontSize: 13, padding: '4px 6px', borderRadius: 6,
        border: `1px solid ${color.border.control}`, background: color.surface.raised,
      }}
    />
  );

  return (
    <Card style={{ marginBottom: space.md }}>
      <Text as="h3" size="strong" weight="semibold" style={{ margin: 0 }}>Sending schedule</Text>
      <Text as="p" size="small" tone="muted" leading="relaxed" style={{ margin: `${space.xs}px 0 ${space.lg}px` }}>
        The days and hours campaigns may send. Messages going out at 3am or 11pm look like an automated tool to
        Facebook, so outside these hours the queue simply waits — nobody is skipped — and starts again a few random
        minutes after the next window opens. Times are this computer&apos;s local time. {describeSchedule(saved)}.
      </Text>

      <Stack gap="md">
        <Toggle
          label="Only send during these hours"
          checked={draft.enabled}
          onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })}
        />

        <div role="group" aria-label="Sending days and hours" style={{ display: 'grid', gridTemplateColumns: 'auto auto auto auto', gap: `${space.sm}px ${space.md}px`, alignItems: 'center', justifyContent: 'start', opacity: off ? 0.55 : 1 }}>
          {DISPLAY_ORDER.map((i) => (
            <React.Fragment key={i}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, minWidth: 110 }}>
                <input
                  type="checkbox"
                  checked={draft.days[i].on}
                  disabled={off}
                  onChange={(e) => setDay(i, { on: e.target.checked })}
                />
                {DAY_NAMES[i]}
              </label>
              {timeInput(i, 'start')}
              <span style={{ fontSize: 12, color: color.text.muted }}>to</span>
              {draft.days[i].on ? timeInput(i, 'end') : <span style={{ fontSize: 12, color: color.text.muted }}>No sending</span>}
            </React.Fragment>
          ))}
        </div>

        {!off && invalid && <Banner tone="danger" live>{invalid}</Banner>}
        {status && <Banner tone="success" live>{status}</Banner>}

        <Stack direction="row" gap="sm" align="center" wrap>
          <Button variant="primary" onClick={save} disabled={!dirty || !!invalid}>Save schedule</Button>
          <Button variant="ghost" onClick={sameHoursForAll} disabled={off}>Same hours every day</Button>
          <Button
            variant="ghost"
            onClick={() => { setDraft({ ...DEFAULT_SCHEDULE, enabled: draft.enabled }); setStatus(null); }}
            disabled={off}
          >
            Reset hours
          </Button>
        </Stack>
      </Stack>
    </Card>
  );
}
