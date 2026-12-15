// Conversation tracker (beta) on a contact's detail pane: which flows they're
// in, the message they're owed next, and the buttons to log how they answered.
// The Messenger panel has the same controls (content.ts trackerSectionHtml);
// both write through the tracker mutations. See ../tracker.ts.

import React, { useState } from 'react';
import type { Store, Conversation } from '../storage';
import type { Mutation } from '../mutations';
import {
  readTrackers, layoutOrder, responsesFrom, downstreamMessages, nodeById, stepTemplate, trackStatus, lastSentHere, offersNextMessage,
  newResponseId, newNodeId, describeNewResponse, convertedAt, chooseVariant, stepVariants, isSplit, variantName, renderForContact, FIRST_VARIANT,
  OUTCOMES, OUTCOME_LABEL, OUTCOME_SYMBOL,
  type Tracker, type ContactTrack, type Outcome, type TrackerNode, type TrackerResponse, type TrackEvent,
} from '../tracker';
import { readTemplates, templateVersions, currentVersionId, versionBody, versionLabel, type MessageTemplate } from '../templates';
import { Button, Input, Select, Stack, Text, color, radius, space } from '../ui/primitives';
import { formatRelativeTime, sendBg } from './shared';
import { OUTCOME_COLOR, StatusPill } from './TrackerPanel';

type Mutate = (m: Mutation[]) => Promise<unknown>;

export function ContactTracker({ conv, store, mutate }: { conv: Conversation; store: Store; mutate: Mutate }) {
  const trackers = readTrackers(store);
  if (!trackers.length) return null;
  const mine = trackers.filter((t) => conv.trackers?.[t.id]);
  const free = trackers.filter((t) => !conv.trackers?.[t.id]);
  return (
    <div style={{ marginBottom: 18 }}>
      <Stack direction="row" gap="xs" align="center" style={{ marginBottom: 6 }}>
        <div style={{ fontSize: 12, fontWeight: 600, color: color.text.muted, textTransform: 'uppercase', letterSpacing: 0.5 }}>Conversation flows</div>
        <span style={{ fontSize: 10, fontWeight: 700, color: color.special.base, background: color.special.subtle, borderRadius: 4, padding: '1px 5px' }}>BETA</span>
      </Stack>
      <Stack gap="sm">
        {mine.map((t) => (
          <TrackCard key={`${conv.id}-${t.id}`} conv={conv} store={store} tracker={t} track={conv.trackers![t.id]} mutate={mutate} />
        ))}
        {free.length > 0 && <AddToFlow key={conv.id} conv={conv} trackers={free} mutate={mutate} />}
      </Stack>
    </div>
  );
}

