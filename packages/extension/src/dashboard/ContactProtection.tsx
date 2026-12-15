// Contact protection in the dashboard (contactPolicy.ts,
// docs/CONTACT_PROTECTION.md): the Settings card, the "Waiting on you" list at
// the top of Campaigns, and the one-line hold label used on recipient rows.

import React, { useEffect, useState } from 'react';
import type { Store, SaveResult } from '../storage';
import type { Campaign } from '../campaigns';
import {
  DEFAULT_TOUCH_POLICY, POLICY_LIMITS, TOUCH_POLICY_KEY, normalizeTouchPolicy, readTouchPolicy, waitingOnYou, holdLabel,
  activeHold, type TouchPolicy, type WaitingOnYou,
} from '../contactPolicy';
import { safeHref } from '../escape';
import { Banner, Button, Card, Input, Stack, Text, Toggle, Field as FormField, color, space } from '../ui/primitives';
import { sendBg, formatRelativeTime } from './shared';

// ---- Settings ------------------------------------------------------------------

/**
 * Settings → Sending → Contact protection. Stored in the CRM store like the
 * Sending pace, and read by the sender before every pick, so a change here
 * reaches campaigns already running.
 */
export function ContactProtectionSettings({ store, updateStore }: { store: Store; updateStore: (s: Store) => Promise<SaveResult> }) {
  const saved = readTouchPolicy(store);
  const [draft, setDraft] = useState<TouchPolicy>(saved);
  const [status, setStatus] = useState<string | null>(null);
  const savedKey = JSON.stringify(saved);
  useEffect(() => { setDraft(saved); }, [savedKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const dirty = JSON.stringify(normalizeTouchPolicy(draft)) !== savedKey;
  const off = !draft.enabled;

  const save = async () => {
    await updateStore({
      ...store,
      settings: { ...(store.settings as Record<string, unknown>), [TOUCH_POLICY_KEY]: normalizeTouchPolicy(draft) },
    });
    setStatus('Saved. Running campaigns use this from their next send.');
    window.setTimeout(() => setStatus(null), 3000);
  };

  const num = (label: string, key: 'replyWindowDays' | 'quietDays' | 'capHours' | 'giveUpDays', hint?: string) => (
    <FormField label={label} hint={hint}>
      {(p) => (
        <Input
          {...p}
          type="number"
          min={POLICY_LIMITS[key][0]}
          max={POLICY_LIMITS[key][1]}
          step={1}
          disabled={off}
          value={draft[key]}
          onChange={(e) => setDraft({ ...draft, [key]: Number(e.target.value) })}
          style={{ width: 96 }}
        />
      )}
    </FormField>
  );

  const toggle = (label: string, key: 'holdTheirTurn' | 'usePriority' | 'flowAnswers') => (
    <Toggle label={label} checked={draft[key]} disabled={off} onChange={(e) => setDraft({ ...draft, [key]: e.target.checked })} />
  );

  return (
    <Card style={{ marginBottom: space.md }} data-testid="contact-protection-settings">
      <Text as="h3" size="strong" weight="semibold" style={{ margin: 0 }}>Contact protection</Text>
      <Text as="p" size="small" tone="muted" leading="relaxed" style={{ margin: `${space.xs}px 0 ${space.lg}px` }}>
        Keeps campaigns from talking over a conversation. When someone is in more than one campaign, they aren't
        messaged while they're waiting on your reply, while you're mid-conversation, or twice in a short time.
        Held people stay in the campaign and are listed under <strong>Waiting on you</strong> in Campaigns.
      </Text>
      <Stack gap="md">
        <Toggle label="Protect contacts in campaigns" checked={draft.enabled} onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })} />
        {toggle("Hold while they're waiting on your reply", 'holdTheirTurn')}
        {toggle('An answer in a conversation flow counts as waiting on you', 'flowAnswers')}
        {toggle('Earlier send-plan stages message a shared contact first', 'usePriority')}
        <Stack direction="row" gap="sm" align="flex-end" wrap>
          {num('At most one message every (hours)', 'capHours', '0 = no limit')}
          {num('After a reply, wait for (quiet days)', 'quietDays', '0 = off')}
        </Stack>
        <Stack direction="row" gap="sm" align="flex-end" wrap>
          {num('A reply counts as recent for (days)', 'replyWindowDays')}
          {num('Give up waiting after (days)', 'giveUpDays')}
        </Stack>
        {status && <Banner tone="success" live>{status}</Banner>}
        <Stack direction="row" gap="sm" align="center">
          <Button variant="primary" onClick={save} disabled={!dirty}>Save</Button>
          <Button variant="ghost" onClick={() => { setDraft(DEFAULT_TOUCH_POLICY); setStatus(null); }}
            disabled={JSON.stringify(normalizeTouchPolicy(draft)) === JSON.stringify(DEFAULT_TOUCH_POLICY)}>
            Reset to defaults
          </Button>
        </Stack>
      </Stack>
    </Card>
  );
}

