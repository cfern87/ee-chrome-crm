// The send plan, inside the Send queue card: the next messages in order, and
// the stages / shares / order that decide them. Model: ../sendPlan.ts; design:
// docs/CAMPAIGN_SEND_PLAN.md.
//
// One stage looks like the queue always did — the Interleave / One at a time
// buttons in the card header are that stage's mix — and only grows controls
// when asked ("Adjust shares", "+ Add a stage") or when there's an order to
// set. Every drag has a button or menu twin.

import React, { useMemo, useState } from 'react';
import {
  type Campaign, type CompletionEstimate, type QueueState,
  isPlanLive, firstLiveStageIndex, queuePlan, summarize, notSentCount,
} from '../campaigns';
import {
  materialize, moveCampaign, shiftCampaign, removeStage, sendNext, addStage, updateStage, setShare,
  slotOf, orderInStage, newStageId, MAX_SHARE, type SendPlan, type SendStage,
} from '../sendPlan';
import { color, fontSize, fontWeight, radius, space } from '../ui/primitives';
import { sendBg } from './shared';
import { resumeCampaignWithWarning } from './AutoPause';
import { runningInRiskWindow } from '../failureStreak';

/** Campaign colours for the Next-up strip. Distinct hues, all 4.5:1+ under white text. */
const CHIP_COLORS = ['#065fd4', '#b54708', '#0f766e', '#7c3aed', '#be185d', '#4d7c0f', '#0e7490', '#92400e'];
/**
 * Each live campaign's colour, as the Next-up strip, the plan's key and the
 * campaign detail cards below the queue all show it. One function so the three
 * can't drift apart: colours go by start time, so reordering the plan never
 * repaints a campaign.
 */
export function campaignColors(campaigns: Campaign[]): Map<string, string> {
  const m = new Map<string, string>();
  campaigns.filter(isPlanLive)
    .sort((a, b) => (a.startedAt || a.createdAt) - (b.startedAt || b.createdAt))
    .forEach((c, i) => m.set(c.id, CHIP_COLORS[i % CHIP_COLORS.length]));
  return m;
}
/** A finished stage is a thin line for this long, then tucked behind a link. */
const FINISHED_VISIBLE_MS = 7 * 86_400_000;

function shortTime(at: number | undefined, now = Date.now()): string {
  if (!at) return '';
  const d = new Date(at);
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (d.toDateString() === new Date(now).toDateString()) return time;
  return d.toLocaleDateString([], { weekday: 'short' }) + ' ' + time;
}

const initials = (name: string): string =>
  name.replace(/[—–\-:·]/g, ' ').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join('') || '?';

function pendingOf(c: Campaign): number {
  return c.recipients.slice(Math.max(0, c.cursor)).filter((r) => r.status === 'pending' || r.status === 'sending').length;
}

interface StageView {
  stage: SendStage;
  index: number;
  live: Campaign[];      // in their order within the stage
  placedDone: Campaign[];
  finished: boolean;
  finishedAt?: number;
}