/** "Add to flow": one click at the flow's start; the start can be changed first. */
function AddToFlow({ conv, trackers, mutate }: { conv: Conversation; trackers: Tracker[]; mutate: Mutate }) {
  const [flowId, setFlowId] = useState(trackers[0].id);
  const flow = trackers.find((t) => t.id === flowId) || trackers[0];
  const [nodeId, setNodeId] = useState('');
  const [choosing, setChoosing] = useState(false);
  return (
    <Stack direction="row" gap="xs" align="center" wrap>
      <Button
        size="sm"
        variant="primary"
        onClick={() => void mutate([{ op: 'trackerPlace', conversationId: conv.id, trackerId: flow.id, ...(nodeId ? { nodeId } : {}) }])}
      >
        + Add to {trackers.length === 1 ? `“${flow.name}”` : 'flow'}
      </Button>
      {trackers.length > 1 && (
        <Select value={flow.id} aria-label="Flow" onChange={(e) => { setFlowId(e.target.value); setNodeId(''); }} style={{ width: 180 }}>
          {trackers.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
        </Select>
      )}
      {choosing ? (
        <Select value={nodeId} aria-label="Starting step" onChange={(e) => setNodeId(e.target.value)} style={{ width: 180 }}>
          <option value="">At the start ({nodeById(flow, flow.startNodeId)?.title || 'first step'})</option>
          {layoutOrder(flow).filter((n) => n.id !== flow.startNodeId).map((n) => <option key={n.id} value={n.id}>At “{n.title}”</option>)}
        </Select>
      ) : (
        <Button size="sm" variant="link" onClick={() => setChoosing(true)} title="Start them somewhere other than the first step — for a conversation already under way">
          Start at another step
        </Button>
      )}
    </Stack>
  );
}

function TrackCard({ conv, store, tracker, track, mutate }: {
  conv: Conversation;
  store: Store;
  tracker: Tracker;
  track: ContactTrack;
  mutate: Mutate;
}) {
  const node = nodeById(tracker, track.node);
  const status = trackStatus(tracker, track);
  const sent = lastSentHere(track);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [removing, setRemoving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const respond = (r: TrackerResponse) => {
    setOutcome(null);
    setNotice(null);
    void mutate([{ op: 'trackerRespond', conversationId: conv.id, trackerId: tracker.id, nodeId: track.node, responseId: r.id, outcome: r.outcome }]);
  };

  return (
    <div style={{ border: `1px solid ${color.border.subtle}`, borderRadius: radius.md, padding: space.sm, background: color.surface.raised }}>
      <Stack direction="row" gap="xs" align="center" wrap>
        <Text size="body" weight="bold">{tracker.name}</Text>
        <Text size="small" tone="muted">at</Text>
        <Text size="small" weight="semibold">{node?.title || 'a deleted step'}</Text>
        <StatusPill status={status} />
        <Text size="micro" tone="muted" style={{ marginLeft: 'auto' }}>
          {status === 'waiting' && sent ? `sent ${formatRelativeTime(sent.at)}` : `here since ${formatRelativeTime(track.since)}`}
        </Text>
      </Stack>

      {node?.kind === 'message' && offersNextMessage(tracker, track) && (
        <NextMessage key={`${track.node}-${track.since}`} conv={conv} store={store} tracker={tracker} track={track} mutate={mutate} onNotice={setNotice} />
      )}

      {node?.kind === 'message' && (
        <div style={{ marginTop: space.sm }}>
          <Text as="div" size="micro" weight="bold" tone="muted" style={{ textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 4 }}>
            How did they answer “{node.title}”?
          </Text>
          <Stack direction="row" gap="xs">
            {OUTCOMES.map((o) => (
              <OutcomeButton key={o} outcome={o} active={outcome === o} onClick={() => setOutcome(outcome === o ? null : o)} />
            ))}
          </Stack>
          {outcome && (
            <ResponseChooser
              conv={conv}
              store={store}
              tracker={tracker}
              node={node}
              outcome={outcome}
              onPick={respond}
              mutate={mutate}
              onDone={() => setOutcome(null)}
            />
          )}
        </div>
      )}

      {notice && <Text as="div" size="small" tone="success" style={{ marginTop: space.xs }}>{notice}</Text>}

      <Stack direction="row" gap="xs" align="center" style={{ marginTop: space.sm }} wrap>
        <Select
          value=""
          aria-label="Move to a step"
          onChange={(e) => { if (e.target.value) void mutate([{ op: 'trackerMove', conversationId: conv.id, trackerId: tracker.id, nodeId: e.target.value }]); }}
          style={{ width: 170 }}
        >
          <option value="">Move to a step…</option>
          {layoutOrder(tracker).filter((n) => n.id !== track.node).map((n) => <option key={n.id} value={n.id}>{n.title}</option>)}
        </Select>
        {status !== 'converted' ? (
          <Button size="sm" variant="ghost" onClick={() => void mutate([{ op: 'trackerConvert', conversationId: conv.id, trackerId: tracker.id }])} title="Count them as converted in this flow">🏁 Mark converted</Button>
        ) : track.converted && convertedAt(tracker, { ...track, converted: undefined }) === undefined ? (
          <Button size="sm" variant="ghost" onClick={() => void mutate([{ op: 'trackerUnconvert', conversationId: conv.id, trackerId: tracker.id }])} title="Marked converted by hand — undo it">Undo converted</Button>
        ) : null}
        {removing ? (
          <>
            <Button size="sm" variant="danger-solid" onClick={() => void mutate([{ op: 'trackerRemove', conversationId: conv.id, trackerId: tracker.id }])}>Remove from flow</Button>
            <Button size="sm" variant="ghost" onClick={() => setRemoving(false)}>Keep</Button>
          </>
        ) : (
          <Button size="sm" variant="ghost" onClick={() => setRemoving(true)} title="Take them out of this flow (their history in it goes too)">Remove</Button>
        )}
      </Stack>

      <TrackHistory tracker={tracker} track={track} store={store} />
    </div>
  );
}

export function OutcomeButton({ outcome, active, onClick }: { outcome: Outcome; active?: boolean; onClick: () => void }) {
  const c = OUTCOME_COLOR[outcome];
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={!!active}
      style={{
        flex: 1, padding: '6px 8px', borderRadius: radius.sm, cursor: 'pointer', font: 'inherit', fontSize: 13, fontWeight: 600,
        border: `1px solid ${c.fg}`, background: active ? c.fg : c.bg, color: active ? '#fff' : c.fg,
      }}
    >
      {OUTCOME_SYMBOL[outcome]} {OUTCOME_LABEL[outcome]}
    </button>
  );
}

/**
 * The responses of one outcome the step already has, as one-click chips, and
 * "Something else…" to add a new one: what they said, what it leads to, then a
 * sentence to confirm before the flow changes.
 */
function ResponseChooser({ conv, store, tracker, node, outcome, onPick, mutate, onDone }: {
  conv: Conversation;
  store: Store;
  tracker: Tracker;
  node: TrackerNode;
  outcome: Outcome;
  onPick: (r: TrackerResponse) => void;
  mutate: Mutate;
  onDone: () => void;
}) {
  const options = responsesFrom(tracker, node.id).filter((r) => r.outcome === outcome);
  const [adding, setAdding] = useState(options.length === 0);
  const [label, setLabel] = useState('');
  const [to, setTo] = useState('');
  const [newTitle, setNewTitle] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [converts, setConverts] = useState(false);
  const c = OUTCOME_COLOR[outcome];
  const steps = layoutOrder(tracker).filter((n) => n.id !== node.id);
  const draft = { from: node.id, outcome, label: label.trim(), to: to.startsWith('new:') ? undefined : to || undefined, converts };
  const sentence = to.startsWith('new:')
    ? describeNewResponse(tracker, draft).replace(/, with no next step yet\?$/, `, answered by a new step “${newTitle.trim() || 'Next message'}”?`)
    : describeNewResponse(tracker, draft);

  const add = () => {
    const now = Date.now();
    let newNode: TrackerNode | undefined;
    if (to.startsWith('new:')) {
      // No template for a new message step until its text is written (tracker.ts).
      const kind = to.slice(4) as TrackerNode['kind'];
      newNode = { id: newNodeId(now), kind, title: newTitle.trim() || (kind === 'exit' ? 'Closed' : 'Next message') };
    }
    const response: TrackerResponse = { id: newResponseId(now), from: node.id, outcome, label: label.trim(), ...(newNode ? { to: newNode.id } : draft.to ? { to: draft.to } : {}), ...(converts ? { converts: true } : {}) };
    void mutate([
      { op: 'trackerAddResponse', trackerId: tracker.id, response, ...(newNode ? { node: newNode } : {}) },
      { op: 'trackerRespond', conversationId: conv.id, trackerId: tracker.id, nodeId: node.id, responseId: response.id, outcome },
    ]);
    onDone();
  };

  return (
    <div style={{ marginTop: 6, padding: space.xs, background: c.bg, borderRadius: radius.sm }}>
      {options.length > 0 && (
        <Stack direction="row" gap="xs" wrap>
          {options.map((r) => (
            <button
              key={r.id}
              type="button"
              onClick={() => onPick(r)}
              title={r.to ? `Then: ${nodeById(tracker, r.to)?.title}` : 'No next step set yet'}
              style={{ border: `1px solid ${c.fg}`, background: color.surface.raised, color: c.fg, borderRadius: radius.pill, padding: '3px 10px', cursor: 'pointer', font: 'inherit', fontSize: 12, fontWeight: 600 }}
            >
              {r.label}{r.converts ? ' 🏁' : ''}{r.to ? ` → ${nodeById(tracker, r.to)?.title}` : ''}
            </button>
          ))}
          {!adding && <Button size="sm" variant="link" onClick={() => setAdding(true)}>Something else…</Button>}
        </Stack>
      )}
      {adding && (
        <Stack gap="xs" style={{ marginTop: options.length ? 6 : 0 }}>
          <Text size="micro" tone="muted">Not in the flow yet — add it, and it’s logged for {conv.participantName || 'this contact'} too.</Text>
          <Input
            value={label}
            onChange={(e) => { setLabel(e.target.value); setConfirming(false); }}
            placeholder={outcome === 'exception' ? 'What they said — e.g. Too expensive' : outcome === 'yes' ? 'e.g. Sounds good' : 'e.g. Not right now'}
            aria-label="What they said"
            autoFocus
          />
          <Stack direction="row" gap="xs" align="center">
            <Text size="micro" tone="muted">then →</Text>
            <Select value={to} aria-label="What you send next" onChange={(e) => { setTo(e.target.value); setConfirming(false); }} style={{ flex: 1 }}>
              <option value="">No next step yet (decide later)</option>
              {steps.map((n) => <option key={n.id} value={n.id}>{n.title}</option>)}
              <option value="new:message">＋ A new message step…</option>
              <option value="new:exit">＋ A new exit (closed)…</option>
            </Select>
          </Stack>
          <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 12, cursor: 'pointer' }}>
            <input type="checkbox" checked={converts} onChange={(e) => { setConverts(e.target.checked); setConfirming(false); }} />
            🏁 Counts as converted
          </label>
          {to.startsWith('new:') && (
            <Input value={newTitle} onChange={(e) => { setNewTitle(e.target.value); setConfirming(false); }} placeholder="Name of the new step" aria-label="New step name" />
          )}
          {confirming ? (
            <Stack gap="xs">
              <Text size="small" weight="semibold">{sentence}</Text>
              <Stack direction="row" gap="xs">
                <Button size="sm" variant="primary" onClick={add}>Yes, add and log it</Button>
                <Button size="sm" variant="ghost" onClick={() => setConfirming(false)}>Change</Button>
              </Stack>
            </Stack>
          ) : (
            <Stack direction="row" gap="xs">
              <Button size="sm" variant="primary" disabled={!label.trim()} onClick={() => setConfirming(true)}>Add to flow…</Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={!label.trim()}
                title="Log it on this contact only, without changing the flow"
                onClick={() => {
                  void mutate([{ op: 'trackerRespond', conversationId: conv.id, trackerId: tracker.id, nodeId: node.id, outcome, label: label.trim() }]);
                  onDone();
                }}
              >
                Just log it
              </Button>
            </Stack>
          )}
        </Stack>
      )}
    </div>
  );
}

