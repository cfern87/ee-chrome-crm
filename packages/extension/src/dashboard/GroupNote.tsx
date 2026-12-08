// Notes on search groups: the field for writing one, the folded-up group that
// shows only its note, and the hover outline of what is folded away.
//
// The outline is deliberately not a sentence. It is laid out the way the builder
// is — one condition per line, AND/OR in a gutter, nested groups indented
// behind a coloured rail — so it can be read the same way.

import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { color, radius, elevation, layer } from '../ui/tokens';
import { useSyncedPref } from '../ui/prefs';
import {
  countConditions, conditionIssue, outlineQuery,
  type Combinator, type QueryGroup, type QueryNode, type QueryContext, type FieldDef, type OutlineNode,
} from '../search';

// ---- which groups are folded ---------------------------------------------

export const COLLAPSED_GROUPS_KEY = 'collapsedSearchGroups';
// In Chrome Sync mode all settings share one 8 KB item, so the list is bounded;
// the longest-folded group simply shows expanded again.
const MAX_COLLAPSED = 60;

const split = (raw: string) => (raw ? raw.split(' ') : []);

export function useCollapsedGroups() {
  const [raw, setRaw] = useSyncedPref<string>(COLLAPSED_GROUPS_KEY, '');
  const ids = split(raw);
  return {
    isCollapsed: (id: string) => ids.includes(id),
    setCollapsed: (id: string, on: boolean) => setRaw((prev) => {
      const rest = split(prev).filter((x) => x !== id);
      return (on ? [id, ...rest].slice(0, MAX_COLLAPSED) : rest).join(' ');
    }),
  };
}

// ---- writing a note ------------------------------------------------------

export function NoteField({ value, maxLength, autoFocus, onChange, onDone }: {
  value: string;
  maxLength: number;
  autoFocus?: boolean;
  onChange: (next: string) => void;
  onDone: () => void;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  // As tall as its text, so a long note never hides inside a scrollbar.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    if (el.scrollHeight) el.style.height = `${el.scrollHeight + 2}px`;
  }, [value]);
  return (
    <textarea
      ref={ref}
      autoFocus={autoFocus}
      rows={1}
      value={value}
      maxLength={maxLength}
      onChange={(e) => onChange(e.target.value)}
      onBlur={onDone}
      aria-label="Group note"
      placeholder="What is this group for? e.g. “Warm leads we haven’t chased yet”"
      style={{
        display: 'block', width: '100%', boxSizing: 'border-box', resize: 'none', overflow: 'hidden',
        marginBottom: 6, padding: '5px 7px', fontFamily: 'inherit', fontSize: 12, lineHeight: 1.5,
        color: color.text.primary, background: color.surface.raised,
        border: `1px solid ${color.border.control}`, borderRadius: 5,
      }}
    />
  );
}

// ---- the read-only outline -----------------------------------------------

type OutlineGroupNode = Extract<OutlineNode, { type: 'group' }>;

/**
 * What a group does with its lines, for the builder and the outline alike.
 * Negation goes in front ("NOT a match if…") so the AND / OR written between
 * the lines stays literally true.
 */
export function groupHeading(node: { combinator: Combinator; negate?: boolean; children: unknown[] }): string {
  // An empty group matches everyone, negated or not.
  if (node.children.length === 0) return 'Empty group: matches everyone';
  const lead = node.negate ? 'NOT a match if' : 'Match if';
  if (node.children.length === 1) return `${lead} this is true:`;
  return node.combinator === 'and' ? `${lead} ALL of these are true:` : `${lead} ANY of these is true:`;
}

function Pill({ text, tint }: { text: string; tint?: string }) {
  return (
    <span style={{
      display: 'inline-block', padding: '0 6px', margin: '0 3px 2px 0', borderRadius: 10, fontWeight: 600,
      border: `1px solid ${tint || color.border.subtle}`, background: tint ? `${tint}22` : color.surface.sunken,
      color: color.text.primary,
    }}>
      {text}
    </span>
  );
}