export function SendPlanPanel({ campaigns, queue, estimate, onChanged }: {
  campaigns: Campaign[]; queue: QueueState; estimate: CompletionEstimate; onChanged: () => void;
}) {
  const [showShares, setShowShares] = useState(false);
  const [showOld, setShowOld] = useState(false);
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropAt, setDropAt] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const now = Date.now();

  const plan = queuePlan(queue);
  const live = campaigns.filter(isPlanLive);
  const colorOf = useMemo(() => campaignColors(live), [live.map((c) => c.id).join(',')]); // eslint-disable-line react-hooks/exhaustive-deps

  const views: StageView[] = plan.stages.map((stage, index) => {
    const mine = live.filter((c) => slotOf(plan, c.id).stageIndex === index);
    const ordered = orderInStage(mine.map((c) => ({ id: c.id, rank: slotOf(plan, c.id).rank, startedAt: c.startedAt || c.createdAt, c })))
      .map((x) => x.c);
    const placedDone = campaigns.filter((c) => !isPlanLive(c) && plan.placement[c.id]?.stageId === stage.id);
    const finished = ordered.length === 0 && placedDone.length > 0;
    const finishedAt = finished ? Math.max(...placedDone.map((c) => c.completedAt || c.startedAt || c.createdAt)) : undefined;
    return { stage, index, live: ordered, placedDone, finished, finishedAt };
  });
  const liveViews = views.filter((v) => !v.finished);
  const multi = liveViews.length > 1;
  const activeStageId = estimate.upcoming[0] ? plan.stages[slotOf(plan, estimate.upcoming[0].campaignId).stageIndex]?.id : undefined;
  const sharesVisible = multi || showShares || live.some((c) => slotOf(plan, c.id).share !== 1);
  const stageNumber = (id: string) => liveViews.findIndex((v) => v.stage.id === id) + 1;

  // Every edit starts from the plan made explicit for what's on screen.
  const base = (): SendPlan => materialize(queue.plan, queue.mode, campaigns.map((c) => ({
    id: c.id, startedAt: c.startedAt || c.createdAt, live: isPlanLive(c),
  })));
  const save = async (next: SendPlan) => {
    setError(null);
    const res = await sendBg<{ success: boolean; error?: string }>({ type: 'SET_SEND_PLAN', payload: { plan: next } });
    if (!res?.success) setError(res?.error || 'The send plan could not be saved.');
    onChanged();
  };
  const edit = (fn: (p: SendPlan) => SendPlan) => { void save(fn(base())); };
  const firstLive = () => firstLiveStageIndex(base(), campaigns);
  const freshStage = (name: string): SendStage => ({ id: newStageId(), name, mix: 'share', holdOnPause: true });
  const campaignControl = async (type: string, campaignId: string) => { await sendBg({ type, payload: { campaignId } }); onChanged(); };

  const moveUp = (c: Campaign) => edit((p) => {
    const at = liveViews.findIndex((v) => v.live.some((x) => x.id === c.id));
    return at <= 0 ? sendNext(p, c.id, freshStage('Send next'), firstLiveStageIndex(p, campaigns)) : moveCampaign(p, c.id, liveViews[at - 1].stage.id);
  });

  const drop = (stageId: string | '__end', beforeId?: string) => {
    const id = dragId;
    setDragId(null); setDropAt(null);
    if (!id) return;
    if (stageId === '__end') { const s = freshStage(`Stage ${liveViews.length + 1}`); edit((p) => moveCampaign(addStage(p, s), id, s.id)); return; }
    edit((p) => moveCampaign(p, id, stageId, beforeId));
  };
  const dragProps = (zone: string, onDrop: () => void) => ({
    onDragOver: (e: React.DragEvent) => { if (!dragId) return; e.preventDefault(); e.stopPropagation(); setDropAt(zone); },
    onDrop: (e: React.DragEvent) => { e.preventDefault(); e.stopPropagation(); onDrop(); },
  });

  // ---- pieces ----

  const linkBtn: React.CSSProperties = { background: 'none', border: 'none', padding: 0, color: color.accent.base, fontSize: fontSize.small, fontWeight: fontWeight.semibold, cursor: 'pointer', textDecoration: 'underline' };
  const smallBtn: React.CSSProperties = { border: `1px solid ${color.border.control}`, background: color.surface.raised, color: color.text.secondary, borderRadius: radius.sm, fontSize: fontSize.micro, fontWeight: fontWeight.semibold, padding: '2px 7px', cursor: 'pointer' };
  const seg = (on: boolean): React.CSSProperties => ({ border: 'none', padding: '3px 9px', fontSize: fontSize.micro, fontWeight: fontWeight.bold, cursor: 'pointer', background: on ? color.accent.hover : color.surface.raised, color: on ? color.text.onFill : color.text.secondary });

  const strip = (
    <div style={{ marginTop: 10, padding: '8px 10px', background: color.surface.sunken, borderRadius: radius.md }} aria-label="Next up">
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: fontSize.small, color: color.text.secondary }}>
        <span><b>Next up</b> — the next {estimate.upcoming.length} message{estimate.upcoming.length !== 1 ? 's' : ''}, in the order they’ll go</span>
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 3, marginTop: 6, alignItems: 'center' }}>
        {estimate.upcoming.map((u, i) => {
          const c = campaigns.find((x) => x.id === u.campaignId);
          const prev = i > 0 ? estimate.upcoming[i - 1] : null;
          const brk = multi && prev && slotOf(plan, prev.campaignId).stageIndex !== slotOf(plan, u.campaignId).stageIndex;
          return (
            <React.Fragment key={i}>
              {brk && <span title="Next stage starts" style={{ width: 2, height: 22, background: color.text.secondary, borderRadius: 1, margin: '0 4px' }} />}
              <span
                title={`#${i + 1} · ${c?.name || ''} · ≈ ${shortTime(u.at, now)}`}
                style={{
                  width: 22, height: 22, borderRadius: 5, display: 'grid', placeItems: 'center',
                  background: colorOf.get(u.campaignId) || color.text.secondary, color: color.text.onFill,
                  fontSize: 10, fontWeight: 800, outline: i === 0 ? `2px solid ${color.text.primary}` : undefined, outlineOffset: 1,
                }}
              >{initials(c?.name || '')}</span>
            </React.Fragment>
          );
        })}
        {estimate.held && (() => {
          const c = campaigns.find((x) => x.id === estimate.held!.campaignId);
          return <span style={{ fontSize: fontSize.micro, color: color.warning.base, fontWeight: fontWeight.bold, marginLeft: 6 }}>❚❚ then waits — “{c?.name}” is paused</span>;
        })()}
      </div>
    </div>
  );

  const row = (c: Campaign, v: StageView, pos: number) => {
    const slot = slotOf(plan, c.id);
    const left = pendingOf(c);
    const cut = estimate.cutOff[c.id] || 0;
    const first = estimate.firstAt[c.id];
    const done = estimate.byCampaign[c.id];
    const total = v.live.filter((x) => x.status === 'running').reduce((a, x) => a + slotOf(plan, x.id).share, 0) || 1;
    const pct = Math.round((100 * slot.share) / total);
    const meta: React.ReactNode[] = [c.status === 'scheduled' ? 'scheduled' : `${left} left`];
    if (c.status === 'paused') meta.push(<b key="p">{c.pausedReason === 'failure-streak' ? <span style={{ color: color.danger.base }}>paused automatically — repeated failed sends</span> : 'paused'}</b>);
    else if (runningInRiskWindow(c, now)) meta.push(<b key="r" style={{ color: color.danger.base }}>⚠ resumed within 24h of an automatic pause — account at risk</b>);
    else if (cut) meta.push(<span key="c" style={{ color: color.danger.base, fontWeight: fontWeight.bold }}>{cut} won’t send before {shortTime(c.stopAt, now)}</span>);
    else if (done && first && first > now + 60_000) meta.push(`starts ≈ ${shortTime(first, now)}, done ≈ ${shortTime(done, now)}`);
    else if (done) meta.push(`done ≈ ${shortTime(done, now)}`);
    else if (estimate.held && c.status === 'running') meta.push('waiting');
    const canSendNext = c.status !== 'paused' && !(v.index === views.findIndex((x) => !x.finished) && v.live.length === 1);
    return (
      <div key={c.id}>
        <div
          draggable
          onDragStart={(e) => { setDragId(c.id); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', c.id); }}
          onDragEnd={() => { setDragId(null); setDropAt(null); }}
          {...dragProps(`row:${c.id}`, () => drop(v.stage.id, c.id))}
          style={{
            display: 'grid', gridTemplateColumns: '14px 10px minmax(0,1fr) auto auto', gap: 8, alignItems: 'center',
            padding: '6px 8px', borderTop: pos > 0 ? `1px solid ${color.border.subtle}` : undefined,
            opacity: dragId === c.id ? 0.4 : 1,
            boxShadow: dropAt === `row:${c.id}` ? `0 -2px 0 ${color.accent.base}` : undefined,
          }}
        >
          <span title="Drag to reorder or move to another stage" style={{ cursor: 'grab', color: color.text.muted, userSelect: 'none', letterSpacing: -2 }}>⋮⋮</span>
          <span style={{ width: 10, height: 10, borderRadius: 3, background: colorOf.get(c.id) }} />
          <div style={{ minWidth: 0 }}>
            <div style={{ fontWeight: fontWeight.semibold, fontSize: fontSize.small, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: c.status === 'paused' ? color.text.muted : color.text.primary }}>{c.name}</div>
            <div style={{ fontSize: fontSize.micro, color: color.text.muted }}>{meta.map((m, i) => <React.Fragment key={i}>{i > 0 && ' · '}{m}</React.Fragment>)}</div>
          </div>
          {v.stage.mix === 'share' && sharesVisible ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
              <button style={{ ...smallBtn, padding: '0 6px' }} disabled={slot.share <= 1} aria-label={`Less share for ${c.name}`} onClick={() => edit((p) => setShare(p, c.id, slot.share - 1))}>−</button>
              <b style={{ minWidth: 26, textAlign: 'center', fontSize: fontSize.small }} title="Messages this campaign sends for each one a 1× campaign sends">{slot.share}×</b>
              <button style={{ ...smallBtn, padding: '0 6px' }} disabled={slot.share >= MAX_SHARE} aria-label={`More share for ${c.name}`} onClick={() => edit((p) => setShare(p, c.id, slot.share + 1))}>+</button>
              <span style={{ fontSize: fontSize.micro, color: color.text.muted, minWidth: 30 }}>{c.status === 'running' ? `${pct}%` : '—'}</span>
            </div>
          ) : v.stage.mix === 'ordered' && v.live.length > 1 ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
              <b style={{ fontSize: fontSize.micro, color: color.text.secondary, minWidth: 18, textAlign: 'center' }}>#{pos + 1}</b>
              <button style={smallBtn} disabled={pos === 0} aria-label={`Move ${c.name} earlier`} onClick={() => edit((p) => shiftCampaign(p, c.id, -1))}>▲</button>
              <button style={smallBtn} disabled={pos === v.live.length - 1} aria-label={`Move ${c.name} later`} onClick={() => edit((p) => shiftCampaign(p, c.id, 1))}>▼</button>
            </div>
          ) : <span />}
          <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
            {canSendNext && <button style={smallBtn} title="Move it into a new stage at the top — everything else waits until it’s done" onClick={() => edit((p) => sendNext(p, c.id, freshStage('Send next'), firstLiveStageIndex(p, campaigns)))}>Send next</button>}
            {multi && (
              <select
                aria-label={`Move ${c.name} to`}
                value=""
                onChange={(e) => {
                  const to = e.target.value;
                  if (!to) return;
                  if (to === '__end') { const s = freshStage(`Stage ${liveViews.length + 1}`); edit((p) => moveCampaign(addStage(p, s), c.id, s.id)); }
                  else edit((p) => moveCampaign(p, c.id, to));
                }}
                style={{ fontSize: fontSize.micro, border: `1px solid ${color.border.control}`, borderRadius: radius.sm, padding: 2, maxWidth: 96, color: color.text.secondary, background: color.surface.raised }}
              >
                <option value="">Move to…</option>
                {liveViews.filter((o) => o.stage.id !== v.stage.id).map((o) => <option key={o.stage.id} value={o.stage.id}>Stage {stageNumber(o.stage.id)}: {o.stage.name}</option>)}
                <option value="__end">New stage at the end</option>
              </select>
            )}
            {c.status === 'running' && <button style={smallBtn} onClick={() => campaignControl('PAUSE_CAMPAIGN', c.id)}>Pause</button>}
            {c.status === 'paused' && <button style={smallBtn} onClick={async () => { await resumeCampaignWithWarning(c); onChanged(); }}>Resume</button>}
          </div>
        </div>
        {cut > 0 && c.status !== 'paused' && (
          <div role="alert" style={{ margin: '0 8px 6px', padding: '5px 8px', borderRadius: radius.sm, background: color.danger.subtle, color: color.danger.base, fontSize: fontSize.small, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <span style={{ flex: 1 }}>⚠ Its stop time ({shortTime(c.stopAt, now)}) comes before its turn — {cut} {cut === 1 ? 'person won’t' : 'people won’t'} get it.</span>
            <button style={smallBtn} onClick={() => moveUp(c)}>{stageNumber(v.stage.id) <= 1 ? 'Send next' : 'Move up a stage'}</button>
          </div>
        )}
      </div>
    );
  };

  const hiddenOld = views.filter((v) => v.finished && v.finishedAt && now - v.finishedAt > FINISHED_VISIBLE_MS);

  const stageBox = (v: StageView, shownIndex: number) => {
    if (v.finished) {
      if (v.finishedAt && now - v.finishedAt > FINISHED_VISIBLE_MS && !showOld) return null;
      const sent = v.placedDone.reduce((a, c) => a + summarize(c).sent, 0);
      const notSent = v.placedDone.reduce((a, c) => a + notSentCount(c), 0);
      return (
        <div
          key={v.stage.id}
          title="Finished. Drag a campaign here to use this stage again."
          {...dragProps(v.stage.id, () => drop(v.stage.id))}
          style={{
            marginTop: 6, padding: '4px 8px', borderRadius: radius.sm, display: 'flex', gap: 8, alignItems: 'center',
            fontSize: fontSize.small, color: color.text.muted,
            background: dropAt === v.stage.id ? color.accent.subtle : color.surface.sunken,
            border: `1px solid ${dropAt === v.stage.id ? color.accent.base : color.border.subtle}`,
          }}
        >
          <span style={{ color: color.success.base, fontWeight: 800 }}>✓</span>
          <b style={{ color: color.text.secondary }}>{v.stage.name}</b>
          <span>done {shortTime(v.finishedAt, now)} · {sent} sent{notSent ? ` · ${notSent} not sent` : ''}</span>
          <span style={{ flex: 1 }} />
          <button style={smallBtn} aria-label={`Remove stage ${v.stage.name}`} onClick={() => edit((p) => removeStage(p, v.stage.id))}>✕</button>
        </div>
      );
    }
    const holding = estimate.held?.stageId === v.stage.id;
    const holder = holding ? campaigns.find((c) => c.id === estimate.held!.campaignId) : undefined;
    const isLast = stageNumber(v.stage.id) === liveViews.length;
    return (
      <React.Fragment key={v.stage.id}>
        {multi && shownIndex > 0 && <div style={{ textAlign: 'center', color: color.text.muted, fontSize: fontSize.micro, fontWeight: fontWeight.bold, letterSpacing: '0.06em', margin: '4px 0 -2px' }}>↓ THEN</div>}
        <div
          {...dragProps(v.stage.id, () => drop(v.stage.id))}
          style={multi ? {
            marginTop: 6, borderRadius: radius.md,
            border: `1px solid ${activeStageId === v.stage.id ? color.accent.base : color.border.subtle}`,
            boxShadow: activeStageId === v.stage.id ? `inset 0 0 0 1px ${color.accent.base}` : undefined,
            background: dropAt === v.stage.id ? color.accent.subtle : color.surface.raised,
          } : { marginTop: 6, background: dropAt === v.stage.id ? color.accent.subtle : undefined, borderRadius: radius.md }}
        >
          {multi && (
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '6px 8px', borderBottom: `1px solid ${color.border.subtle}`, flexWrap: 'wrap' }}>
              <span style={{ width: 20, height: 20, borderRadius: 10, display: 'grid', placeItems: 'center', fontSize: fontSize.micro, fontWeight: 800, color: color.text.onFill, background: activeStageId === v.stage.id ? color.accent.base : color.text.secondary }}>{stageNumber(v.stage.id)}</span>
              <StageName stage={v.stage} onRename={(name) => edit((p) => updateStage(p, v.stage.id, { name }))} />
              {activeStageId === v.stage.id
                ? <span style={{ fontSize: 10, fontWeight: 800, textTransform: 'uppercase', padding: '2px 6px', borderRadius: 4, background: color.accent.subtle, color: color.accent.hover }}>Sending now</span>
                : v.live[0] && estimate.firstAt[v.live[0].id] && <span style={{ fontSize: fontSize.micro, color: color.text.muted }}>starts ≈ {shortTime(Math.min(...v.live.map((c) => estimate.firstAt[c.id] || Infinity)), now)}</span>}
              <span style={{ flex: 1 }} />
              <div role="group" aria-label={`How ${v.stage.name} mixes its campaigns`} style={{ display: 'inline-flex', border: `1px solid ${color.border.control}`, borderRadius: radius.sm, overflow: 'hidden' }}>
                <button style={seg(v.stage.mix === 'share')} title="Take turns in proportion to each campaign’s share" onClick={() => edit((p) => updateStage(p, v.stage.id, { mix: 'share' }))}>Mix by share</button>
                <button style={{ ...seg(v.stage.mix === 'ordered'), borderLeft: `1px solid ${color.border.control}` }} title="Finish one campaign, then the next" onClick={() => edit((p) => updateStage(p, v.stage.id, { mix: 'ordered' }))}>In order</button>
              </div>
              {!isLast && (
                <label title="If a campaign here is paused, later stages wait instead of starting early." style={{ display: 'flex', gap: 4, alignItems: 'center', fontSize: fontSize.micro, color: color.text.secondary, cursor: 'pointer' }}>
                  <input type="checkbox" checked={v.stage.holdOnPause} onChange={(e) => edit((p) => updateStage(p, v.stage.id, { holdOnPause: e.target.checked }))} />
                  Hold later stages while paused
                </label>
              )}
              <button style={smallBtn} aria-label={`Remove stage ${v.stage.name}`} title="Remove this stage — its campaigns move to the next one" onClick={() => edit((p) => removeStage(p, v.stage.id))}>✕</button>
            </div>
          )}
          {holding && holder && (
            <div style={{ margin: '6px 8px', padding: '5px 8px', borderRadius: radius.sm, background: color.warning.subtle, color: color.warning.base, fontSize: fontSize.small, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <span style={{ flex: 1 }}>❚❚ Later stages are waiting — <b>{holder.name}</b> is paused with {pendingOf(holder)} left.</span>
              <button style={linkBtn} onClick={() => edit((p) => updateStage(p, v.stage.id, { holdOnPause: false }))}>Let later stages go</button>
            </div>
          )}
          <div>
            {v.live.length === 0
              ? <div style={{ padding: 8, fontSize: fontSize.small, color: color.text.muted, fontStyle: 'italic' }}>Empty — drag a campaign here, or use “Move to…”.</div>
              : v.live.map((c, i) => row(c, v, i))}
          </div>
        </div>
      </React.Fragment>
    );
  };

  // A lone campaign in a lone stage has nothing to arrange.
  const showRows = multi || live.length > 1 || views.some((v) => v.finished);
  let shown = 0;
  return (
    <div style={{ marginTop: space.sm }}>
      {live.length > 1 && strip}
      {hiddenOld.length > 0 && (
        <div style={{ marginTop: 8, fontSize: fontSize.small, color: color.text.muted }}>
          <button style={linkBtn} onClick={() => setShowOld(!showOld)}>{showOld ? 'Hide' : 'Show'} finished stages ({hiddenOld.length})</button> — finished more than 7 days ago
        </div>
      )}
      {showRows && views.map((v) => stageBox(v, v.finished ? 0 : shown++))}
      {showRows && (
        <div
          {...dragProps('__end', () => drop('__end'))}
          style={{
            marginTop: 8, padding: dragId ? 8 : 0, borderRadius: radius.md, textAlign: dragId ? 'center' : 'left',
            border: dragId ? `2px dashed ${dropAt === '__end' ? color.accent.base : color.border.control}` : undefined,
            background: dropAt === '__end' ? color.accent.subtle : undefined, fontSize: fontSize.small, color: color.text.secondary,
          }}
        >
          {dragId
            ? 'Drop here for a new stage at the end'
            : <>
                <button style={linkBtn} title="Stages run one after another: everything in a stage finishes before the next one starts" onClick={() => edit((p) => addStage(p, freshStage(`Stage ${liveViews.length + 1}`)))}>+ Add a stage</button>
                {!sharesVisible && liveViews[0]?.stage.mix === 'share' && live.length > 1 && <> · <button style={linkBtn} onClick={() => setShowShares(true)}>Adjust shares</button></>}
              </>}
        </div>
      )}
      {multi && (
        <div data-testid="plan-priority-note" style={{ marginTop: 6, fontSize: fontSize.small, color: color.text.muted }}>
          Someone in campaigns at two stages is messaged by the earlier stage first; the later one waits (Settings → Contact protection).
        </div>
      )}
      {error && <div role="alert" style={{ marginTop: 6, fontSize: fontSize.small, color: color.danger.base }}>{error}</div>}
    </div>
  );
}

/** A stage name, edited in place; saved on Enter or leaving the field. */
function StageName({ stage, onRename }: { stage: SendStage; onRename: (name: string) => void }) {
  const [value, setValue] = useState(stage.name);
  const [focused, setFocused] = useState(false);
  const shown = focused ? value : stage.name;
  const commit = () => {
    setFocused(false);
    const name = value.trim();
    if (name && name !== stage.name) onRename(name.slice(0, 60));
  };
  return (
    <input
      aria-label="Stage name"
      value={shown}
      maxLength={60}
      onFocus={() => { setValue(stage.name); setFocused(true); }}
      onChange={(e) => setValue(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); if (e.key === 'Escape') { setValue(stage.name); (e.target as HTMLInputElement).blur(); } }}
      style={{ fontWeight: fontWeight.bold, fontSize: fontSize.body, border: `1px solid ${focused ? color.border.control : 'transparent'}`, borderRadius: 4, padding: '1px 4px', width: 160, background: 'transparent', color: color.text.primary, fontFamily: 'inherit' }}
    />
  );
}