/**
 * The message to send: this step's (when it's their turn), or any step one
 * answer away, or any message in the flow. Picking a version sends that text.
 */
function NextMessage({ conv, store, tracker, track, mutate, onNotice }: {
  conv: Conversation;
  store: Store;
  tracker: Tracker;
  track: ContactTrack;
  mutate: Mutate;
  onNotice: (text: string) => void;
}) {
  const status = trackStatus(tracker, track);
  const downstream = downstreamMessages(tracker, track.node);
  const all = layoutOrder(tracker).filter((n) => n.kind === 'message');
  const initial = status === 'yourTurn' ? track.node : downstream[0]?.node.id || track.node;
  const [stepId, setStepId] = useState(initial);
  const step = nodeById(tracker, stepId);
  // On a split-tested step: the message that is theirs, unless another is picked.
  const [pickedVariant, setPickedVariant] = useState('');
  const variantId = !step ? FIRST_VARIANT
    : stepVariants(step).some((v) => v.id === pickedVariant) ? pickedVariant : chooseVariant(store, step, conv, tracker.id).id;
  const tpl = stepTemplate(store, step, variantId);
  const [pickedVersion, setPickedVersion] = useState('');
  const versionId = !tpl ? '' : templateVersions(tpl).some((v) => v.id === pickedVersion) ? pickedVersion : currentVersionId(tpl);
  const [sending, setSending] = useState(false);
  // What they'll read, {a|b} already picked: what's shown is what Send and Copy use.
  const body = tpl ? renderForContact(versionBody(tpl, versionId), conv.participantName, `${conv.id}|${stepId}|${variantId}|${versionId}`) : '';
  const versions = tpl ? templateVersions(tpl) : [];

  const which = variantName(step, variantId);
  const recordSent = () => mutate([{ op: 'trackerSent', conversationId: conv.id, trackerId: tracker.id, nodeId: stepId, ...(versionId ? { versionId } : {}), ...(variantId !== FIRST_VARIANT ? { variantId } : {}) }]);
  const sendNow = async () => {
    if (!conv.chatUrl || !body.trim()) return;
    setSending(true);
    const res = await sendBg<{ success: boolean; error?: string }>({
      type: 'START_CAMPAIGN',
      payload: {
        workspace: store.workspace || 'personal',
        template: body,
        recipients: [{ threadId: conv.id, participantName: conv.participantName, chatUrl: conv.chatUrl }],
        name: `${tracker.name} · ${step?.title || 'message'}${which ? ` (${which})` : ''}`,
        skipAlreadyQueued: true,
      },
    });
    setSending(false);
    if (res?.success) {
      await recordSent();
      onNotice(`Queued “${step?.title}” (${which ? `${which}, ` : ''}${tpl ? versionLabel(tpl, versionId) : ''}) — it sends with your usual pacing, and is recorded as sent.`);
    } else {
      onNotice(`Not sent: ${res?.error || 'the background is not responding'}`);
    }
  };

  return (
    <div style={{ marginTop: space.sm, padding: space.xs, background: color.surface.sunken, borderRadius: radius.sm }}>
      <Stack direction="row" gap="xs" align="center" wrap>
        <Text size="micro" weight="bold" tone="muted" style={{ textTransform: 'uppercase', letterSpacing: 0.5 }}>
          {status === 'yourTurn' ? 'Send next' : 'Send'}
        </Text>
        <Select value={stepId} aria-label="Message to send" onChange={(e) => { setStepId(e.target.value); setPickedVariant(''); setPickedVersion(''); }} style={{ flex: 1, minWidth: 160 }}>
          {nodeById(tracker, track.node)?.kind === 'message' && <optgroup label="This step"><option value={track.node}>{nodeById(tracker, track.node)?.title}</option></optgroup>}
          {downstream.length > 0 && (
            <optgroup label="Next in the flow">
              {downstream.map(({ node, via }) => (
                <option key={node.id} value={node.id}>{node.title} — if {via.map((v) => `${OUTCOME_SYMBOL[v.outcome]} ${v.label}`).join(' / ')}</option>
              ))}
            </optgroup>
          )}
          <optgroup label="Any message in the flow">
            {all.filter((n) => n.id !== track.node && !downstream.some((d) => d.node.id === n.id)).map((n) => <option key={n.id} value={n.id}>{n.title}</option>)}
          </optgroup>
        </Select>
        {step && isSplit(step) && (
          <Select value={variantId} aria-label="Split test message" title="This step is a split test. Theirs is picked for you; change it only if you need to." onChange={(e) => { setPickedVariant(e.target.value); setPickedVersion(''); }} style={{ width: 130 }}>
            {stepVariants(step).map((v) => <option key={v.id} value={v.id}>{v.name}{v.off ? ' (off)' : ''}</option>)}
          </Select>
        )}
        {versions.length > 1 && tpl && (
          <Select value={versionId} aria-label="Version" onChange={(e) => setPickedVersion(e.target.value)} style={{ width: 110 }}>
            {versions.map((v) => <option key={v.id} value={v.id}>{versionLabel(tpl, v.id)}{v.id === currentVersionId(tpl) ? ' (current)' : ''}</option>)}
          </Select>
        )}
      </Stack>
      <div style={{ whiteSpace: 'pre-wrap', fontSize: 13, color: body ? color.text.secondary : color.text.muted, margin: '6px 0', fontStyle: body ? undefined : 'italic' }}>
        {body || 'This step has no message yet — write it on the Conversation flows page.'}
      </div>
      <Stack direction="row" gap="xs" wrap>
        <Button size="sm" variant="primary" disabled={!body.trim() || !conv.chatUrl || sending} onClick={() => void sendNow()} title={conv.chatUrl ? 'Adds it to the send queue for this contact' : 'No chat link saved for this contact yet'}>
          {sending ? 'Queuing…' : 'Send'}
        </Button>
        <Button size="sm" disabled={!body.trim()} onClick={() => { void navigator.clipboard?.writeText(body); }}>Copy</Button>
        <Button size="sm" variant="ghost" disabled={!step} onClick={() => { void recordSent(); onNotice(`Recorded “${step?.title}” as sent.`); }} title="You sent it yourself — record it">Mark as sent</Button>
      </Stack>
    </div>
  );
}

