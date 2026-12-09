// The dashboard side of the failure-streak safeguard (failureStreak.ts): the
// note on a campaign that paused itself, the account-suspension warning while
// inside the 24h window, the optional "resume automatically on…" date, and the
// one resume path every Resume button goes through.

import React, { useState } from 'react';
import type { Campaign } from '../campaigns';
import { RESUME_RISK_WARNING, RESUME_RISK_WINDOW_MS, resumeIsRisky, runningInRiskWindow } from '../failureStreak';
import { Button, color, fontSize, fontWeight, radius } from '../ui/primitives';
import { sendBg, formatDateTime, parseLocalDateTime, toLocalDateTime } from './shared';

type Res = { success: boolean; error?: string; needsRiskAck?: boolean } | null;

function confirmRisk(c: Campaign, action: string): boolean {
  return window.confirm(
    `⚠ WARNING — “${c.name}”\n\n${RESUME_RISK_WARNING}\n\n` +
    `It is safer to wait until ${formatDateTime((c.autoPausedAt || Date.now()) + RESUME_RISK_WINDOW_MS)}.\n\n${action}`,
  );
}

/**
 * Resume a campaign. Inside the 24h window after an automatic pause the user
 * has to confirm the account-suspension warning first; the background refuses
 * otherwise, so a stale copy of the campaign here still ends up asking.
 */
export async function resumeCampaignWithWarning(c: Campaign): Promise<{ success: boolean; error?: string }> {
  let ack = false;
  if (resumeIsRisky(c)) {
    if (!confirmRisk(c, 'Resume anyway?')) return { success: false };
    ack = true;
  }
  let res = await sendBg<Res>({ type: 'RESUME_CAMPAIGN', payload: { campaignId: c.id, acknowledgeRisk: ack } });
  if (res && !res.success && res.needsRiskAck) {
    if (!confirmRisk(c, 'Resume anyway?')) return { success: false };
    res = await sendBg<Res>({ type: 'RESUME_CAMPAIGN', payload: { campaignId: c.id, acknowledgeRisk: true } });
  }
  return res ? { success: res.success, error: res.error } : { success: false, error: 'Could not reach the extension.' };
}

const box: React.CSSProperties = {
  marginTop: 10, padding: '10px 12px', borderRadius: radius.md ?? 8,
  border: `2px solid ${color.danger.base}`, background: color.danger.subtle, color: color.danger.base,
  fontSize: fontSize.small, lineHeight: 1.5,
};
const link: React.CSSProperties = { background: 'none', border: 'none', color: color.accent.base, fontSize: 12, cursor: 'pointer', textDecoration: 'underline', padding: 0 };

/**
 * What a campaign card shows about the safeguard. Renders nothing for a
 * campaign it doesn't concern.
 */
export function AutoPausePanel({ campaign, onChanged, now = Date.now() }: { campaign: Campaign; onChanged: () => void; now?: number }) {
  const autoPaused = campaign.status === 'paused' && campaign.pausedReason === 'failure-streak';
  const risky = resumeIsRisky(campaign, now);
  const safeAt = (campaign.autoPausedAt || now) + RESUME_RISK_WINDOW_MS;

  if (runningInRiskWindow(campaign, now)) {
    return (
      <div role="alert" data-testid="auto-pause-risk" style={box}>
        <div style={{ fontWeight: fontWeight.bold, fontSize: 13 }}>⚠ Your Facebook account may be at risk</div>
        This campaign was turned back on less than 24 hours after it paused itself for repeated failed sends.
        Sending this soon may risk having your Facebook account suspended. Consider pausing it until {formatDateTime(safeAt)}.
      </div>
    );
  }
  if (!autoPaused && !(campaign.status === 'paused' && campaign.resumeAt)) return null;

  return (
    <div role={autoPaused ? 'alert' : undefined} data-testid="auto-pause" style={autoPaused ? box : { marginTop: 8, fontSize: 12, color: color.text.muted }}>
      {autoPaused && (
        <>
          <div style={{ fontWeight: fontWeight.bold, fontSize: 13 }}>⏸ Paused automatically</div>
          <div>{campaign.autoPauseNote || 'Paused automatically after repeated failed sends in a row.'}</div>
          {risky && (
            <div data-testid="auto-pause-risk" style={{ marginTop: 6, fontWeight: fontWeight.bold }}>
              ⚠ Turning it back on before {formatDateTime(safeAt)} may risk having your Facebook account suspended.
            </div>
          )}
        </>
      )}
      <ResumeAtControl campaign={campaign} onChanged={onChanged} defaultAt={Math.max(safeAt, now + 60 * 60_000)} />
    </div>
  );
}

/** "Resume automatically on …" — set, change or clear. Manual only. */
function ResumeAtControl({ campaign, onChanged, defaultAt }: { campaign: Campaign; onChanged: () => void; defaultAt: number }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const save = async (resumeAt: number | null) => {
    setErr(null);
    let ack = false;
    if (resumeAt !== null && resumeIsRisky(campaign, resumeAt)) {
      if (!confirmRisk(campaign, 'Set it to resume at that time anyway?')) return;
      ack = true;
    }
    setBusy(true);
    const res = await sendBg<Res>({ type: 'SET_CAMPAIGN_RESUME_AT', payload: { campaignId: campaign.id, resumeAt, acknowledgeRisk: ack } });
    setBusy(false);
    if (!res) { setErr('Could not reach the extension.'); return; }
    if (!res.success) { setErr(res.error || 'Could not set the resume time.'); return; }
    setEditing(false);
    onChanged();
  };

  return (
    <div style={{ marginTop: 8, fontSize: 12, color: color.text.secondary }}>
      {!editing && (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'baseline' }}>
          {campaign.resumeAt
            ? <span data-testid="resume-at">▶ Resumes automatically on {formatDateTime(campaign.resumeAt)}</span>
            : <span>Stays paused until you resume it.</span>}
          <button style={link} onClick={() => { setValue(toLocalDateTime(campaign.resumeAt || defaultAt)); setErr(null); setEditing(true); }}>
            {campaign.resumeAt ? 'Change' : 'Resume automatically on a date…'}
          </button>
          {campaign.resumeAt && <button style={link} disabled={busy} onClick={() => save(null)}>Don't resume automatically</button>}
        </div>
      )}
      {editing && (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <span>Resume automatically on</span>
          <input
            type="datetime-local"
            aria-label="Resume automatically on"
            value={value}
            min={toLocalDateTime(Date.now())}
            onChange={(e) => setValue(e.target.value)}
            style={{ padding: '4px 6px', border: `1px solid ${color.border.control}`, borderRadius: 6, fontSize: 12 }}
          />
          <Button size="sm" disabled={busy || !parseLocalDateTime(value)} onClick={() => save(parseLocalDateTime(value) ?? null)}>Save</Button>
          <button style={link} onClick={() => setEditing(false)}>Cancel</button>
        </div>
      )}
      {err && <div style={{ marginTop: 4, color: color.danger.base }}>{err}</div>}
    </div>
  );
}
