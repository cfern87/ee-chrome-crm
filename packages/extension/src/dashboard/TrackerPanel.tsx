// Conversation tracker (beta) — the dashboard destination under "Beta".
//
// One flow at a time, three views of it:
//   Flow     — the canvas (message cards with their responses wired to the
//              next card, stats on every card) and an inspector for the
//              selected step. The builder IS the report: who is where and how
//              each statement converts are drawn on the same cards you edit.
//   People   — everyone in the flow, by step, with whose turn it is.
//   Insights — the numbers as tables: per step, per version, objections.
//
// See ../tracker.ts for the model and docs/CONVERSATION_TRACKER.md for why.

import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { Store, Conversation } from '../storage';
import type { Mutation } from '../mutations';
import {
  readTrackers, newTracker, salesStarter, newNodeId, newResponseId, newStepTemplate, flowStats, layoutOrder,
  autoPositions, responsesFrom, nodeById, stepTemplate, contactsIn, trackStatus, lastResponse, lastSentHere,
  stepVariants, isSplit, patchVariant, addVariant, removeVariant, splitVerdict, MAX_VARIANTS, MIN_SPLIT_SENDS,
  responseShare, deleteNode, linkResponse, versionIndexLabel, percent, conversionsToConfirm, convertedAt, CARD_W,
  OUTCOMES, OUTCOME_LABEL, OUTCOME_SYMBOL, STATUS_LABEL,
  type Tracker, type TrackerNode, type TrackerResponse, type Outcome, type FlowStats, type StepStat, type TrackStatus, type NodeKind,
  type ConversionToConfirm, type StepVariant, type VariantStat,
} from '../tracker';
import { describeQuery, emptyQuery, isQueryEmpty, filterByQuery, type QueryContext, type QueryGroup } from '../search';
import { QueryEditor } from './SearchBuilder';
import {
  readTemplates, templateVersions, currentVersionId, createRevision, useVersion, editCurrentVersion, type MessageTemplate,
} from '../templates';
import { Banner, Button, Card, EmptyState, IconButton, Input, Select, Stack, Text, Textarea, color, radius, space } from '../ui/primitives';
import { DraftInput, SubNav, formatRelativeTime } from './shared';
import { useSyncedPref } from '../ui/prefs';
import { countVariations, variationIssue, VARIATION_COUNT_CAP } from '../variations';

type Mutate = (m: Mutation[]) => Promise<unknown>;
type View = 'flow' | 'people' | 'insights';

/** Outcome colours, always shown with their symbol (never colour alone). */
export const OUTCOME_COLOR: Record<Outcome, { fg: string; bg: string }> = {
  yes: { fg: color.success.base, bg: color.success.subtle },
  no: { fg: color.danger.base, bg: color.danger.subtle },
  exception: { fg: color.warning.base, bg: color.warning.subtle },
};

export const STATUS_COLOR: Record<TrackStatus, { fg: string; bg: string }> = {
  yourTurn: { fg: color.accent.base, bg: color.accent.subtle },
  waiting: { fg: color.text.secondary, bg: color.surface.sunken },
  converted: { fg: color.success.base, bg: color.success.subtle },
  lost: { fg: color.text.muted, bg: color.surface.sunken },
  unknown: { fg: color.warning.base, bg: color.warning.subtle },
};

const KIND_LABEL: Record<NodeKind, string> = { message: 'Message', exit: 'Exit' };
const KIND_SYMBOL: Record<NodeKind, string> = { message: '💬', exit: '⏹' };
/** The conversion mark: on converting responses, converting messages and the converted count. */
const CONVERTS = '🏁';

export function Pill({ fg, bg, children, title }: { fg: string; bg: string; children: React.ReactNode; title?: string }) {
  return (
    <span title={title} style={{
      display: 'inline-flex', alignItems: 'center', gap: 4, padding: '1px 8px', borderRadius: radius.pill,
      background: bg, color: fg, fontSize: 11, fontWeight: 600, whiteSpace: 'nowrap',
    }}>{children}</span>
  );
}

export function StatusPill({ status }: { status: TrackStatus }) {
  const c = STATUS_COLOR[status];
  return <Pill fg={c.fg} bg={c.bg}>{STATUS_LABEL[status]}</Pill>;
}