// ---- Waiting on you --------------------------------------------------------------

type BgResult = { success: boolean; error?: string } | null;

/**
 * People a campaign is holding because they wrote back and you haven't
 * answered yet — the moment that matters most in a conversation, so it sits at
 * the top of Campaigns, not inside a campaign card. Hidden when nobody waits.
 */
export function WaitingOnYouPanel({
  campaigns, now = Date.now(), onChanged, send = sendBg as (m: unknown) => Promise<BgResult>,
}: {
  campaigns: Campaign[];
  now?: number;
  onChanged: () => void;
  send?: (m: unknown) => Promise<BgResult>;
}) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const rows = waitingOnYou(campaigns, now);
  if (!rows.length) return null;

  const act = async (w: WaitingOnYou, type: 'SEND_HELD_ANYWAY' | 'DROP_HELD_RECIPIENT') => {
    setError(null);
    setBusy(`${w.campaignId}:${w.threadId}`);
    const res = await send({ type, payload: { campaignId: w.campaignId, threadId: w.threadId } });
    setBusy(null);
    if (!res) setError('The extension did not answer. Try again in a moment.');
    else if (!res.success) setError(res.error || 'That did not work.');
    onChanged();
  };

  return (
    <Card style={{ marginBottom: space.md, borderLeft: `3px solid ${color.warning.base}` }} data-testid="waiting-on-you">
      <Text as="h3" size="strong" weight="semibold" style={{ margin: 0 }}>
        Waiting on you ({rows.length})
      </Text>
      <Text as="p" size="small" tone="muted" leading="relaxed" style={{ margin: `${space.xs}px 0 ${space.md}px` }}>
        They answered, so their campaign message is on hold until you reply. A “Reply to …” follow-up is on each of them.
      </Text>
      {error && <Banner tone="danger" live style={{ marginBottom: space.sm }}>{error}</Banner>}
      <Stack gap="sm">
        {rows.map((w) => {
          const key = `${w.campaignId}:${w.threadId}`;
          const href = safeHref(w.chatUrl);
          return (
            <Stack key={key} direction="row" gap="sm" align="center" wrap data-testid="waiting-row">
              <div style={{ flex: '1 1 240px', minWidth: 0 }}>
                <Text weight="semibold">{w.name}</Text>
                <Text size="small" tone="muted">
                  {' '}— “{w.campaignName}” · {holdLabel(w.hold, now)} · {formatRelativeTime(w.hold.since)}
                </Text>
              </div>
              {href && (
                <a href={href} target="_blank" rel="noopener noreferrer" className="crm-btn crm-btn--secondary crm-btn--sm">Open chat</a>
              )}
              <Button size="sm" variant="secondary" disabled={busy === key} onClick={() => act(w, 'SEND_HELD_ANYWAY')}
                title="Send this campaign's message to them anyway, once">
                Send anyway
              </Button>
              <Button size="sm" variant="ghost" disabled={busy === key} onClick={() => act(w, 'DROP_HELD_RECIPIENT')}
                title="Leave them out of this campaign">
                Drop
              </Button>
            </Stack>
          );
        })}
      </Stack>
    </Card>
  );
}

/** A recipient row's hold, in words, or null when they aren't held. */
export function HoldNote({ recipient, now = Date.now() }: { recipient: Campaign['recipients'][number]; now?: number }) {
  const h = activeHold(recipient, now);
  if (!h) return null;
  return (
    <Text size="small" tone="muted" data-testid="hold-note" title="Contact protection (Settings → Contact protection)">
      Held — {holdLabel(h, now)}
    </Text>
  );
}