function TrackHistory({ tracker, track, store }: { tracker: Tracker; track: ContactTrack; store: Store }) {
  const [open, setOpen] = useState(false);
  const recent = track.log.slice(-(open ? 30 : 3)).reverse();
  const title = (id: string | undefined) => nodeById(tracker, id)?.title || 'deleted step';
  const line = (e: TrackEvent): React.ReactNode => {
    if (e.k === 'in') return <>Added at {title(e.n)}</>;
    if (e.k === 'mv') return <>Moved to {title(e.n)}</>;
    if (e.k === 'tx') {
      const at = nodeById(tracker, e.n);
      const tpl = stepTemplate(store, at, e.a || FIRST_VARIANT);
      const detail = [variantName(at, e.a), tpl && e.v ? versionLabel(tpl, e.v) : ''].filter(Boolean).join(', ');
      return <>Sent {title(e.n)}{detail ? ` (${detail})` : ''}</>;
    }
    return <><span style={{ color: OUTCOME_COLOR[e.o].fg, fontWeight: 600 }}>{OUTCOME_SYMBOL[e.o]} {e.l || OUTCOME_LABEL[e.o]}</span> to {title(e.n)}{e.to ? ` → ${title(e.to)}` : ''}</>;
  };
  if (!track.log.length) return null;
  return (
    <div style={{ marginTop: space.sm, borderTop: `1px solid ${color.border.subtle}`, paddingTop: space.xs }}>
      {recent.map((e, i) => (
        <Text key={`${e.at}-${i}`} as="div" size="micro" tone="secondary">
          <span style={{ color: color.text.muted }}>{formatRelativeTime(e.at)}</span> · {line(e)}
        </Text>
      ))}
      {track.log.length > 3 && (
        <Button size="sm" variant="link" onClick={() => setOpen((v) => !v)}>{open ? 'Show less' : `Show all ${track.log.length}`}</Button>
      )}
    </div>
  );
}