export function TrackerPanel({ store, mutate, onOpenContact }: {
  store: Store;
  mutate: Mutate;
  onOpenContact: (id: string) => void;
}) {
  const trackers = readTrackers(store);
  const [selectedFlowId, setSelectedFlowId] = useSyncedPref<string>('tracker.flow', '', { follow: false });
  const tracker = trackers.find((t) => t.id === selectedFlowId) || trackers[0];
  const [view, setView] = useSyncedPref<View>('tracker.view', 'flow', { follow: false });
  const [peopleAt, setPeopleAt] = useState<string | null>(null);
  /** Bumped to open the Conversion panel (from "N to confirm"). */
  const [focusNode, setFocusNode] = useState<string | null>(null);
  const convs = useMemo(() => Object.values(store.conversations), [store.conversations]);
  const stats = useMemo(() => (tracker ? flowStats(tracker, convs) : null), [tracker, convs]);
  const ctx: QueryContext = useMemo(() => ({
    now: Date.now(), tags: store.tags, tagGroups: store.tagGroups, fieldDefs: store.fieldDefs,
    history: store.history, savedSearches: store.savedSearches,
  }), [store.tags, store.tagGroups, store.fieldDefs, store.history, store.savedSearches]);
  const toConfirm = useMemo(() => (tracker ? conversionsToConfirm([tracker], convs, ctx) : []), [tracker, convs, ctx]);

  const save = (t: Tracker, templates?: MessageTemplate[]) => mutate([{ op: 'trackerSave', tracker: t, ...(templates?.length ? { templates } : {}) }]);

  const create = (starter: boolean) => {
    const now = Date.now();
    const name = starter ? 'Sales conversation' : `Flow ${trackers.length + 1}`;
    if (starter) {
      const { tracker: t, templates } = salesStarter(name, trackers.length, readTemplates(store).length, now);
      void save(t, templates);
      setSelectedFlowId(t.id);
    } else {
      // No template yet: one is made when the opener's text is first saved.
      const t = newTracker(name, trackers.length, now);
      void save(t);
      setSelectedFlowId(t.id);
    }
    setView('flow');
  };

  if (!tracker) {
    return (
      <div style={{ padding: space.xl, maxWidth: 760 }}>
        <BetaNote />
        <Card>
          <EmptyState
            title="No conversation flows yet"
            hint={<>
              A flow is how a sales conversation <em>should</em> go: the messages you send, the answers people give
              (positive, negative, or an exception like “too expensive”), and where each answer leads. Put a contact in a
              flow and every response you log moves them through it — and shows you which statements convert.
            </>}
            action={
              <Stack direction="row" gap="sm">
                <Button variant="primary" onClick={() => create(true)}>Start from the sales starter</Button>
                <Button onClick={() => create(false)}>Blank flow</Button>
              </Stack>
            }
          />
        </Card>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      <FlowToolbar
        tracker={tracker}
        trackers={trackers}
        toConfirm={toConfirm.length}
        onShowConfirm={() => { setView('flow'); setFocusNode(`conversion:${Date.now()}`); }}
        view={view}
        onView={setView}
        onSelect={(id) => { setSelectedFlowId(id); setPeopleAt(null); }}
        onCreate={create}
        onRename={(name) => void save({ ...tracker, name })}
        onDelete={() => { void mutate([{ op: 'trackerDelete', trackerId: tracker.id }]); setSelectedFlowId(''); }}
      />
      <div style={{ flex: 1, minHeight: 0, overflow: view === 'flow' ? 'hidden' : 'auto' }}>
        {view === 'flow' && (
          <FlowBuilder
            key={tracker.id}
            store={store}
            tracker={tracker}
            stats={stats!}
            ctx={ctx}
            toConfirm={toConfirm}
            focusNode={focusNode}
            onOpenContact={onOpenContact}
            save={save}
            mutate={mutate}
            onShowPeople={(nodeId) => { setPeopleAt(nodeId); setView('people'); }}
          />
        )}
        {view === 'people' && (
          <PeopleBoard tracker={tracker} convs={convs} focus={peopleAt} onClearFocus={() => setPeopleAt(null)} onOpenContact={onOpenContact} />
        )}
        {view === 'insights' && <Insights store={store} tracker={tracker} stats={stats!} />}
      </div>
    </div>
  );
}

function BetaNote() {
  return (
    <Banner tone="info" style={{ marginBottom: space.md }}>
      <strong>Beta.</strong> Conversation flows are new and may change. Turn beta features off in Settings → Behavior to hide them.
    </Banner>
  );
}

// ---- Toolbar ------------------------------------------------------------------

/**
 * One line: which flow, and which view of it. No numbers here — they are on
 * the cards and in Insights, and repeating them pushed this bar onto a second
 * line. "To confirm" shows on the other views only; the canvas has its own.
 */
function FlowToolbar({ tracker, trackers, toConfirm, onShowConfirm, view, onView, onSelect, onCreate, onRename, onDelete }: {
  tracker: Tracker;
  trackers: Tracker[];
  toConfirm: number;
  onShowConfirm: () => void;
  view: View;
  onView: (v: View) => void;
  onSelect: (id: string) => void;
  onCreate: (starter: boolean) => void;
  onRename: (name: string) => void;
  onDelete: () => void;
}) {
  const [armed, setArmed] = useState(false);
  /** The name being typed; null when not renaming. */
  const [name, setName] = useState<string | null>(null);
  useEffect(() => { setArmed(false); setName(null); }, [tracker.id]);
  const commitName = () => {
    if (name === null) return;
    if (name.trim() && name.trim() !== tracker.name) onRename(name.trim());
    setName(null);
  };
  return (
    <div style={{
      display: 'flex', alignItems: 'center', gap: space.xs, whiteSpace: 'nowrap',
      padding: `${space.xs}px ${space.lg}px`, background: color.surface.raised, borderBottom: `1px solid ${color.border.subtle}`,
    }}>
      <Pill fg={color.special.base} bg={color.special.subtle} title="Beta feature">BETA</Pill>
      {armed ? (
        <>
          <Text size="small" tone="danger" style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>Delete “{tracker.name}”? Contacts leave it; its messages stay as templates.</Text>
          <Button size="sm" variant="danger-solid" onClick={onDelete}>Delete flow</Button>
          <Button size="sm" variant="ghost" onClick={() => setArmed(false)}>Keep</Button>
        </>
      ) : name !== null ? (
        <Input
          autoFocus
          value={name}
          aria-label="Flow name"
          onChange={(e) => setName(e.target.value)}
          onBlur={commitName}
          onKeyDown={(e) => { if (e.key === 'Enter') commitName(); if (e.key === 'Escape') setName(null); }}
          style={{ width: 240, minWidth: 0 }}
        />
      ) : (
        <>
          <Select
            value={tracker.id}
            aria-label="Flow"
            onChange={(e) => {
              const v = e.target.value;
              if (v.startsWith('new:')) onCreate(v === 'new:starter'); else onSelect(v);
            }}
            style={{ width: 240, minWidth: 0, fontWeight: 600 }}
          >
            {trackers.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            <optgroup label="New flow">
              <option value="new:blank">＋ Blank flow</option>
              <option value="new:starter">＋ Sales starter</option>
            </optgroup>
          </Select>
          <IconButton label="Rename this flow" onClick={() => setName(tracker.name)}>✎</IconButton>
          <IconButton label="Delete this flow" onClick={() => setArmed(true)}>🗑</IconButton>
        </>
      )}

      <div style={{ marginLeft: 'auto', flexShrink: 0, display: 'flex', alignItems: 'center', gap: space.sm }}>
        {toConfirm > 0 && view !== 'flow' && (
          <Button size="sm" variant="secondary" onClick={onShowConfirm} title="People who match “also converted when…” — confirm they converted">
            🏁 {toConfirm} to confirm
          </Button>
        )}
        <SubNav<View>
          label="Flow views"
          current={view}
          onChange={onView}
          items={[{ id: 'flow', label: 'Flow' }, { id: 'people', label: 'People' }, { id: 'insights', label: 'Insights' }]}
        />
      </div>
    </div>
  );
}

// ---- Builder ------------------------------------------------------------------

const HEADER_H = 34;
const STATS_H = 24;
const ROW_H = 26;
const PAD = 40;

/** Message preview: the WHOLE message, wrapped. Line metrics of its 12px text. */
const PREVIEW_LINE_H = 17;
const PREVIEW_CHROME = 4 + 4 + 4 + 4; // outer + inner padding, top and bottom
/** Characters that fit on one line of the preview (card width less padding, ~6.4px a char). */
const PREVIEW_CHARS = Math.floor((CARD_W - 20 - 12) / 6.4);

/**
 * Lines the preview takes: each paragraph word-wrapped at PREVIEW_CHARS. An
 * estimate (no DOM measuring, so the arrows can be placed in the same pass),
 * kept on the generous side — the box is sized to it, so a long word or a wide
 * font can only leave a little space at the bottom, never cut text off.
 */
export function previewLines(text: string): number {
  if (!text.trim()) return 1;
  let lines = 0;
  for (const para of text.split('\n')) {
    let len = 0, n = 1;
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const w = word.length;
      if (len === 0) { n += Math.floor(Math.max(0, w - 1) / PREVIEW_CHARS); len = w % PREVIEW_CHARS || Math.min(w, PREVIEW_CHARS); }
      else if (len + 1 + w <= PREVIEW_CHARS) len += 1 + w;
      else { n++; n += Math.floor(Math.max(0, w - 1) / PREVIEW_CHARS); len = w % PREVIEW_CHARS || Math.min(w, PREVIEW_CHARS); }
    }
    lines += n;
  }
  return lines;
}

function previewHeight(body: string): number {
  return previewLines(body) * PREVIEW_LINE_H + PREVIEW_CHROME;
}

/**
 * A card's height, fixed by its contents so the arrows can be anchored to the
 * response rows without measuring the DOM: header, the full message, stats,
 * one row per response, and the "new answer" row. Exit cards are just a
 * header and stats.
 */
function cardHeight(tracker: Tracker, n: TrackerNode, body: (n: TrackerNode) => string): number {
  if (n.kind !== 'message') return HEADER_H + STATS_H;
  return HEADER_H + previewHeight(body(n)) + STATS_H + (responsesFrom(tracker, n.id).length + 1) * ROW_H;
}

/**
 * Linking by drag. Every answer row on a card ends in a dot: drag it to a card
 * and that answer leads there. The last row's dot makes a new answer. An
 * answer with no next step, dropped on empty canvas, gets a new message there;
 * one that already leads somewhere is left alone, so a missed drop can't undo
 * a link. The step panel's "then →" list does the same without a mouse.
 */
interface LinkDrag { from: string; responseId?: string; startX: number; startY: number; x: number; y: number; moved: boolean; outside: boolean }
/** A new answer waiting for its kind: where it leads (a step, a new one at x/y, or nowhere yet). */
interface PendingAnswer { from: string; to?: string; create?: boolean; x: number; y: number }

const NEW_ANSWER_LABEL: Record<Outcome, string> = { yes: 'Yes', no: 'No', exception: 'New objection' };

function FlowBuilder({ store, tracker, stats, ctx, toConfirm, focusNode, onOpenContact, save, mutate, onShowPeople }: {
  store: Store;
  tracker: Tracker;
  stats: FlowStats;
  ctx: QueryContext;
  toConfirm: ConversionToConfirm[];
  focusNode: string | null;
  onOpenContact: (id: string) => void;
  save: (t: Tracker, templates?: MessageTemplate[]) => Promise<unknown>;
  mutate: Mutate;
  onShowPeople: (nodeId: string) => void;
}) {
  const [selected, setSelected] = useState<string | null>(tracker.startNodeId);
  const [drag, setDrag] = useState<{ id: string; dx: number; dy: number; x: number; y: number } | null>(null);
  const [link, setLink] = useState<LinkDrag | null>(null);
  const [pending, setPending] = useState<PendingAnswer | null>(null);
  /** The response whose arrow was clicked, and where: it shows an Unlink button there (a long arrow's middle can be out of view). */
  const [arrow, setArrow] = useState<{ id: string; x: number; y: number } | null>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const pickerRef = useRef<HTMLDivElement>(null);
  // Dropped near an edge, the answer picker would be cut off: scroll to it.
  useEffect(() => { if (pending) pickerRef.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }); }, [pending]);
  // "N to confirm" opens the Conversion panel: nothing selected.
  useEffect(() => { if (focusNode) setSelected(null); }, [focusNode]);

  /** What a message card previews: its template's current text — every message's, on a split test. */
  const bodyOf = (n: TrackerNode) => (isSplit(n)
    ? stepVariants(n).map((v) => `${v.name}${v.off ? ' (off)' : ''}: ${stepTemplate(store, n, v.id)?.body || 'no text yet'}`).join('\n\n')
    : stepTemplate(store, n)?.body || '');
  const heightOf = (n: TrackerNode) => cardHeight(tracker, n, bodyOf);
  const auto = useMemo(() => autoPositions(tracker, heightOf),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tracker, store.settings]);
  const pos = (n: TrackerNode) => {
    if (drag?.id === n.id) return { x: drag.x, y: drag.y };
    return n.x !== undefined && n.y !== undefined ? { x: n.x, y: n.y } : auto.get(n.id) || { x: 0, y: 0 };
  };
  const width = Math.max(800, ...tracker.nodes.map((n) => pos(n).x + CARD_W + PAD * 2));
  const height = Math.max(480, ...tracker.nodes.map((n) => pos(n).y + heightOf(n) + PAD * 2));

  const addStep = (kind: NodeKind) => {
    const now = Date.now();
    const title = kind === 'exit' ? 'Closed' : 'New message';
    // A message step starts with no template: one is made when its text is
    // first saved, or it's linked to one that exists (MessageEditor).
    const node: TrackerNode = { id: newNodeId(now), kind, title };
    // Next to whatever is selected, so it lands where you're working.
    const anchor = selected ? nodeById(tracker, selected) : undefined;
    if (anchor) {
      const p = pos(anchor);
      node.x = p.x + CARD_W + 80;
      node.y = p.y;
    }
    void save({ ...tracker, nodes: [...tracker.nodes, node] });
    setSelected(node.id);
  };

  // Escape drops whatever is in hand: a link being dragged, the answer picker, a picked arrow.
  const busy = !!(link || pending || arrow);
  useEffect(() => {
    if (!busy) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { setLink(null); setPending(null); setArrow(null); } };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy]);

  /** Where cards are shown now, saved onto them, so a new link can't reshuffle the auto layout under the pointer. */
  const pinned = () => tracker.nodes.map((n) => ({ ...n, ...pos(n) }));
  const newMessageAt = (x: number, y: number, title = 'Next message'): TrackerNode =>
    ({ id: newNodeId(), kind: 'message', title, x: Math.max(0, Math.round(x)), y: Math.max(0, Math.round(y - HEADER_H / 2)) });
  /** The step under a canvas point; the one drawn on top wins. */
  const stepAt = (x: number, y: number) => [...tracker.nodes].reverse().find((n) => {
    const p = pos(n);
    return x >= p.x && x <= p.x + CARD_W && y >= p.y && y <= p.y + heightOf(n);
  });
  const linkTarget = link?.moved && !link.outside ? stepAt(link.x, link.y) : undefined;

  const startLink = (e: React.PointerEvent, from: string, responseId?: string) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    const rect = canvasRef.current!.getBoundingClientRect();
    const x = e.clientX - rect.left, y = e.clientY - rect.top;
    setPending(null);
    setArrow(null);
    setLink({ from, responseId, startX: x, startY: y, x, y, moved: false, outside: false });
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
  };
  const moveLink = (e: React.PointerEvent, l: LinkDrag) => {
    const view = scrollRef.current!.getBoundingClientRect();
    const outside = e.clientX < view.left || e.clientX > view.right || e.clientY < view.top || e.clientY > view.bottom;
    // Near an edge, bring more of the canvas into view.
    const edge = 36, step = 14;
    scrollRef.current!.scrollLeft += e.clientX > view.right - edge ? step : e.clientX < view.left + edge ? -step : 0;
    scrollRef.current!.scrollTop += e.clientY > view.bottom - edge ? step : e.clientY < view.top + edge ? -step : 0;
    const rect = canvasRef.current!.getBoundingClientRect();
    const x = e.clientX - rect.left, y = e.clientY - rect.top;
    setLink({ ...l, x, y, outside, moved: l.moved || Math.hypot(x - l.startX, y - l.startY) > 4 });
  };
  const dropLink = (l: LinkDrag) => {
    setLink(null);
    const at = { x: l.x, y: l.y };
    if (!l.moved) {
      // A click: on "new answer" it asks what kind; on an answer it opens the step.
      setSelected(l.from);
      if (!l.responseId) setPending({ from: l.from, ...at });
      return;
    }
    if (l.outside) return;
    const target = stepAt(l.x, l.y);
    if (target?.id === l.from) return;
    if (!l.responseId) {
      setPending({ from: l.from, ...(target ? { to: target.id } : { create: true }), ...at });
      return;
    }
    if (target) {
      const next = linkResponse(tracker, l.responseId, target.id);
      if (next !== tracker) void save({ ...next, nodes: pinned() });
      return;
    }
    const r = tracker.responses.find((x) => x.id === l.responseId);
    if (!r || r.to) return;
    const made = newMessageAt(l.x, l.y, r.outcome === 'exception' ? `Answer: ${r.label}` : undefined);
    void save({ ...linkResponse({ ...tracker, nodes: [...pinned(), made] }, r.id, made.id) });
    setSelected(made.id);
  };
  const addAnswer = (p: PendingAnswer, outcome: Outcome) => {
    const made = p.create ? newMessageAt(p.x, p.y) : undefined;
    const to = made?.id ?? p.to;
    void save({
      ...tracker,
      nodes: to ? [...pinned(), ...(made ? [made] : [])] : tracker.nodes,
      responses: [...tracker.responses, { id: newResponseId(), from: p.from, outcome, label: NEW_ANSWER_LABEL[outcome], ...(to ? { to } : {}) }],
    });
    setPending(null);
    setSelected(p.from);
  };

  const onPointerDown = (e: React.PointerEvent, n: TrackerNode) => {
    if ((e.target as HTMLElement).closest('button, select, input')) return;
    const p = pos(n);
    const rect = canvasRef.current!.getBoundingClientRect();
    setDrag({ id: n.id, dx: e.clientX - rect.left - p.x, dy: e.clientY - rect.top - p.y, x: p.x, y: p.y });
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: React.PointerEvent) => {
    if (link) { moveLink(e, link); return; }
    if (!drag) return;
    const rect = canvasRef.current!.getBoundingClientRect();
    setDrag({ ...drag, x: Math.max(0, Math.round(e.clientX - rect.left - drag.dx)), y: Math.max(0, Math.round(e.clientY - rect.top - drag.dy)) });
  };
  const onPointerUp = () => {
    if (link) { dropLink(link); return; }
    if (!drag) return;
    const n = nodeById(tracker, drag.id);
    // A click that wobbled a pixel is a click, not a move worth saving.
    const moved = n && (Math.abs((n.x ?? auto.get(n.id)?.x ?? 0) - drag.x) > 3 || Math.abs((n.y ?? auto.get(n.id)?.y ?? 0) - drag.y) > 3);
    if (n && moved) {
      // Pin every card where it is shown, not just this one: otherwise the
      // auto layout of the others could shift under the card just placed.
      void save({ ...tracker, nodes: tracker.nodes.map((x) => (x.id === n.id ? { ...x, x: drag.x, y: drag.y } : { ...x, ...pos(x) })) });
    }
    setDrag(null);
  };

  const edges: { r: TrackerResponse; i: number }[] = [];
  for (const n of tracker.nodes) responsesFrom(tracker, n.id).forEach((r, i) => edges.push({ r, i }));

  /** Where an answer's arrow leaves its card; past the last answer is the "new answer" row. */
  const rowPoint = (n: TrackerNode, i: number) => {
    const p = pos(n);
    return { x: p.x + CARD_W, y: p.y + HEADER_H + previewHeight(bodyOf(n)) + STATS_H + i * ROW_H + ROW_H / 2 };
  };
  const curve = (x1: number, y1: number, x2: number, y2: number) => {
    const bend = Math.max(60, Math.abs(x2 - x1) / 2);
    return `M${x1} ${y1} C${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`;
  };
  const picked = edges.find(({ r }) => r.id === arrow?.id);

  const sel = selected ? nodeById(tracker, selected) : undefined;
  const manual = tracker.nodes.some((n) => n.x !== undefined);

  return (
    <div style={{ display: 'grid', gridTemplateColumns: '1fr 360px', height: '100%', minHeight: 0 }}>
      <div style={{ display: 'flex', flexDirection: 'column', minHeight: 0, minWidth: 0 }}>
        <div style={{ display: 'flex', gap: space.xs, alignItems: 'center', padding: `${space.xs}px ${space.lg}px`, borderBottom: `1px solid ${color.border.subtle}`, background: color.surface.page }}>
          <Button size="sm" onClick={() => addStep('message')}>+ Message</Button>
          <Button size="sm" onClick={() => addStep('exit')} title="Where a conversation ends without converting">+ Exit</Button>
          <Button size="sm" variant={sel ? 'ghost' : 'secondary'} onClick={() => setSelected(null)} title="What counts as converted in this flow">
            {CONVERTS} Conversion{toConfirm.length ? ` · ${toConfirm.length} to confirm` : ''}
          </Button>
          {manual && (
            <Button size="sm" variant="ghost" onClick={() => void save({ ...tracker, nodes: tracker.nodes.map(({ x: _x, y: _y, ...n }) => n) })}>
              Tidy layout
            </Button>
          )}
          <Text size="micro" tone="muted" style={{ marginLeft: 'auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>Drag a dot ● to a card to link them · click an arrow to unlink · drag cards to arrange</Text>
        </div>
        <div ref={scrollRef} style={{ flex: 1, minHeight: 0, overflow: 'auto', background: `radial-gradient(${color.border.subtle} 1px, transparent 1px) 0 0 / 18px 18px, ${color.surface.page}` }}>
          <div
            ref={canvasRef}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={() => { setDrag(null); setLink(null); }}
            onClick={(e) => { if (e.target === e.currentTarget) { setSelected(null); setPending(null); setArrow(null); } }}
            style={{ position: 'relative', width, height, margin: PAD }}
          >
            <svg width={width} height={height} style={{ position: 'absolute', inset: 0, pointerEvents: 'none', overflow: 'visible' }}>
              <defs>
                {OUTCOMES.map((o) => (
                  <marker key={o} id={`arrow-${o}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                    <path d="M0 0 L10 5 L0 10 z" fill={OUTCOME_COLOR[o].fg} />
                  </marker>
                ))}
              </defs>
              {edges.map(({ r, i }) => {
                const from = nodeById(tracker, r.from);
                const to = nodeById(tracker, r.to);
                if (!from || !to) return null;
                const a = rowPoint(from, i), b = pos(to);
                const d = curve(a.x, a.y, b.x - 2, b.y + HEADER_H / 2);
                const active = arrow?.id === r.id || selected === r.from || selected === r.to;
                // The arrow being re-drawn from its dot is the one in hand.
                const faded = link?.responseId === r.id && link.moved;
                return (
                  <g key={r.id}>
                    <path
                      d={d}
                      fill="none"
                      stroke={OUTCOME_COLOR[r.outcome].fg}
                      strokeWidth={arrow?.id === r.id ? 3.4 : active ? 2.4 : 1.6}
                      strokeOpacity={faded ? 0.15 : active || !selected ? 0.9 : 0.35}
                      strokeDasharray={r.outcome === 'exception' ? '5 4' : undefined}
                      markerEnd={`url(#arrow-${r.outcome})`}
                    />
                    {/* A wide invisible twin, so a thin arrow can be clicked. */}
                    <path
                      data-testid={`arrow-${r.id}`}
                      d={d}
                      fill="none"
                      stroke="transparent"
                      strokeWidth={14}
                      style={{ pointerEvents: 'stroke', cursor: 'pointer' }}
                      onClick={(e) => {
                        e.stopPropagation();
                        const rect = canvasRef.current!.getBoundingClientRect();
                        setPending(null);
                        setArrow(arrow?.id === r.id ? null : { id: r.id, x: e.clientX - rect.left, y: e.clientY - rect.top });
                      }}
                    >
                      <title>{`${r.label} → ${to.title}. Click to unlink.`}</title>
                    </path>
                  </g>
                );
              })}
            </svg>
            {tracker.nodes.map((n) => {
              const p = pos(n);
              return (
                <NodeCard
                  key={n.id}
                  tracker={tracker}
                  node={n}
                  tpl={stepTemplate(store, n)}
                  body={bodyOf(n)}
                  stat={stats.steps.get(n.id)}
                  height={heightOf(n)}
                  selected={selected === n.id}
                  dragging={drag?.id === n.id}
                  dropTarget={!!link && linkTarget?.id === n.id && n.id !== link.from}
                  onLinkStart={(e, responseId) => startLink(e, n.id, responseId)}
                  style={{ left: p.x, top: p.y }}
                  onSelect={() => { setSelected(n.id); setPending(null); setArrow(null); }}
                  onPointerDown={(e) => onPointerDown(e, n)}
                  onShowPeople={() => onShowPeople(n.id)}
                />
              );
            })}
            {link?.moved && (() => {
              const from = nodeById(tracker, link.from);
              if (!from) return null;
              const list = responsesFrom(tracker, from.id);
              const i = link.responseId ? list.findIndex((r) => r.id === link.responseId) : list.length;
              const a = rowPoint(from, Math.max(0, i));
              return (
                <svg width={width} height={height} style={{ position: 'absolute', inset: 0, pointerEvents: 'none', overflow: 'visible' }}>
                  <path d={curve(a.x, a.y, link.x, link.y)} fill="none" stroke={list[i] ? OUTCOME_COLOR[list[i].outcome].fg : color.accent.base} strokeWidth={2.4} strokeDasharray="6 4" />
                  <circle cx={link.x} cy={link.y} r={5} fill={color.accent.base} />
                </svg>
              );
            })()}
            {arrow && picked && nodeById(tracker, picked.r.to) && !link && (
              <div style={{ position: 'absolute', left: arrow.x, top: arrow.y, transform: 'translate(-50%, -50%)' }}>
                <Button size="sm" variant="danger-solid" onClick={() => { setArrow(null); void save({ ...linkResponse(tracker, picked.r.id, undefined), nodes: pinned() }); }}>✕ Unlink</Button>
              </div>
            )}
            {pending && (
              <div
                ref={pickerRef}
                role="dialog"
                aria-label="What kind of answer is this?"
                style={{ position: 'absolute', left: pending.x, top: pending.y + 8, background: color.surface.raised, border: `1px solid ${color.border.subtle}`, borderRadius: radius.md, boxShadow: '0 8px 24px rgba(16,24,40,.2)', padding: space.sm, whiteSpace: 'nowrap' }}
              >
                <Text as="div" size="small" weight="semibold" style={{ marginBottom: space.xs }}>
                  {pending.create ? 'New message after which answer?' : pending.to ? `Which answer leads to “${nodeById(tracker, pending.to)?.title}”?` : 'What kind of answer?'}
                </Text>
                <Stack direction="row" gap="xs">
                  {OUTCOMES.map((o) => (
                    <Button key={o} size="sm" onClick={() => addAnswer(pending, o)} style={{ color: OUTCOME_COLOR[o].fg }}>{OUTCOME_SYMBOL[o]} {OUTCOME_LABEL[o]}</Button>
                  ))}
                  <Button size="sm" variant="ghost" onClick={() => setPending(null)}>Cancel</Button>
                </Stack>
              </div>
            )}
          </div>
        </div>
      </div>
      <div className="crm-flow-panel" style={{ borderLeft: `1px solid ${color.border.subtle}`, background: color.surface.raised, overflowY: 'auto', minHeight: 0 }}>
        {sel ? (
          <StepInspector
            key={sel.id}
            store={store}
            tracker={tracker}
            node={sel}
            stat={stats.steps.get(sel.id)}
            save={save}
            mutate={mutate}
            onSelect={setSelected}
          />
        ) : (
          <ConversionPanel
            store={store}
            tracker={tracker}
            stats={stats}
            ctx={ctx}
            toConfirm={toConfirm}
            onOpenContact={onOpenContact}
            onSelect={setSelected}
            save={save}
            mutate={mutate}
          />
        )}
      </div>
    </div>
  );
}

/** The dot at the end of an answer row. Filled = it leads somewhere. */
function LinkDot({ label, fg, linked, onStart }: { label: string; fg: string; linked: boolean; onStart: (e: React.PointerEvent) => void }) {
  return (
    <span
      title={label}
      data-link-dot={label}
      onPointerDown={onStart}
      onClick={(e) => e.stopPropagation()}
      style={{ alignSelf: 'stretch', width: 24, marginRight: -10, flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'crosshair', touchAction: 'none' }}
    >
      <span style={{ width: 10, height: 10, boxSizing: 'border-box', borderRadius: '50%', border: `2px solid ${fg}`, background: linked ? fg : color.surface.raised }} />
    </span>
  );
}

function NodeCard({ tracker, node, tpl, body, stat, height, selected, dragging, dropTarget, style, onSelect, onPointerDown, onLinkStart, onShowPeople }: {
  tracker: Tracker;
  node: TrackerNode;
  tpl: MessageTemplate | undefined;
  body: string;
  stat: StepStat | undefined;
  height: number;
  selected: boolean;
  dragging: boolean;
  /** A link is being dragged over this card. */
  dropTarget: boolean;
  style: React.CSSProperties;
  onSelect: () => void;
  onPointerDown: (e: React.PointerEvent) => void;
  /** Without a response: the "new answer" dot. */
  onLinkStart: (e: React.PointerEvent, responseId?: string) => void;
  onShowPeople: () => void;
}) {
  const isStart = tracker.startNodeId === node.id;
  const accent = node.kind === 'exit' ? color.text.muted : color.accent.base;
  const responses = node.kind === 'message' ? responsesFrom(tracker, node.id) : [];
  const split = node.kind === 'message' && isSplit(node);
  const versions = tpl && !split ? templateVersions(tpl).length : 0;
  return (
    <div
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      aria-label={`${KIND_LABEL[node.kind]} step ${node.title}`}
      onClick={onSelect}
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(); } }}
      onPointerDown={onPointerDown}
      style={{
        position: 'absolute', width: CARD_W, height,
        background: color.surface.raised, borderRadius: radius.md,
        border: `1px solid ${dropTarget ? color.accent.base : selected ? accent : color.border.subtle}`,
        boxShadow: dropTarget ? `0 0 0 4px ${color.accent.base}` : selected ? `0 0 0 3px ${color.accent.subtle}, 0 4px 14px rgba(16,24,40,.12)` : dragging ? '0 8px 24px rgba(16,24,40,.2)' : '0 1px 3px rgba(16,24,40,.08)',
        cursor: dragging ? 'grabbing' : 'grab', userSelect: 'none', overflow: 'hidden',
        ...style,
      }}
    >
      <div style={{ height: HEADER_H, display: 'flex', alignItems: 'center', gap: 6, padding: '0 10px', borderTop: `3px solid ${accent}`, boxSizing: 'border-box' }}>
        <span aria-hidden="true">{KIND_SYMBOL[node.kind]}</span>
        <Text size="body" weight="semibold" style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{node.title}</Text>
        {isStart && <Pill fg={color.accent.base} bg={color.accent.subtle}>Start</Pill>}
        {node.converts && <Pill fg={color.success.base} bg={color.success.subtle} title="Sending this means they converted">{CONVERTS} Converts</Pill>}
        {split && <Pill fg={color.special.base} bg={color.special.subtle} title="Split test: each person gets one of these messages">A/B</Pill>}
        {versions > 1 && tpl && <Pill fg={color.text.secondary} bg={color.surface.sunken} title={`${versions} versions`}>{versionIndexLabel(tpl, currentVersionId(tpl))}</Pill>}
      </div>
      {node.kind === 'message' && (
        <div style={{ height: previewHeight(body), padding: '4px 10px', boxSizing: 'border-box' }}>
          <div data-testid="step-preview" style={{
            fontSize: 12, lineHeight: `${PREVIEW_LINE_H}px`, color: body ? color.text.secondary : color.text.muted, fontStyle: body ? undefined : 'italic',
            whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', overflow: 'hidden',
            background: color.surface.sunken, borderRadius: radius.sm, padding: '2px 6px', height: '100%', boxSizing: 'border-box',
          }}>
            {body || 'No message yet — select to write it'}
          </div>
        </div>
      )}
      <div style={{ height: STATS_H, display: 'flex', alignItems: 'center', gap: 8, padding: '0 10px', fontSize: 11, color: color.text.muted, borderBottom: node.kind === 'message' ? `1px solid ${color.border.subtle}` : undefined }}>
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); onShowPeople(); }}
          title="See who is at this step now"
          style={{ border: 'none', background: 'none', padding: 0, cursor: 'pointer', color: (stat?.now || 0) > 0 ? color.accent.base : color.text.muted, fontSize: 11, fontWeight: 700 }}
        >
          👤 {stat?.now || 0} here
        </button>
        {node.kind === 'message' ? (
          <>
            <span title="People this message was sent to">↗ {stat?.sent || 0} sent</span>
            <span title="Of those sent, how many answered">💬 {percent(stat?.replied || 0, stat?.sent || 0)}%</span>
            <span title="Of those who reached this step, how many went on to convert" style={{ color: color.success.base }}>🏁 {percent(stat?.convertedAfter || 0, stat?.reached || 0)}%</span>
          </>
        ) : (
          <span>{stat?.reached || 0} reached</span>
        )}
      </div>
      {responses.map((r) => {
        const share = responseShare(stat, r.id);
        const c = OUTCOME_COLOR[r.outcome];
        const target = nodeById(tracker, r.to);
        return (
          <div key={r.id} style={{ height: ROW_H, display: 'flex', alignItems: 'center', gap: 6, padding: '0 10px', fontSize: 12, borderBottom: `1px solid ${color.border.subtle}`, boxSizing: 'border-box' }}>
            <span aria-label={OUTCOME_LABEL[r.outcome]} style={{ color: c.fg, fontWeight: 700, width: 12 }}>{OUTCOME_SYMBOL[r.outcome]}</span>
            <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: color.text.primary }} title={`${r.label}${r.converts ? ' — counts as converted' : ''}${target ? ` → ${target.title}` : r.converts ? '' : ' (no next step yet)'}`}>{r.label}</span>
            {r.converts && <span title="Counts as converted" aria-label="Counts as converted">{CONVERTS}</span>}
            <span style={{ color: c.fg, fontWeight: 600, fontSize: 11 }} title={`${share.count} of ${stat?.replied || 0} answers`}>{share.pct}%</span>
            <LinkDot
              label={target ? `Leads to “${target.title}”. Drag to another card to change it.` : 'No next step yet. Drag to a card to link it, or to empty space for a new message.'}
              fg={target || r.converts ? c.fg : color.warning.base}
              linked={!!target}
              onStart={(e) => onLinkStart(e, r.id)}
            />
          </div>
        );
      })}
      {node.kind === 'message' && (
        <div
          onPointerDown={(e) => onLinkStart(e)}
          onClick={(e) => e.stopPropagation()}
          title="Drag to a card to link it, or to empty space for a new message. Click to add an answer."
          style={{ height: ROW_H, display: 'flex', alignItems: 'center', gap: 6, padding: '0 10px', fontSize: 12, boxSizing: 'border-box', color: color.accent.base, cursor: 'crosshair', touchAction: 'none' }}
        >
          <span style={{ flex: 1 }}>+ New answer</span>
          <LinkDot label="Drag to a card to link a new answer" fg={color.accent.base} linked={false} onStart={(e) => onLinkStart(e)} />
        </div>
      )}
    </div>
  );
}

