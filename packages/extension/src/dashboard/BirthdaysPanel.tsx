// Beta → Birthdays. Turns the feature on (which adds the Birthday field to
// this workspace), shows the last Birthdays scan, offers "Scan now", and lists
// the contacts whose birthday is coming up. The scan itself runs in the
// background worker (background.ts, birthdays.ts).

import React, { useEffect, useMemo, useState } from 'react';
import type { Store, SaveResult, CustomFieldDef } from '../storage';
import { touchDef } from '../storage';
import { Banner, Button, Card, Stack, Text, Toggle, space } from '../ui/primitives';
import { sendBg, formatRelativeTime } from './shared';
import { useSyncedPref } from '../ui/prefs';
import {
  BIRTHDAYS_PREF, BIRTHDAY_FIELD_ID, BIRTHDAY_SCAN_KEY, BIRTHDAY_DIRECTORY_KEY, MONTHS_SHORT,
  upcomingBirthdays, type BirthdayScanState,
} from '../birthdays';

interface ScanInfo { state: BirthdayScanState | null; directory: { scannedAt: number | null } }

export function BirthdaysPanel({ store, updateStore, onOpenContact }: {
  store: Store;
  updateStore: (next: Store) => Promise<SaveResult>;
  onOpenContact: (id: string) => void;
}) {
  const [on, setOn] = useSyncedPref<boolean>(BIRTHDAYS_PREF, false);
  const [info, setInfo] = useState<ScanInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filling, setFilling] = useState(false);
  const hasField = !!store.fieldDefs[BIRTHDAY_FIELD_ID];
  const workspace = store.workspace || 'personal';

  const refresh = () => { void sendBg<ScanInfo>({ type: 'GET_BIRTHDAY_SCAN' }).then((r) => { if (r) setInfo(r); }); };
  useEffect(() => {
    refresh();
    const onChanged = (changes: Record<string, unknown>, area: string) => {
      if (area === 'local' && (BIRTHDAY_SCAN_KEY in changes || BIRTHDAY_DIRECTORY_KEY in changes)) refresh();
    };
    try { chrome.storage.onChanged.addListener(onChanged); } catch { /* not in the extension */ }
    return () => { try { chrome.storage.onChanged.removeListener(onChanged); } catch { /* ignore */ } };
  }, []);

  // The field is this workspace's: create it here when the feature is on and it's missing.
  const addField = async () => {
    if (store.fieldDefs[BIRTHDAY_FIELD_ID]) return;
    const ts = Date.now();
    const order = Object.values(store.fieldDefs).reduce((m, d) => Math.max(m, d.order), -1) + 1;
    const def = touchDef<CustomFieldDef>({ id: BIRTHDAY_FIELD_ID, name: 'Birthday', type: 'date', order, showInPanel: true, createdAt: ts }, ts);
    await updateStore({ ...store, fieldDefs: { ...store.fieldDefs, [BIRTHDAY_FIELD_ID]: def } });
  };

  const turn = async (next: boolean) => {
    setOn(next);
    if (next) await addField();
  };

  const scanNow = async () => {
    setError(null);
    const res = await sendBg<{ success: boolean; error?: string }>({ type: 'START_BIRTHDAY_SCAN' });
    if (!res?.success) setError(res?.error || 'Could not start the scan.');
    refresh();
  };

  const fillNow = async () => {
    setFilling(true);
    try { await sendBg({ type: 'FILL_BIRTHDAYS', payload: { workspace } }, 60_000); } finally { setFilling(false); }
  };

  const upcoming = useMemo(() => upcomingBirthdays(store, new Date(), 30), [store]);
  const withBirthday = useMemo(
    () => Object.values(store.conversations).filter((c) => c.customFields?.[BIRTHDAY_FIELD_ID]).length,
    [store.conversations],
  );
  const state = info?.state;
  const scannedAt = info?.directory.scannedAt;

  return (
    <Stack gap="lg">
      <Card>
        <Stack gap="md">
          <Text as="h3" size="strong" weight="bold" style={{ margin: 0 }}>Birthdays (beta)</Text>
          <Toggle label="Track birthdays" checked={on} onChange={(e) => void turn(e.target.checked)} />
          <Text as="p" size="small" tone="muted" leading="relaxed" style={{ margin: 0 }}>
            Adds a <strong>Birthday</strong> date field to your contacts and fills it from Facebook’s Birthdays page,
            which the computer that sends scans about once a week in its Facebook window (it scrolls the page to
            load all twelve months). Contacts added later get their birthday straight away from the last scan.
            When Facebook hides the year, the field shows the year as <strong>1904</strong>. A birthday you type in
            yourself is never overwritten. Then make an action with the trigger
            <strong> On a contact’s birthday</strong> (Actions) and a message to send.
          </Text>
          {on && !hasField && (
            <Banner tone="warning">
              This workspace has no Birthday field yet. <Button size="sm" onClick={() => void addField()}>Add it</Button>
            </Banner>
          )}
        </Stack>
      </Card>

      {on && (
        <Card>
          <Stack gap="sm">
            <Text as="h3" size="strong" weight="bold" style={{ margin: 0 }}>Birthdays scan</Text>
            <Text size="small" tone="muted">
              {state?.running
                ? `Scanning since ${formatRelativeTime(state.startedAt || Date.now())}…`
                : scannedAt
                  ? `Last scan ${formatRelativeTime(scannedAt)}${state?.found !== undefined ? `: ${state.found} friends with birthdays, ${state.monthsSeen ?? '?'} of 12 months` : ''}${state?.filled ? `, ${state.filled} contacts given a birthday` : ''}.`
                  : 'Not scanned yet. It starts on its own within a few minutes on the computer that sends, or press Scan now.'}
            </Text>
            {state?.error && !state.running && <Banner tone="danger">Last scan failed: {state.error}</Banner>}
            {error && <Banner tone="danger">{error}</Banner>}
            <Text size="small" tone="muted">{withBirthday} of {Object.keys(store.conversations).length} contacts have a birthday.</Text>
            <Stack direction="row" gap="sm">
              <Button variant="primary" disabled={!!state?.running} onClick={() => void scanNow()}>Scan now</Button>
              <Button disabled={filling || !scannedAt || !hasField} onClick={() => void fillNow()}>{filling ? 'Filling…' : 'Fill from last scan'}</Button>
            </Stack>
          </Stack>
        </Card>
      )}

      {on && (
        <Card>
          <Stack gap="sm">
            <Text as="h3" size="strong" weight="bold" style={{ margin: 0 }}>Next 30 days</Text>
            {upcoming.length === 0
              ? <Text size="small" tone="muted">No contact birthdays in the next 30 days.</Text>
              : upcoming.map((u) => {
                const conv = store.conversations[u.id];
                return (
                  <div key={u.id} style={{ display: 'flex', gap: space.md, alignItems: 'baseline' }}>
                    <Text size="small" style={{ width: 90 }}>{u.inDays === 0 ? 'Today' : u.inDays === 1 ? 'Tomorrow' : `${MONTHS_SHORT[u.birthdate.month - 1]} ${u.birthdate.day}`}</Text>
                    <Button variant="link" onClick={() => onOpenContact(u.id)}>{conv?.participantName || u.id}</Button>
                    {u.birthdate.year && <Text size="small" tone="muted">turns {new Date(Date.now() + u.inDays * 86_400_000).getFullYear() - u.birthdate.year}</Text>}
                  </div>
                );
              })}
          </Stack>
        </Card>
      )}
    </Stack>
  );
}