function ConditionLine({ node }: { node: Extract<OutlineNode, { type: 'condition' }> }) {
  const { subject, op, values, shape } = node.parts;
  return (
    <div>
      <span style={{ fontWeight: 700, color: node.unfinished ? color.text.muted : undefined }}>{subject}</span>{' '}
      <span style={{ color: node.unfinished ? color.text.muted : color.text.secondary }}>{op}</span>{' '}
      {shape === 'range'
        ? <><Pill text={values[0].text || '?'} /> <span style={{ color: color.text.secondary }}>and</span> <Pill text={values[1].text || '?'} /></>
        : values.map((v, i) => <Pill key={i} text={v.text || '?'} tint={v.color} />)}
      {node.unfinished && <div style={{ color: color.warning.base }}>⚠ Unfinished: ignored until completed</div>}
    </div>
  );
}

function OutlineGroup({ node, depth, accentFor, hideNote }: {
  node: OutlineGroupNode;
  depth: number;
  accentFor: (depth: number) => string;
  hideNote?: boolean;
}) {
  const accent = accentFor(depth);
  return (
    <div style={{ borderLeft: `3px solid ${accent}`, paddingLeft: 8 }}>
      {!hideNote && node.note && <div style={{ fontWeight: 600, overflowWrap: 'anywhere' }}>{node.note}</div>}
      <div style={{ fontSize: 11, fontWeight: 600, color: node.negate ? color.danger.base : accent, marginBottom: 2 }}>
        {groupHeading(node)}
      </div>
      <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
        {node.children.map((child, i) => (
          <li key={child.id} data-outline-line style={{ display: 'flex', gap: 6, padding: child.type === 'group' ? '6px 0' : '3px 0' }}>
            {/* Always there, so every level is indented even with one line. */}
            <span style={{ flex: '0 0 28px', fontSize: 11, fontWeight: 700, color: accent }}>
              {i > 0 ? node.combinator.toUpperCase() : ''}
            </span>
            <div style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>
              {child.type === 'group'
                ? <OutlineGroup node={child} depth={depth + 1} accentFor={accentFor} />
                : <ConditionLine node={child} />}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

// ---- the folded group ----------------------------------------------------

function countUnfinished(node: QueryNode, fields: FieldDef[]): number {
  if (node.type === 'condition') return conditionIssue(node, fields) ? 1 : 0;
  return node.children.reduce((n, c) => n + countUnfinished(c, fields), 0);
}

const HOVER_OPEN_MS = 150;
const HOVER_CLOSE_MS = 150;
const TIP_WIDTH = 440;

/** Below the card when it fits, else above, else wherever there is more room. */
export function placeTip(card: { top: number; bottom: number; left: number }, tipHeight: number, view: { width: number; height: number }) {
  const gap = 6;
  const edge = 8;
  const width = Math.min(TIP_WIDTH, view.width - edge * 2);
  const left = Math.max(edge, Math.min(card.left, view.width - width - edge));
  const below = view.height - card.bottom - gap - edge;
  const above = card.top - gap - edge;
  const useBelow = tipHeight <= below || below >= above;
  const maxHeight = Math.max(80, useBelow ? below : above);
  const top = useBelow ? card.bottom + gap : card.top - gap - Math.min(tipHeight, maxHeight);
  return { left, top, width, maxHeight };
}

export function CollapsedGroup({ group, fields, ctx, depth, accentFor, onExpand, title, action = 'click to edit', dataAttrs, label, footer }: {
  group: QueryGroup;
  fields: FieldDef[];
  ctx: QueryContext;
  depth: number;
  accentFor: (depth: number) => string;
  onExpand: () => void;
  /** What the card says; a group's own note when not given. */
  title?: React.ReactNode;
  /** What clicking does, in the card's hint line. */
  action?: string;
  /** Marks the card for tests and styling; `data-collapsed-group` when not given. */
  dataAttrs?: Record<string, string>;
  label?: string;
  /** Drawn inside the card's box, under the clickable part (e.g. "save as search…"). */
  footer?: React.ReactNode;
}) {
  const accent = accentFor(depth);
  const tipId = useId();
  const card = useRef<HTMLButtonElement>(null);
  const tip = useRef<HTMLDivElement>(null);
  const timer = useRef<number | undefined>(undefined);
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<ReturnType<typeof placeTip> | null>(null);

  const later = (next: boolean, ms: number) => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setOpen(next), ms);
  };
  const now = (next: boolean) => { window.clearTimeout(timer.current); setOpen(next); };
  useEffect(() => () => window.clearTimeout(timer.current), []);

  useLayoutEffect(() => {
    if (!open || !card.current || !tip.current) { setPlace(null); return; }
    setPlace(placeTip(card.current.getBoundingClientRect(), tip.current.scrollHeight + 2, { width: window.innerWidth, height: window.innerHeight }));
  }, [open, group]);

  useEffect(() => {
    if (!open) return undefined;
    // Escape closes just the outline, not the panel it is sitting in.
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); now(false); } };
    // A fixed box would be left behind when the page under it moves.
    const scroll = (e: Event) => { if (!tip.current?.contains(e.target as Node)) now(false); };
    window.addEventListener('keydown', key, true);
    window.addEventListener('scroll', scroll, true);
    return () => {
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('scroll', scroll, true);
    };
  }, [open]);

  const total = countConditions(group);
  const unfinished = countUnfinished(group, fields);
  const outline = open ? outlineQuery(group, ctx) : null;

  const box: React.CSSProperties = {
    border: `1px solid ${accent}33`, borderLeft: `3px solid ${accent}`, borderRadius: 6,
    background: depth % 2 === 0 ? '#fafbfc' : color.surface.raised,
  };
  const cardButton = (
      <button type="button"
        ref={card}
        {...(dataAttrs || { 'data-collapsed-group': group.id })}
        aria-expanded={false}
        aria-label={label}
        aria-describedby={open ? tipId : undefined}
        onClick={() => { now(false); onExpand(); }}
        onMouseEnter={() => later(true, HOVER_OPEN_MS)}
        onMouseLeave={() => later(false, HOVER_CLOSE_MS)}
        onFocus={() => now(true)}
        onBlur={() => later(false, HOVER_CLOSE_MS)}
        style={{
          display: 'flex', gap: 8, alignItems: 'flex-start', width: '100%', textAlign: 'left', cursor: 'pointer',
          ...(footer ? { border: 'none', background: 'transparent', padding: 0 } : { ...box, padding: 8 }),
          fontFamily: 'inherit', color: color.text.primary,
        }}
      >
        <span aria-hidden="true" style={{ color: accent, fontSize: 12, lineHeight: '18px' }}>▸</span>
        {/* width 0 + flex: the note wraps to the panel instead of widening it. */}
        <span style={{ flex: 1, width: 0, minWidth: 0 }}>
          <span style={{ display: 'block', fontSize: 12, fontWeight: 600, lineHeight: '18px', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
            {title ?? group.note}
          </span>
          <span style={{ display: 'block', fontSize: 11, color: color.text.muted, marginTop: 2 }}>
            {group.negate && <span style={{ color: color.danger.base, fontWeight: 700 }}>NOT group · </span>}
            {total} condition{total === 1 ? '' : 's'} hidden · hover to preview · {action}
            {unfinished > 0 && <span style={{ color: color.warning.base }}> · ⚠ {unfinished} unfinished (ignored)</span>}
          </span>
        </span>
      </button>
  );

  return (
    <>
      {/* With a footer the box is drawn round both, so the footer reads as part of this group. */}
      {footer ? (
        <div data-collapsed-box={group.id} style={{ ...box, padding: 8 }}>
          {cardButton}
          {footer}
        </div>
      ) : cardButton}

      {outline && outline.type === 'group' && createPortal(
        <div
          ref={tip}
          id={tipId}
          role="tooltip"
          onMouseEnter={() => window.clearTimeout(timer.current)}
          onMouseLeave={() => later(false, HOVER_CLOSE_MS)}
          // Using it with the mouse must not count as clicking away from the panel.
          onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); }}
          onClick={(e) => { e.stopPropagation(); now(false); onExpand(); }}
          style={{
            position: 'fixed', zIndex: layer.toast, boxSizing: 'border-box', overflowY: 'auto',
            left: place?.left ?? 0, top: place?.top ?? 0, width: place?.width ?? TIP_WIDTH, maxHeight: place?.maxHeight,
            visibility: place ? 'visible' : 'hidden',
            padding: 10, fontSize: 12, lineHeight: '18px', textAlign: 'left', cursor: 'pointer',
            background: color.surface.raised, color: color.text.primary,
            border: `1px solid ${color.border.subtle}`, borderRadius: radius.sm, boxShadow: elevation.lg,
          }}
        >
          {/* A group's own note is already on screen, right under the pointer. */}
          <OutlineGroup node={outline} depth={depth} accentFor={accentFor} hideNote={title === undefined} />
        </div>,
        document.body
      )}
    </>
  );
}