// ---- Inspector ------------------------------------------------------------------

function StepInspector({ store, tracker, node, stat, save, mutate, onSelect }: {
  store: Store;
  tracker: Tracker;
  node: TrackerNode;
  stat: StepStat | undefined;
  save: (t: Tracker, templates?: MessageTemplate[]) => Promise<unknown>;
  mutate: Mutate;
  onSelect: (id: string | null) => void;
}) {
  const templates = readTemplates(store);
  const split = isSplit(node);
  const [variantId, setVariantId] = useState(() => (stepVariants(node).find((v) => !v.off) || stepVariants(node)[0]).id);
  const variant = stepVariants(node).find((v) => v.id === variantId) || stepVariants(node)[0];
  const tpl = stepTemplate(store, node, variant.id);
  const [deleting, setDeleting] = useState(false);
  const replaceNode = (next: TrackerNode, made?: MessageTemplate[]) => save({ ...tracker, nodes: tracker.nodes.map((n) => (n.id === node.id ? next : n)) }, made);
  const putNode = (patch: Partial<TrackerNode>) => replaceNode({ ...node, ...patch });
  const splitTest = () => {
    const added = addVariant(node);
    void replaceNode(added.node);
    setVariantId(added.id);
  };
  const responses = responsesFrom(tracker, node.id);
  const others = layoutOrder(tracker).filter((n) => n.id !== node.id);

  const putResponse = (id: string, patch: Partial<TrackerResponse>) =>
    save({ ...tracker, responses: tracker.responses.map((r) => (r.id === id ? { ...r, ...patch } : r)) });
  const addResponse = (outcome: Outcome) => {
    const label = outcome === 'yes' ? 'Yes' : outcome === 'no' ? 'No' : 'New objection';
    void save({ ...tracker, responses: [...tracker.responses, { id: newResponseId(), from: node.id, outcome, label }] });
  };
  /** A new step for a response to lead to, created and wired in one save. */
  const newTargetFor = (r: TrackerResponse, kind: NodeKind) => {
    const now = Date.now();
    const title = kind === 'exit' ? 'Closed' : (r.outcome === 'exception' ? `Answer: ${r.label}` : 'Next message');
    // No template until the new step's text is saved (see MessageEditor).
    const n: TrackerNode = { id: newNodeId(now), kind, title };
    void save({
      ...tracker,
      nodes: [...tracker.nodes, n],
      responses: tracker.responses.map((x) => (x.id === r.id ? { ...x, to: n.id } : x)),
    });
  };

  return (
    <div style={{ padding: space.lg }}>
      <Stack direction="row" gap="xs" align="center">
        <Text size="micro" weight="bold" tone="muted" style={{ textTransform: 'uppercase', letterSpacing: 0.6 }}>{KIND_LABEL[node.kind]} step</Text>
        {tracker.startNodeId === node.id
          ? <Pill fg={color.accent.base} bg={color.accent.subtle}>Start</Pill>
          : <Button size="sm" variant="link" onClick={() => void save({ ...tracker, startNodeId: node.id })} title="New contacts start here">Make this the start</Button>}
      </Stack>
      <DraftInput value={node.title} aria-label="Step name" onCommit={(v) => v.trim() && void putNode({ title: v.trim() })} style={{ width: '100%', marginTop: space.xs, fontWeight: 600 }} />
      <Select value={node.kind} aria-label="Step kind" onChange={(e) => void putNode({ kind: e.target.value as NodeKind })} style={{ width: '100%', marginTop: space.xs }}>
        <option value="message">💬 Message — something you send</option>
        <option value="exit">⏹ Exit — ended without converting</option>
      </Select>
      {node.kind === 'message' && (
        <label style={{ display: 'flex', gap: 6, alignItems: 'flex-start', marginTop: space.xs, fontSize: 13, cursor: 'pointer' }}>
          <input type="checkbox" checked={!!node.converts} onChange={(e) => void putNode({ converts: e.target.checked || undefined })} style={{ marginTop: 2 }} />
          <span>{CONVERTS} <strong>Sending this means they converted</strong> <Text size="micro" tone="muted">— e.g. the booking link or the order confirmation</Text></span>
        </label>
      )}

      {node.kind === 'message' && split && (
        <SplitTestSection node={node} stat={stat} selected={variant.id} onSelect={setVariantId} onAdd={splitTest} onChange={(next) => void replaceNode(next)} />
      )}

      {node.kind === 'message' && (
        <MessageEditor
          key={`${variant.id}-${tpl?.id || 'none'}`}
          title={split ? variant.name : 'Message'}
          action={split ? undefined : (
            <Button size="sm" onClick={splitTest} title="Send some people a completely different message here and see which one gets more yeses. Each message is tracked separately.">A/B split test</Button>
          )}
          variantId={variant.id}
          tpl={tpl}
          templates={templates}
          stat={stat}
          onLink={(templateId) => void replaceNode(patchVariant(node, variant.id, { templateId }))}
          onCreate={(body) => {
            const t = newStepTemplate(tracker.id, `${tracker.name} · ${node.title}${split ? ` · ${variant.name}` : ''}`, body, templates.length);
            void replaceNode(patchVariant(node, variant.id, { templateId: t.id }), [t]);
          }}
          onSaveTemplate={(t) => void mutate([{ op: 'templateSave', template: t }])}
        />
      )}

      {node.kind === 'message' && (
        <Section title="Responses" hint="How people answer this message, and what you send next for each.">
          <Stack gap="xs">
            {responses.length === 0 && <Text size="small" tone="muted">No responses yet. Add the answers you expect — and the objections you hear.</Text>}
            {responses.map((r) => {
              const c = OUTCOME_COLOR[r.outcome];
              const share = responseShare(stat, r.id);
              return (
                <div key={r.id} style={{ border: `1px solid ${color.border.subtle}`, borderLeft: `3px solid ${c.fg}`, borderRadius: radius.sm, padding: space.xs }}>
                  <Stack direction="row" gap="xs" align="center">
                    <Select value={r.outcome} aria-label="Outcome" onChange={(e) => void putResponse(r.id, { outcome: e.target.value as Outcome })} style={{ width: 120 }}>
                      {OUTCOMES.map((o) => <option key={o} value={o}>{OUTCOME_SYMBOL[o]} {OUTCOME_LABEL[o]}</option>)}
                    </Select>
                    <DraftInput value={r.label} aria-label="What they said" onCommit={(v) => v.trim() && void putResponse(r.id, { label: v.trim() })} style={{ flex: 1, minWidth: 0 }} />
                    <Button size="sm" variant="ghost" title="Remove this response" onClick={() => void save({ ...tracker, responses: tracker.responses.filter((x) => x.id !== r.id) })}>✕</Button>
                  </Stack>
                  <label style={{ display: 'flex', gap: 6, alignItems: 'center', marginTop: 4, fontSize: 12, cursor: 'pointer' }}>
                    <input type="checkbox" checked={!!r.converts} onChange={(e) => void putResponse(r.id, { converts: e.target.checked || undefined })} />
                    {CONVERTS} Counts as converted
                  </label>
                  <Stack direction="row" gap="xs" align="center" style={{ marginTop: 4 }}>
                    <Text size="micro" tone="muted">then →</Text>
                    <Select
                      value={r.to || ''}
                      aria-label="Leads to"
                      onChange={(e) => {
                        const v = e.target.value;
                        if (v.startsWith('new:')) newTargetFor(r, v.slice(4) as NodeKind);
                        else void putResponse(r.id, { to: v || undefined });
                      }}
                      style={{ flex: 1, minWidth: 0 }}
                    >
                      <option value="">No next step yet</option>
                      {others.map((n) => <option key={n.id} value={n.id}>{KIND_SYMBOL[n.kind]} {n.title}</option>)}
                      <option value="new:message">＋ New message step</option>
                      <option value="new:exit">＋ New exit</option>
                    </Select>
                    {r.to && <Button size="sm" variant="link" onClick={() => onSelect(r.to!)}>Open</Button>}
                  </Stack>
                  <Text size="micro" tone="muted">{share.count} {share.count === 1 ? 'person' : 'people'} · {share.pct}% of answers</Text>
                </div>
              );
            })}
            <Stack direction="row" gap="xs">
              {OUTCOMES.map((o) => (
                <Button key={o} size="sm" onClick={() => addResponse(o)} style={{ color: OUTCOME_COLOR[o].fg }}>
                  + {OUTCOME_SYMBOL[o]} {OUTCOME_LABEL[o]}
                </Button>
              ))}
            </Stack>
          </Stack>
        </Section>
      )}

      <Section title="This step">
        <Text size="small" tone="secondary">
          {stat?.now || 0} here now · {stat?.reached || 0} reached it
          {node.kind === 'message' && <> · {stat?.sent || 0} sent · {percent(stat?.replied || 0, stat?.sent || 0)}% replied</>}
          {' '}· {percent(stat?.convertedAfter || 0, stat?.reached || 0)}% converted after
        </Text>
      </Section>

      <div style={{ marginTop: space.xl }}>
        {deleting ? (
          <Stack gap="xs">
            <Text size="small" tone="danger">Delete “{node.title}”? Its responses go too. Anyone at this step stays in the flow at a deleted step until moved.</Text>
            <Stack direction="row" gap="xs">
              <Button size="sm" variant="danger-solid" onClick={() => { void save(deleteNode(tracker, node.id)); onSelect(null); }}>Delete step</Button>
              <Button size="sm" variant="ghost" onClick={() => setDeleting(false)}>Keep</Button>
            </Stack>
          </Stack>
        ) : (
          <Button size="sm" variant="danger" disabled={tracker.nodes.length <= 1} onClick={() => setDeleting(true)}>Delete step</Button>
        )}
      </div>
    </div>
  );
}

/**
 * What counts as converted in this flow — shown when no card is selected. The
 * marks live on the cards that cause them (a response, a message you send);
 * this lists them in one place, and holds the flow-wide "also converted
 * when…" rule with the people it proposes. Matching the rule never converts
 * anyone by itself: a stray tag shouldn't count as a sale.
 */
function ConversionPanel({ store, tracker, stats, ctx, toConfirm, onOpenContact, onSelect, save, mutate }: {
  store: Store;
  tracker: Tracker;
  stats: FlowStats;
  ctx: QueryContext;
  toConfirm: ConversionToConfirm[];
  onOpenContact: (id: string) => void;
  onSelect: (id: string | null) => void;
  save: (t: Tracker, templates?: MessageTemplate[]) => Promise<unknown>;
  mutate: Mutate;
}) {
  const saved = tracker.conditions || emptyQuery();
  const [draft, setDraft] = useState<QueryGroup>(saved);
  const [editing, setEditing] = useState(false);
  useEffect(() => { setDraft(tracker.conditions || emptyQuery()); setEditing(false); }, [tracker.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const dirty = JSON.stringify(draft) !== JSON.stringify(saved);
  const inFlow = contactsIn(tracker.id, Object.values(store.conversations));
  const wouldMatch = isQueryEmpty(draft) ? 0 : filterByQuery(inFlow.map((p) => p.conv), draft, ctx).length;
  const convertingResponses = tracker.responses.filter((r) => r.converts);
  const convertingSends = tracker.nodes.filter((n) => n.converts);
  const saveRule = (q: QueryGroup | undefined) => {
    const { conditions: _old, ...rest } = tracker;
    void save(q ? { ...rest, conditions: q } : rest);
  };
  const confirm = (g: ConversionToConfirm) => void mutate([{ op: 'trackerConvert', conversationId: g.conv.id, trackerId: tracker.id }]);
  const notYet = (g: ConversionToConfirm) => void mutate([{ op: 'trackerNotYet', conversationId: g.conv.id, trackerId: tracker.id }]);
  const link = (label: React.ReactNode, id: string) => (
    <button type="button" onClick={() => onSelect(id)} style={{ border: 'none', background: 'none', padding: 0, font: 'inherit', fontSize: 13, color: color.accent.base, cursor: 'pointer', textAlign: 'left' }}>{label}</button>
  );
  return (
    <div style={{ padding: space.lg }}>
      <Text as="div" size="strong" weight="bold">{CONVERTS} Conversion</Text>
      <Text as="div" size="small" tone="secondary" style={{ marginTop: 2 }}>
        {stats.converted} of {stats.entered} converted ({percent(stats.converted, stats.entered)}%). Someone converts when any of these happens:
      </Text>

      <Section title="They give a converting answer" hint="Tick “Counts as converted” on a response.">
        {convertingResponses.length === 0
          ? <Text size="small" tone="muted">None yet — select a message card and tick a response.</Text>
          : <Stack gap="xxs">{convertingResponses.map((r) => (
            <div key={r.id}>{link(<>{nodeById(tracker, r.from)?.title}: <span style={{ color: OUTCOME_COLOR[r.outcome].fg }}>{OUTCOME_SYMBOL[r.outcome]} {r.label}</span></>, r.from)}</div>
          ))}</Stack>}
      </Section>

      <Section title="You send a converting message" hint="Tick “Sending this means they converted” on a message.">
        {convertingSends.length === 0
          ? <Text size="small" tone="muted">None yet — e.g. the message with the booking link.</Text>
          : <Stack gap="xxs">{convertingSends.map((n) => <div key={n.id}>{link(<>💬 {n.title}</>, n.id)}</div>)}</Stack>}
      </Section>

      <Section title="Also converted when… (you confirm)" hint="Conditions, as in Contacts’ advanced search — for conversions outside the script, like a “Booked” tag. People who match are proposed here and in the Messenger panel.">
        {editing ? (
          <Stack gap="xs">
            <div style={{ fontSize: 12 }}>
              <QueryEditor query={draft} onChange={setDraft} tags={store.tags} tagGroups={store.tagGroups} fieldDefs={store.fieldDefs} savedSearches={store.savedSearches} />
            </div>
            <Text size="micro" tone="muted">
              {isQueryEmpty(draft) ? 'No conditions.' : `${wouldMatch} of ${inFlow.length} people in this flow match right now.`}
            </Text>
            <Stack direction="row" gap="xs">
              <Button size="sm" variant="primary" disabled={!dirty} onClick={() => { saveRule(isQueryEmpty(draft) ? undefined : draft); setEditing(false); }}>Save conditions</Button>
              <Button size="sm" variant="ghost" onClick={() => { setDraft(saved); setEditing(false); }}>Cancel</Button>
            </Stack>
          </Stack>
        ) : tracker.conditions ? (
          <Stack gap="xs">
            <Text size="small" tone="secondary">⚡ {describeQuery(tracker.conditions, ctx)}</Text>
            <Stack direction="row" gap="xs">
              <Button size="sm" onClick={() => setEditing(true)}>Edit conditions</Button>
              <Button size="sm" variant="ghost" onClick={() => { saveRule(undefined); setDraft(emptyQuery()); }}>Remove</Button>
            </Stack>
          </Stack>
        ) : (
          <Button size="sm" onClick={() => setEditing(true)}>+ Add conditions</Button>
        )}
      </Section>

      {tracker.conditions && (
        <Section title={`To confirm (${toConfirm.length})`} hint="They match the conditions. Confirm counts them as converted; “Not yet” stops asking about them.">
          {toConfirm.length === 0 ? <Text size="small" tone="muted">Nobody waiting.</Text> : (
            <Stack gap="xs">
              {toConfirm.length > 1 && (
                <Button size="sm" variant="primary" onClick={() => void mutate(toConfirm.map((g) => ({ op: 'trackerConvert' as const, conversationId: g.conv.id, trackerId: tracker.id })))}>
                  Confirm all {toConfirm.length}
                </Button>
              )}
              {toConfirm.map((g) => (
                <div key={g.conv.id} style={{ display: 'flex', alignItems: 'center', gap: 6, border: `1px solid ${color.border.subtle}`, borderRadius: radius.sm, padding: '4px 8px' }}>
                  <button type="button" onClick={() => onOpenContact(g.conv.id)} style={{ flex: 1, minWidth: 0, textAlign: 'left', border: 'none', background: 'none', padding: 0, cursor: 'pointer', font: 'inherit', fontSize: 13, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: color.text.primary }}>
                    {g.conv.participantName || 'Unknown'}
                  </button>
                  <Text size="micro" tone="muted">at {nodeById(tracker, g.track.node)?.title || 'deleted step'}</Text>
                  <Button size="sm" variant="primary" onClick={() => confirm(g)}>Confirm</Button>
                  <Button size="sm" variant="ghost" onClick={() => notYet(g)}>Not yet</Button>
                </div>
              ))}
            </Stack>
          )}
        </Section>
      )}

      <Section title="How this works">
        <Stack gap="sm">
          <Text size="small" tone="secondary" leading="relaxed">Each <strong>message card</strong> is one statement you send. Its rows are the answers people give — <span style={{ color: OUTCOME_COLOR.yes.fg }}>✓ positive</span>, <span style={{ color: OUTCOME_COLOR.no.fg }}>✗ negative</span> or <span style={{ color: OUTCOME_COLOR.exception.fg }}>⚠ an exception</span> such as an objection — each wired to what you say next. <strong>Exit</strong> cards end a conversation.</Text>
          <Text size="small" tone="secondary" leading="relaxed"><strong>Link messages</strong> by dragging the dot at the end of an answer to another card, or to empty space for a new message. Click an arrow to unlink it.</Text>
          <Text size="small" tone="secondary" leading="relaxed"><strong>Split test</strong> a message: select its card, press <em>A/B split test</em> and write the other message. People are split evenly and each message keeps its own numbers.</Text>
          <Text size="small" tone="secondary" leading="relaxed">“{CONVERTS} %” on a card is how many people who reached it went on to convert.</Text>
          <Text size="small" tone="secondary" leading="relaxed">Put people in a flow from their contact page, the Messenger panel, or an action: <em>Enroll in conversation flow</em> adds them and sends the first message, <em>Place in conversation flow</em> only adds them. Log their answers in the panel, right under the funnels.</Text>
        </Stack>
      </Section>
    </div>
  );
}

function Section({ title, hint, action, children }: { title: string; hint?: string; action?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div style={{ marginTop: space.lg, paddingTop: space.md, borderTop: `1px solid ${color.border.subtle}` }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: space.xs }}>
        <Text size="body" weight="bold">{title}</Text>
        {action}
      </div>
      {hint && <Text as="div" size="micro" tone="muted" style={{ marginBottom: space.xs }}>{hint}</Text>}
      <div style={{ marginTop: space.xs }}>{children}</div>
    </div>
  );
}

/**
 * A split-tested step's messages side by side: their numbers, which are being
 * sent, and whether one is really ahead. The one selected here is the one the
 * editor below changes. A message that has gone out can be turned off but not
 * removed, so its numbers are never lost.
 */
function SplitTestSection({ node, stat, selected, onSelect, onAdd, onChange }: {
  node: TrackerNode;
  stat: StepStat | undefined;
  selected: string;
  onSelect: (id: string) => void;
  onAdd: () => void;
  onChange: (next: TrackerNode) => void;
}) {
  const variants = stepVariants(node);
  const on = variants.filter((v) => !v.off);
  const verdict = splitVerdict(node, stat);
  const only = (id: string) => onChange({ ...node, variants: variants.map((v) => ({ ...v, off: v.id !== id || undefined })) });
  return (
    <Section title="Split test" hint="Each person gets one of these, split evenly, and keeps the same one. Select a message to edit it below.">
      <Stack gap="xs">
        {variants.map((v) => {
          const s = stat?.variants.find((x) => x.variantId === v.id);
          const active = v.id === selected;
          return (
            <div key={v.id} style={{ border: `1px solid ${active ? color.accent.base : color.border.subtle}`, borderRadius: radius.sm, padding: space.xs, opacity: v.off ? 0.75 : 1 }}>
              <Stack direction="row" gap="xs" align="center">
                <DraftInput value={v.name} aria-label={`Name of ${v.name}`} onCommit={(name) => name.trim() && onChange(patchVariant(node, v.id, { name: name.trim() }))} style={{ flex: 1, minWidth: 0 }} />
                {!active && <Button size="sm" variant="link" onClick={() => onSelect(v.id)}>Edit</Button>}
                {active && <Pill fg={color.accent.base} bg={color.accent.subtle}>Editing</Pill>}
              </Stack>
              <VariantNumbers s={s} />
              <Stack direction="row" gap="xs" align="center" wrap>
                <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 12, cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={!v.off}
                    disabled={!v.off && on.length === 1}
                    onChange={(e) => onChange(patchVariant(node, v.id, { off: !e.target.checked || undefined }))}
                  />
                  Sending
                </label>
                {!v.off && on.length > 1 && <Button size="sm" variant="link" onClick={() => only(v.id)} title="Turns the others off. Their numbers stay.">Send only this one</Button>}
                {!s?.sent && <Button size="sm" variant="link" onClick={() => onChange(removeVariant(node, v.id))} title="Nobody has been sent this one">Remove</Button>}
              </Stack>
            </div>
          );
        })}
        {verdict && <Text as="div" size="small" tone={verdict.state === 'ahead' ? 'success' : 'secondary'}>{verdictText(verdict)}</Text>}
        {variants.length < MAX_VARIANTS && <div><Button size="sm" onClick={onAdd}>+ Another message</Button></div>}
      </Stack>
    </Section>
  );
}

function verdictText(v: NonNullable<ReturnType<typeof splitVerdict>>): string {
  if (v.state === 'early') return `Too early to compare — each message needs about ${MIN_SPLIT_SENDS} sends.`;
  if (v.state === 'close') return 'No clear difference yet. The gap could still be chance.';
  return `“${v.leader!.name}” is ahead on positive answers, by more than chance would explain.`;
}

/** One message's results, all as shares of the people it was sent to. */
function VariantNumbers({ s }: { s: VariantStat | undefined }) {
  if (!s?.sent) return <Text as="div" size="micro" tone="muted" style={{ margin: '4px 0' }}>Not sent yet</Text>;
  return (
    <Text as="div" size="micro" tone="secondary" style={{ margin: '4px 0' }}>
      {s.sent} sent · {percent(s.replied, s.sent)}% replied · <span style={{ color: OUTCOME_COLOR.yes.fg }}>✓ {percent(s.yes, s.sent)}%</span> · <span style={{ color: OUTCOME_COLOR.no.fg }}>✗ {percent(s.no, s.sent)}%</span> · <span style={{ color: OUTCOME_COLOR.exception.fg }}>⚠ {percent(s.exception, s.sent)}%</span> · {CONVERTS} {percent(s.convertedAfter, s.sent)}%
    </Text>
  );
}

/** Under a message box: the {a|b} and {{firstName}} syntax, what this text makes of it, or what's wrong with it. */
function SyntaxHint({ text }: { text: string }) {
  const issue = variationIssue(text);
  const count = issue ? 1 : countVariations(text);
  return (
    <Text as="div" size="micro" tone={issue ? 'danger' : 'muted'}>
      {issue || <>
        <code>{'{Hey|Hi}'}</code> picks one at random for each person; <code>{'{{firstName}}'}</code> is their name.
        {count > 1 && ` This text has ${count >= VARIATION_COUNT_CAP ? `${VARIATION_COUNT_CAP.toLocaleString()}+` : count.toLocaleString()} wordings.`}
      </>}
    </Text>
  );
}

/** The step's message: its text, its versions (with stats), and "Create revision". */
function MessageEditor({ title, action, variantId, tpl, templates, stat, onLink, onCreate, onSaveTemplate }: {
  title: string;
  /** Beside the title: starts a split test on a step that has none. */
  action?: React.ReactNode;
  /** Whose versions `stat` is read for — version ids repeat between a split test's messages. */
  variantId: string;
  tpl: MessageTemplate | undefined;
  templates: MessageTemplate[];
  stat: StepStat | undefined;
  onLink: (templateId: string) => void;
  onCreate: (body: string) => void;
  onSaveTemplate: (t: MessageTemplate) => void;
}) {
  const [text, setText] = useState(tpl?.body || '');
  const [revising, setRevising] = useState(false);
  const [revText, setRevText] = useState('');
  const [revNote, setRevNote] = useState('');
  useEffect(() => { setText(tpl?.body || ''); }, [tpl?.body]);

  if (!tpl) {
    return (
      <Section title={title} action={action} hint="The template this step sends.">
        <Stack gap="xs">
          <Textarea value={text} onChange={(e) => setText(e.target.value)} rows={4} placeholder="Hi {{firstName}}…" aria-label="Message text" />
          <SyntaxHint text={text} />
          <Stack direction="row" gap="xs">
            <Button size="sm" variant="primary" disabled={!text.trim()} onClick={() => onCreate(text)}>Save as this step’s message</Button>
            <Select value="" aria-label="Use a saved template" onChange={(e) => { if (e.target.value) onLink(e.target.value); }} style={{ flex: 1 }}>
              <option value="">…or use a saved template</option>
              {templates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </Select>
          </Stack>
        </Stack>
      </Section>
    );
  }

  const versions = templateVersions(tpl);
  const current = currentVersionId(tpl);
  const vstat = (id: string) => stat?.versions.find((v) => v.versionId === id && v.variantId === variantId);

  return (
    <Section title={title} action={action} hint={`Template “${tpl.name}”. Edits fix the current version; a revision adds a new one and keeps the old one’s history.`}>
      <Stack gap="xs">
        <Textarea value={text} onChange={(e) => setText(e.target.value)} rows={5} aria-label="Current version text" />
        <SyntaxHint text={text} />
        <Stack direction="row" gap="xs" align="center" wrap>
          <Button size="sm" disabled={text === tpl.body} onClick={() => onSaveTemplate(editCurrentVersion(tpl, text))}>Save edit to {versionIndexLabel(tpl, current)}</Button>
          <Button size="sm" variant="primary" onClick={() => { setRevising(true); setRevText(tpl.body); setRevNote(''); }}>Create revision</Button>
          <Select value={tpl.id} aria-label="Template" onChange={(e) => onLink(e.target.value)} style={{ flex: 1, minWidth: 120 }} title="Switch this step to another saved template">
            {templates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </Select>
        </Stack>
        {revising && (
          <div style={{ background: color.surface.sunken, borderRadius: radius.sm, padding: space.sm }}>
            <Text size="small" weight="semibold">New version v{versions.length + 1}</Text>
            <Textarea value={revText} onChange={(e) => setRevText(e.target.value)} rows={4} aria-label="Revision text" style={{ marginTop: 4 }} />
            <SyntaxHint text={revText} />
            <Input value={revNote} onChange={(e) => setRevNote(e.target.value)} placeholder="What changed? (optional — e.g. shorter, softer ask)" aria-label="Revision note" style={{ marginTop: 4, width: '100%' }} />
            <Stack direction="row" gap="xs" style={{ marginTop: 6 }}>
              <Button size="sm" variant="primary" disabled={!revText.trim() || revText === tpl.body} onClick={() => { onSaveTemplate(createRevision(tpl, revText, revNote)); setRevising(false); }}>
                Save v{versions.length + 1} and send it from now on
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setRevising(false)}>Cancel</Button>
            </Stack>
          </div>
        )}
        {versions.length > 1 && (
          <div style={{ marginTop: space.xs }}>
            <Text size="micro" weight="bold" tone="muted" style={{ textTransform: 'uppercase', letterSpacing: 0.6 }}>Versions</Text>
            <Stack gap="xxs" style={{ marginTop: 4 }}>
              {[...versions].reverse().map((v) => {
                const s = vstat(v.id);
                const isCur = v.id === current;
                return (
                  <div key={v.id} style={{ border: `1px solid ${isCur ? color.accent.base : color.border.subtle}`, borderRadius: radius.sm, padding: '4px 8px' }}>
                    <Stack direction="row" gap="xs" align="center">
                      <Text size="small" weight="bold">{versionIndexLabel(tpl, v.id)}</Text>
                      {isCur && <Pill fg={color.accent.base} bg={color.accent.subtle}>Sending</Pill>}
                      <Text size="micro" tone="muted" style={{ flex: 1 }}>{v.createdAt ? formatRelativeTime(v.createdAt) : ''}{v.note ? ` · ${v.note}` : ''}</Text>
                      {!isCur && <Button size="sm" variant="link" onClick={() => onSaveTemplate(useVersion(tpl, v.id))}>Use this</Button>}
                    </Stack>
                    <Text as="div" size="micro" tone="secondary" style={{ whiteSpace: 'pre-wrap', maxHeight: 54, overflow: 'hidden' }}>{v.body}</Text>
                    <Text as="div" size="micro" tone="muted">
                      {s ? <>{s.sent} sent · {percent(s.replied, s.sent)}% replied · <span style={{ color: OUTCOME_COLOR.yes.fg }}>✓ {percent(s.yes, s.sent)}%</span> · <span style={{ color: OUTCOME_COLOR.no.fg }}>✗ {percent(s.no, s.sent)}%</span> · <span style={{ color: OUTCOME_COLOR.exception.fg }}>⚠ {percent(s.exception, s.sent)}%</span></> : 'Not sent yet'}
                    </Text>
                  </div>
                );
              })}
            </Stack>
          </div>
        )}
      </Stack>
    </Section>
  );
}

// ---- People ------------------------------------------------------------------

function PeopleBoard({ tracker, convs, focus, onClearFocus, onOpenContact }: {
  tracker: Tracker;
  convs: Conversation[];
  focus: string | null;
  onClearFocus: () => void;
  onOpenContact: (id: string) => void;
}) {
  const [filter, setFilter] = useState<'all' | 'yourTurn' | 'waiting'>('all');
  const people = contactsIn(tracker.id, convs);
  const steps = layoutOrder(tracker);
  // Not at any step: people who finished at a v1 goal card (converted), or
  // whose step was deleted.
  const finished = people.filter((p) => !nodeById(tracker, p.track.node) && trackStatus(tracker, p.track) === 'converted');
  const orphaned = people.filter((p) => !nodeById(tracker, p.track.node) && trackStatus(tracker, p.track) !== 'converted');
  const columns = steps.filter((n) => !focus || n.id === focus);
  const now = Date.now();
  if (!people.length) {
    return (
      <div style={{ padding: space.xl, maxWidth: 700 }}>
        <EmptyState title="Nobody is in this flow yet" hint="Open a contact and press “Add to flow”, use the Messenger panel, or add an “Enroll in conversation flow” step to an action." />
      </div>
    );
  }
  return (
    <div style={{ padding: space.lg }}>
      <Stack direction="row" gap="sm" align="center" style={{ marginBottom: space.md }}>
        <SubNav<'all' | 'yourTurn' | 'waiting'>
          label="Filter people"
          current={filter}
          onChange={setFilter}
          items={[{ id: 'all', label: 'Everyone' }, { id: 'yourTurn', label: 'Your turn' }, { id: 'waiting', label: 'Waiting on them' }]}
        />
        {focus && <Button size="sm" variant="link" onClick={onClearFocus}>Show every step</Button>}
      </Stack>
      <div style={{ display: 'flex', gap: space.md, alignItems: 'flex-start', overflowX: 'auto', paddingBottom: space.md }}>
        {[...columns.map((n) => ({ key: n.id, title: `${KIND_SYMBOL[n.kind]} ${n.title}`, list: people.filter((p) => p.track.node === n.id) })),
          ...(finished.length && !focus ? [{ key: '__done', title: `${CONVERTS} Converted (finished)`, list: finished }] : []),
          ...(orphaned.length && !focus ? [{ key: '__gone', title: '⚠ Deleted step', list: orphaned }] : [])].map((col) => {
          const list = col.list
            .filter((p) => filter === 'all' || trackStatus(tracker, p.track) === filter)
            .sort((a, b) => a.track.since - b.track.since);
          return (
            <div key={col.key} style={{ flex: '0 0 240px', background: color.surface.sunken, borderRadius: radius.md, padding: space.sm }}>
              <Stack direction="row" align="center" gap="xs" style={{ marginBottom: space.xs }}>
                <Text size="body" weight="bold" style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{col.title}</Text>
                <Text size="micro" tone="muted">{list.length}</Text>
              </Stack>
              <Stack gap="xs">
                {list.length === 0 && <Text size="micro" tone="muted">Nobody</Text>}
                {list.map(({ conv, track }) => {
                  const status = trackStatus(tracker, track);
                  const last = lastResponse(track);
                  const sent = lastSentHere(track);
                  const days = Math.floor((now - (sent?.at ?? track.since)) / 86_400_000);
                  return (
                    <button
                      key={conv.id}
                      type="button"
                      onClick={() => onOpenContact(conv.id)}
                      style={{ textAlign: 'left', border: `1px solid ${color.border.subtle}`, background: color.surface.raised, borderRadius: radius.sm, padding: '6px 8px', cursor: 'pointer', font: 'inherit' }}
                    >
                      <Text as="div" size="small" weight="semibold" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{conv.participantName || 'Unknown'}</Text>
                      <Stack direction="row" gap="xs" align="center" style={{ marginTop: 2 }}>
                        <StatusPill status={status} />
                        <Text size="micro" tone={days >= 3 && status === 'waiting' ? 'warning' : 'muted'}>{days <= 0 ? 'today' : `${days}d`}</Text>
                      </Stack>
                      {last && (
                        <Text as="div" size="micro" style={{ marginTop: 2, color: OUTCOME_COLOR[last.o].fg }}>
                          {OUTCOME_SYMBOL[last.o]} {last.l || OUTCOME_LABEL[last.o]}
                        </Text>
                      )}
                    </button>
                  );
                })}
              </Stack>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ---- Insights -----------------------------------------------------------------

function Insights({ store, tracker, stats }: { store: Store; tracker: Tracker; stats: FlowStats }) {
  const steps = layoutOrder(tracker);
  const th: React.CSSProperties = { textAlign: 'left', padding: '6px 10px', fontSize: 11, color: color.text.muted, textTransform: 'uppercase', letterSpacing: 0.5, borderBottom: `1px solid ${color.border.subtle}`, whiteSpace: 'nowrap' };
  const td: React.CSSProperties = { padding: '6px 10px', fontSize: 13, borderBottom: `1px solid ${color.border.subtle}`, whiteSpace: 'nowrap' };
  const kpi = (label: string, value: string, sub?: string, tone?: string) => (
    <Card padding="md" style={{ flex: '1 1 140px' }}>
      <Text as="div" size="micro" tone="muted" style={{ textTransform: 'uppercase', letterSpacing: 0.5 }}>{label}</Text>
      <div style={{ fontSize: 22, fontWeight: 700, color: tone || color.text.primary }}>{value}</div>
      {sub && <Text as="div" size="micro" tone="muted">{sub}</Text>}
    </Card>
  );
  const sentAll = steps.reduce((n, s) => n + (stats.steps.get(s.id)?.sent || 0), 0);
  const repliedAll = steps.reduce((n, s) => n + (stats.steps.get(s.id)?.replied || 0), 0);
  return (
    <div style={{ padding: space.lg, maxWidth: 1100 }}>
      <BetaNote />
      <div style={{ display: 'flex', gap: space.md, flexWrap: 'wrap', marginBottom: space.lg }}>
        {kpi('In flow', String(stats.entered), `${stats.waiting} waiting on them`)}
        {kpi('Converted', `${percent(stats.converted, stats.entered)}%`, `${stats.converted} people`, color.success.base)}
        {kpi('Closed', `${percent(stats.lost, stats.entered)}%`, `${stats.lost} people`)}
        {kpi('Reply rate', `${percent(repliedAll, sentAll)}%`, `${repliedAll} answers to ${sentAll} sends`)}
        {kpi('Your turn', String(stats.yourTurn), 'they answered — you owe the next message', color.accent.base)}
      </div>

      <Card padding="md" style={{ marginBottom: space.lg, overflowX: 'auto' }}>
        <Text as="h3" size="strong" weight="bold" style={{ margin: `0 0 ${space.sm}px` }}>Every statement</Text>
        <table style={{ borderCollapse: 'collapse', width: '100%' }}>
          <thead><tr>
            <th style={th}>Step</th><th style={th}>Here now</th><th style={th}>Sent</th><th style={th}>Replied</th>
            <th style={{ ...th, color: OUTCOME_COLOR.yes.fg }}>✓ Positive</th><th style={{ ...th, color: OUTCOME_COLOR.no.fg }}>✗ Negative</th>
            <th style={{ ...th, color: OUTCOME_COLOR.exception.fg }}>⚠ Exception</th><th style={th}>Converted after</th><th style={th}>Versions</th>
          </tr></thead>
          <tbody>
            {steps.map((n) => {
              const s = stats.steps.get(n.id);
              const msg = n.kind === 'message';
              const split = msg && isSplit(n);
              const versionCell = (v: StepVariant) => {
                const tpl = stepTemplate(store, n, v.id);
                const list = s?.versions.filter((x) => x.variantId === v.id) || [];
                return tpl && list.length
                  ? list.map((x) => (
                    <span key={x.versionId} style={{ marginRight: 8 }} title={`${x.sent} sent, ${x.replied} replied, ${x.yes} positive`}>
                      <strong>{versionIndexLabel(tpl, x.versionId)}</strong> ✓{percent(x.yes, x.sent)}%
                    </span>
                  ))
                  : '—';
              };
              const verdict = split ? splitVerdict(n, s) : null;
              return (
                <React.Fragment key={n.id}>
                <tr>
                  <td style={{ ...td, fontWeight: 600 }}>{KIND_SYMBOL[n.kind]} {n.title}</td>
                  <td style={td}>{s?.now || 0}</td>
                  <td style={td}>{msg ? s?.sent || 0 : '—'}</td>
                  <td style={td}>{msg ? `${percent(s?.replied || 0, s?.sent || 0)}%` : '—'}</td>
                  <td style={{ ...td, color: OUTCOME_COLOR.yes.fg }}>{msg ? `${percent(s?.yes || 0, s?.replied || 0)}%` : '—'}</td>
                  <td style={{ ...td, color: OUTCOME_COLOR.no.fg }}>{msg ? `${percent(s?.no || 0, s?.replied || 0)}%` : '—'}</td>
                  <td style={{ ...td, color: OUTCOME_COLOR.exception.fg }}>{msg ? `${percent(s?.exception || 0, s?.replied || 0)}%` : '—'}</td>
                  <td style={{ ...td, color: color.success.base }}>{percent(s?.convertedAfter || 0, s?.reached || 0)}% <Text size="micro" tone="muted">of {s?.reached || 0}</Text></td>
                  <td style={td}>
                    {split ? <Text size="micro" tone="muted">{verdict ? verdictText(verdict) : 'Split test, one message being sent'}</Text> : msg ? versionCell(stepVariants(n)[0]) : '—'}
                  </td>
                </tr>
                {split && stepVariants(n).map((v) => {
                  const r = s?.variants.find((x) => x.variantId === v.id);
                  return (
                    <tr key={v.id} style={{ background: color.surface.sunken }}>
                      <td style={{ ...td, paddingLeft: 28 }}>↳ {v.name}{v.off && <Text size="micro" tone="muted"> (off)</Text>}</td>
                      <td style={td}>—</td>
                      <td style={td}>{r?.sent || 0}</td>
                      <td style={td}>{percent(r?.replied || 0, r?.sent || 0)}%</td>
                      <td style={{ ...td, color: OUTCOME_COLOR.yes.fg }}>{percent(r?.yes || 0, r?.replied || 0)}%</td>
                      <td style={{ ...td, color: OUTCOME_COLOR.no.fg }}>{percent(r?.no || 0, r?.replied || 0)}%</td>
                      <td style={{ ...td, color: OUTCOME_COLOR.exception.fg }}>{percent(r?.exception || 0, r?.replied || 0)}%</td>
                      <td style={{ ...td, color: color.success.base }}>{percent(r?.convertedAfter || 0, r?.sent || 0)}% <Text size="micro" tone="muted">of {r?.sent || 0}</Text></td>
                      <td style={td}>{versionCell(v)}</td>
                    </tr>
                  );
                })}
                </React.Fragment>
              );
            })}
          </tbody>
        </table>
        <Text as="p" size="micro" tone="muted" style={{ margin: `${space.sm}px 0 0` }}>
          Replied is of those sent; ✓ ✗ ⚠ are shares of the answers. A version’s ✓ is of the people it was sent to, and each answer is credited to the version they last received.
        </Text>
      </Card>

      <Card padding="md">
        <Text as="h3" size="strong" weight="bold" style={{ margin: `0 0 ${space.xs}px` }}>Objections and exceptions</Text>
        <Text as="p" size="small" tone="muted" style={{ margin: `0 0 ${space.sm}px` }}>Most common first. “Still converted” is whether the rebuttal works.</Text>
        {stats.objections.length === 0 ? <Text size="small" tone="muted">None logged yet.</Text> : (
          <table style={{ borderCollapse: 'collapse', width: '100%' }}>
            <thead><tr><th style={th}>Exception</th><th style={th}>At step</th><th style={th}>Times</th><th style={th}>Answered by</th><th style={th}>Still converted</th></tr></thead>
            <tbody>
              {stats.objections.map((o, i) => (
                <tr key={i}>
                  <td style={{ ...td, color: OUTCOME_COLOR.exception.fg, fontWeight: 600 }}>⚠ {o.label}{!o.response && <Text size="micro" tone="muted"> (not in the flow)</Text>}</td>
                  <td style={td}>{nodeById(tracker, o.nodeId)?.title || 'deleted step'}</td>
                  <td style={td}>{o.count}</td>
                  <td style={td}>{nodeById(tracker, o.response?.to)?.title || '—'}</td>
                  <td style={{ ...td, color: color.success.base }}>{percent(o.convertedAfter, o.count)}%</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </div>
  );
}
