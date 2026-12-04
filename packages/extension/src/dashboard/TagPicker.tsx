// The one tag picker. Every dashboard surface that chooses tags renders this:
// Advanced search conditions (and so action filters and audiences), the
// contact card's "+ Add tag", the contact list's "Browse all", bulk edit,
// action steps and tag triggers, the follow-ups and campaign filters, and CSV
// import. The Messenger panel's "+ Tag" draws the same rows from the same
// logic (../tagPicker.ts) in plain DOM.
//
// Three modes:
//   multi  — toggle any number; stays open between picks; chips beside the trigger
//   single — one tag (optionally a "clear" row); closes on a pick
//   bulk   — for a selection of contacts: shows who holds what (all/some/none),
//            STAGES clicks, and writes nothing until Apply
//
// The panel is portalled to <body> and positioned fixed on its own layer
// (layer.menu), so neither a scrolling column nor the Advanced search overlay
// can clip or cover it. It repositions on scroll and resize, and closes on a
// press outside it, on Escape (after clearing the search), Done or a pick.

import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Chip, color, fontSize, radius, space } from '../ui/primitives';
import { elevation, layer } from '../ui/tokens';
import { useSyncedPref } from '../ui/prefs';
import {
  tagPickerRows, tagPickerSections, tagPickerScopes, toggleTag, toggleAll, tagLabel,
  bulkState, nextBulkChange, effectiveBulkState, bulkEdits, creatableName, pushRecent, moveActive, newTagColor,
  RECENT_KEY, UNGROUPED_KEY, TAG_PICKER_SORT_PREF, RECENT_TAGS_PREF,
  type BulkChange, type BulkState, type TagPickerMode, type TagPickerSort, type TagRow,
} from '../tagPicker';
import type { Conversation, Tag, TagGroup } from '../storage';

export interface TagPickerBulk {
  /** How many of the selected contacts hold each tag. */
  counts: ReadonlyMap<string, number>;
  /** How many contacts are selected. */
  total: number;
  onApply: (edits: { add: string[]; remove: string[] }) => void | Promise<void>;
}

export interface TagPickerProps {
  tags: Record<string, Tag>;
  groups: Record<string, TagGroup>;
  mode: TagPickerMode;
  /** Names the panel (and the trigger, in single mode), e.g. "Tags", "Contact tag". */
  label: string;
  selected?: string[];
  onChange?: (ids: string[]) => void;
  bulk?: TagPickerBulk;
  /** Contacts per tag: adds a count column and the "Most used" sort. */
  usage?: ReadonlyMap<string, number>;
  /** The contact being tagged: hints say what a pick replaces. */
  conv?: Conversation;
  exclude?: (tag: Tag) => boolean;
  /** Offers "Create “…”" when the search names no existing tag. */
  onCreate?: (name: string, tagColor: string) => void | Promise<void>;
  /** multi/bulk trigger text. */
  triggerLabel?: string;
  /** single: what the trigger says with nothing chosen. */
  placeholder?: string;
  /** single: a row at the top that clears the choice, e.g. "Any tag". */
  clearLabel?: string;
  /** multi: chips for the chosen tags beside the trigger (default on). */
  showSelection?: boolean;
  /** multi: shown in place of chips when nothing is chosen. */
  emptyText?: string;
  disabled?: boolean;
  style?: React.CSSProperties;
}

const SORT_LABELS: Record<TagPickerSort, string> = { group: 'Group order', usage: 'Most used', az: 'A to Z' };
const PANEL_MAX_WIDTH = 480;
const RAIL_MIN_WIDTH = 420;
const GAP = 4;

const parseRecent = (raw: string): string[] => {
  try { return pushRecent(JSON.parse(raw || '[]'), []); } catch { return []; }
};

export function TagPicker(props: TagPickerProps) {
  const { mode, label, tags, selected = [], onChange, showSelection = true, emptyText, triggerLabel, placeholder, disabled, style } = props;
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);

  // Focus goes back to the trigger when the panel closed because of something
  // done in it (Escape, Done, a pick); not after a press somewhere else.
  const close = (focusTrigger: boolean) => {
    setOpen(false);
    if (focusTrigger) triggerRef.current?.focus();
  };

  const trigger = mode === 'single' ? (
    <button
      ref={triggerRef}
      type="button"
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-label={`${label}: ${selected[0] ? tagLabel(selected[0], tags) : placeholder || 'none'}`}
      disabled={disabled}
      onClick={() => setOpen((o) => !o)}
      style={{
        display: 'inline-flex', alignItems: 'center', gap: space.xs, minWidth: 150, maxWidth: '100%',
        padding: '5px 8px', border: `1px solid ${color.border.control}`, borderRadius: radius.sm,
        background: color.surface.raised, color: color.text.primary, font: 'inherit', fontSize: fontSize.small,
        cursor: disabled ? 'not-allowed' : 'pointer', textAlign: 'left', ...style,
      }}
    >
      {selected[0] && <Dot fill={tags[selected[0]]?.color} />}
      <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: selected[0] ? undefined : color.text.muted }}>
        {selected[0] ? tagLabel(selected[0], tags) : placeholder || 'Choose…'}
      </span>
      <span aria-hidden="true" style={{ color: color.text.muted, fontSize: 10 }}>▾</span>
    </button>
  ) : (
    <button
      ref={triggerRef}
      type="button"
      aria-haspopup="dialog"
      aria-expanded={open}
      disabled={disabled}
      onClick={() => setOpen((o) => !o)}
      style={{
        border: `1px dashed ${color.accent.base}`, background: color.surface.raised, color: color.accent.base,
        borderRadius: radius.sm, font: 'inherit', fontSize: fontSize.micro, fontWeight: 600, padding: '3px 9px',
        cursor: disabled ? 'not-allowed' : 'pointer', whiteSpace: 'nowrap',
      }}
    >
      {triggerLabel || (mode === 'bulk' ? 'Edit tags…' : '+ Choose')}
    </button>
  );

  const panel = open && typeof document !== 'undefined' && createPortal(
    <TagPickerPanel {...props} selected={selected} anchor={triggerRef} onClose={close} />,
    document.body,
  );

  if (mode !== 'multi' || !showSelection) return <>{trigger}{panel}</>;

  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: space.xs, alignItems: 'center', minWidth: 0, ...style }}>
      {selected.length === 0 && emptyText && <span style={{ fontSize: fontSize.micro, color: color.text.muted }}>{emptyText}</span>}
      {selected.map((id) => {
        const name = tagLabel(id, tags);
        return (
          <Chip
            key={id}
            label={name}
            fill={tags[id]?.color || color.border.control}
            hidden={tags[id]?.hideInSidebar}
            onRemove={() => onChange?.(selected.filter((x) => x !== id))}
            removeLabel={`Remove ${name}`}
          />
        );
      })}
      {trigger}
      {panel}
    </div>
  );
}

function Dot({ fill }: { fill?: string }) {
  return <span aria-hidden="true" style={{ width: 10, height: 10, borderRadius: '50%', flex: '0 0 auto', background: fill || color.border.control }} />;
}

/** One keyboard-reachable line of the list. */
type Item =
  | { kind: 'clear' }
  | { kind: 'tag'; row: TagRow }
  | { kind: 'create'; name: string };

function TagPickerPanel({
  tags, groups, mode, label, selected = [], onChange, bulk, usage, conv, exclude, onCreate, clearLabel, anchor, onClose,
}: TagPickerProps & { anchor: React.RefObject<HTMLButtonElement>; onClose: (focusTrigger: boolean) => void }) {
  const baseId = useId().replace(/:/g, '');
  const panelRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const [query, setQuery] = useState('');
  const [scope, setScope] = useState<string | null>(null);
  const [staged, setStaged] = useState<Record<string, BulkChange>>({});
  const [createColor, setCreateColor] = useState(() => newTagColor());
  const [pos, setPos] = useState<{ top: number; left: number; width: number }>({ top: 0, left: 0, width: PANEL_MAX_WIDTH });

  const [sortPref, setSortPref] = useSyncedPref<string>(TAG_PICKER_SORT_PREF, 'group');
  const [recentRaw, setRecentRaw] = useSyncedPref<string>(RECENT_TAGS_PREF, '[]');
  const recent = useMemo(() => parseRecent(recentRaw), [recentRaw]);
  const remember = (ids: string[]) => setRecentRaw(JSON.stringify(pushRecent(recent, ids)));

  const counts = usage ?? bulk?.counts;
  const sorts: TagPickerSort[] = counts ? ['group', 'usage', 'az'] : ['group', 'az'];
  const sort: TagPickerSort = (sorts as string[]).includes(sortPref) ? (sortPref as TagPickerSort) : 'group';

  const rows = useMemo(
    () => tagPickerRows({ tags, groups, query, scope, recent, sort, usage: counts, exclude, conv }),
    [tags, groups, query, scope, recent, sort, counts, exclude, conv],
  );
  // Headings only for the whole list: a scope is already one group (or Recent, in its own order).
  const sections = useMemo(() => tagPickerSections(rows, { sort: scope === null ? sort : 'az', query }), [rows, sort, scope, query]);
  const scopes = useMemo(() => tagPickerScopes({ tags, groups, selected, recent, exclude }), [tags, groups, selected, recent, exclude]);
  const createName = onCreate ? creatableName(query, tags) : null;

  const items: Item[] = useMemo(() => [
    ...(mode === 'single' && clearLabel && !query.trim() ? [{ kind: 'clear' as const }] : []),
    ...rows.map((row) => ({ kind: 'tag' as const, row })),
    ...(createName ? [{ kind: 'create' as const, name: createName }] : []),
  ], [mode, clearLabel, query, rows, createName]);
  const firstTag = items.findIndex((i) => i.kind !== 'clear');
  const [active, setActive] = useState(-1);
  // Back to the first tag whenever the list itself changes.
  useEffect(() => { setActive(firstTag >= 0 ? firstTag : items.length ? 0 : -1); }, [query, scope, sort]); // eslint-disable-line react-hooks/exhaustive-deps
  const activeIndex = active >= items.length ? items.length - 1 : active < 0 && items.length ? (firstTag >= 0 ? firstTag : 0) : active;

  // ---- placement --------------------------------------------------------
  useLayoutEffect(() => {
    const place = () => {
      const a = anchor.current?.getBoundingClientRect();
      const vw = window.innerWidth || 1024;
      const vh = window.innerHeight || 768;
      const width = Math.min(PANEL_MAX_WIDTH, vw - 16);
      const height = panelRef.current?.offsetHeight || 0;
      let top = (a?.bottom ?? 0) + GAP;
      if (a && height && top + height > vh - 8 && a.top - GAP - height >= 8) top = a.top - GAP - height;
      const left = Math.max(8, Math.min(a?.left ?? 0, vw - width - 8));
      setPos((p) => (p.top === top && p.left === left && p.width === width ? p : { top, left, width }));
    };
    place();
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => {
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
    };
  }, [anchor, rows.length]);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    searchRef.current?.focus({ preventScroll: true });
    const outside = (e: MouseEvent) => {
      const t = e.target as Node;
      if (panelRef.current?.contains(t) || anchor.current?.contains(t)) return;
      onCloseRef.current(false);
    };
    document.addEventListener('mousedown', outside);
    return () => document.removeEventListener('mousedown', outside);
  }, [anchor]);

  // Keep the highlighted row in view (by hand: scrollIntoView would scroll the page too).
  useEffect(() => {
    const list = listRef.current;
    const el = activeIndex >= 0 ? document.getElementById(`${baseId}-opt-${activeIndex}`) : null;
    if (!list || !el) return;
    const above = el.offsetTop - list.scrollTop;
    const below = el.offsetTop + el.offsetHeight - list.scrollTop - list.clientHeight;
    if (above < 0) list.scrollTop += above;
    else if (below > 0) list.scrollTop += below;
  }, [activeIndex, baseId]);

  // ---- actions ----------------------------------------------------------
  const bulkInitial = (id: string): BulkState => bulkState(bulk?.counts.get(id) || 0, bulk?.total || 0);

  const activate = async (item: Item | undefined) => {
    if (!item) return;
    if (item.kind === 'clear') { onChange?.([]); onClose(true); return; }
    if (item.kind === 'create') {
      await onCreate?.(item.name, createColor);
      setQuery('');
      setCreateColor(newTagColor());
      return;
    }
    const id = item.row.tag.id;
    if (mode === 'bulk') {
      setStaged((s) => {
        const next = { ...s };
        const change = nextBulkChange(bulkInitial(id), s[id]);
        if (change) next[id] = change; else delete next[id];
        return next;
      });
      return;
    }
    if (mode === 'single') {
      remember([id]);
      onChange?.(toggleTag(selected, id, 'single'));
      onClose(true);
      return;
    }
    if (!selected.includes(id)) remember([id]);
    onChange?.(toggleTag(selected, id, 'multi'));
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    const n = items.length;
    let handled = true;
    if (e.key === 'ArrowDown') setActive(moveActive(activeIndex, 1, n));
    else if (e.key === 'ArrowUp') setActive(moveActive(activeIndex, -1, n));
    else if (e.key === 'Home') setActive(n ? 0 : -1);
    else if (e.key === 'End') setActive(n - 1);
    else if (e.key === 'Enter') void activate(items[activeIndex]);
    else if (e.key === 'Escape') { if (query) setQuery(''); else onClose(true); }
    else handled = false;
    if (handled) { e.preventDefault(); e.stopPropagation(); }
  };

  const edits = bulkEdits(staged);
  const changes = edits.add.length + edits.remove.length;
  const scoped = scope !== null && scope !== RECENT_KEY;
  const scopedIds = scoped ? rows.map((r) => r.tag.id) : [];
  const allScopedChosen = scopedIds.length > 0 && scopedIds.every((id) => selected.includes(id));
  const showRail = pos.width >= RAIL_MIN_WIDTH && scopes.some((s) => s.key !== null && s.key !== UNGROUPED_KEY);
  const listId = `${baseId}-list`;

  const optionRow = (item: Item, i: number) => {
    const isActive = i === activeIndex;
    const common = {
      id: `${baseId}-opt-${i}`,
      role: 'option' as const,
      onMouseDown: (e: React.MouseEvent) => e.preventDefault(),
      onMouseMove: () => { if (!isActive) setActive(i); },
      onClick: () => void activate(item),
    };
    const rowStyle: React.CSSProperties = {
      display: 'flex', alignItems: 'center', gap: space.sm, padding: '5px 8px', borderRadius: radius.sm,
      cursor: 'pointer', fontSize: fontSize.small, background: isActive ? color.surface.selected : 'transparent',
    };
    if (item.kind === 'clear') {
      return <div key="clear" {...common} aria-selected={selected.length === 0} style={{ ...rowStyle, color: color.text.secondary }}>{clearLabel}</div>;
    }
    if (item.kind === 'create') {
      return (
        <div key="create" {...common} aria-selected={false} style={{ ...rowStyle, color: color.accent.base, fontWeight: 600 }}>
          <Dot fill={createColor} />Create “{item.name}”
        </div>
      );
    }
    const { tag, hint, count } = item.row;
    let state: BulkState | undefined;
    let mark: React.ReactNode;
    let info = hint;
    let isSelected: boolean;
    if (mode === 'bulk') {
      const initial = bulkInitial(tag.id);
      const change = staged[tag.id];
      state = effectiveBulkState(initial, change);
      isSelected = state === 'all';
      const held = bulk?.counts.get(tag.id) || 0;
      const what = change === 'add' ? `will add to all ${bulk?.total ?? 0}`
        : change === 'remove' ? `will remove from ${held}`
          : held ? `${held} of ${bulk?.total ?? 0}` : '';
      info = [what, hint].filter(Boolean).join(' · ');
      mark = state === 'all' ? '✓' : state === 'some' ? '–' : '';
    } else {
      isSelected = selected.includes(tag.id);
      mark = isSelected ? '✓' : '';
    }
    return (
      <div key={tag.id} {...common} aria-selected={isSelected} data-state={state} style={rowStyle}>
        <span aria-hidden="true" style={{
          width: 16, height: 16, flex: '0 0 auto', display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
          border: `1px solid ${isSelected || state === 'some' ? color.accent.base : color.border.control}`,
          borderRadius: mode === 'single' ? '50%' : 4, fontSize: 11, fontWeight: 700,
          background: isSelected ? color.accent.base : color.surface.raised, color: isSelected ? color.surface.raised : color.accent.base,
        }}>{mark}</span>
        <Dot fill={tag.color} />
        <span data-tag-name="" style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: color.text.primary }}>{tag.name}</span>
        <span style={{ marginLeft: 'auto', fontSize: fontSize.micro, color: color.text.muted, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{info}</span>
        {usage && <span style={{ minWidth: 24, textAlign: 'right', fontSize: fontSize.micro, color: color.text.muted }}>{count || ''}</span>}
      </div>
    );
  };

  // Item index of each tag row, for ids and the keyboard.
  const offset = items.findIndex((i) => i.kind === 'tag');

  const link: React.CSSProperties = {
    border: 'none', background: 'none', padding: 0, color: color.accent.base, font: 'inherit',
    fontSize: fontSize.micro, fontWeight: 600, cursor: 'pointer',
  };
  const footBtn = (primary: boolean, enabled = true): React.CSSProperties => ({
    border: `1px solid ${primary ? color.accent.base : color.border.control}`, borderRadius: radius.sm,
    background: primary ? color.accent.base : color.surface.raised, color: primary ? color.surface.raised : color.text.secondary,
    font: 'inherit', fontSize: fontSize.micro, fontWeight: 600, padding: '4px 10px',
    cursor: enabled ? 'pointer' : 'not-allowed', opacity: enabled ? 1 : 0.5,
  });

  return (
    <div
      ref={panelRef}
      role="dialog"
      aria-label={label}
      // Events from the portal still bubble through React to the trigger's
      // ancestors (a contact row, a form): stop them here.
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
      style={{
        position: 'fixed', top: pos.top, left: pos.left, width: pos.width, zIndex: layer.menu,
        display: 'flex', flexDirection: 'column', maxHeight: 'min(440px, 70vh)',
        background: color.surface.raised, border: `1px solid ${color.border.subtle}`, borderRadius: 10,
        boxShadow: elevation.lg, fontSize: fontSize.small, color: color.text.primary,
      }}
    >
      <div style={{ display: 'flex', gap: space.sm, padding: space.sm, borderBottom: `1px solid ${color.border.subtle}` }}>
        <input
          ref={searchRef}
          type="text"
          role="combobox"
          aria-label="Search tags"
          aria-expanded={true}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={activeIndex >= 0 ? `${baseId}-opt-${activeIndex}` : undefined}
          autoComplete="off"
          spellCheck={false}
          placeholder={onCreate ? 'Search or create a tag' : 'Search tags or groups'}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onKeyDown}
          style={{
            flex: 1, minWidth: 0, padding: '6px 9px', border: `1px solid ${color.accent.base}`, borderRadius: radius.sm,
            font: 'inherit', fontSize: fontSize.small, outline: 'none', background: color.surface.raised, color: color.text.primary,
          }}
        />
        <select
          aria-label="Sort tags"
          value={sort}
          onChange={(e) => setSortPref(e.target.value)}
          style={{ padding: '5px 6px', border: `1px solid ${color.border.control}`, borderRadius: radius.sm, font: 'inherit', fontSize: fontSize.micro, background: color.surface.raised, color: color.text.secondary }}
        >
          {sorts.map((s) => <option key={s} value={s}>{SORT_LABELS[s]}</option>)}
        </select>
      </div>

      <div style={{ display: 'flex', minHeight: 0, flex: 1 }}>
        {showRail && (
          <nav aria-label="Tag groups" style={{ flex: '0 0 140px', borderRight: `1px solid ${color.border.subtle}`, padding: space.xs, overflowY: 'auto' }}>
            {scopes.map((s) => {
              const on = s.key === scope;
              return (
                <button
                  key={s.key ?? 'all'}
                  type="button"
                  aria-pressed={on}
                  data-scope-label={s.label}
                  onClick={() => { setScope(s.key); searchRef.current?.focus({ preventScroll: true }); }}
                  style={{
                    display: 'flex', alignItems: 'center', gap: 6, width: '100%', border: 'none', borderRadius: radius.sm,
                    padding: '5px 6px', font: 'inherit', fontSize: fontSize.micro, textAlign: 'left', cursor: 'pointer',
                    background: on ? color.surface.selected : 'transparent', color: on ? color.accent.base : color.text.secondary,
                    fontWeight: on ? 700 : 500,
                  }}
                >
                  {s.color && <Dot fill={s.color} />}
                  <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{s.label}</span>
                  <span style={{ color: color.text.muted, fontWeight: 400 }}>
                    {mode === 'multi' && s.selected ? `${s.selected}/` : ''}{s.total}
                  </span>
                </button>
              );
            })}
          </nav>
        )}

        <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
          {mode === 'multi' && scoped && scopedIds.length > 0 && !query.trim() && (
            <div style={{ display: 'flex', justifyContent: 'flex-end', padding: `${space.xs}px ${space.sm}px 0` }}>
              <button type="button" style={link} onClick={() => onChange?.(toggleAll(selected, scopedIds))}>
                {allScopedChosen ? 'Clear these' : `Select all ${scopedIds.length}`}
              </button>
            </div>
          )}
          <div
            ref={listRef}
            id={listId}
            role="listbox"
            aria-label={label}
            aria-multiselectable={mode !== 'single'}
            style={{ position: 'relative', overflowY: 'auto', padding: space.xs, flex: 1, minHeight: 120 }}
          >
            {items[0]?.kind === 'clear' && optionRow(items[0], 0)}
            {sections.map((s) => (
              <div key={s.key} role="presentation">
                {s.label && (
                  <div role="presentation" data-section-label="" style={{
                    display: 'flex', alignItems: 'center', gap: 6, padding: '6px 8px 2px',
                    fontSize: 10, fontWeight: 700, letterSpacing: 0.4, textTransform: 'uppercase', color: color.text.muted,
                  }}>
                    {s.label}
                  </div>
                )}
                {s.rows.map((row, k) => optionRow({ kind: 'tag', row }, offset + s.start + k))}
              </div>
            ))}
            {createName && optionRow(items[items.length - 1], items.length - 1)}
            {rows.length === 0 && !createName && (
              <div style={{ padding: '8px', color: color.text.muted, fontSize: fontSize.micro }}>
                {Object.keys(tags).length === 0 ? 'No tags yet.' : 'No tags match'}
              </div>
            )}
          </div>
          {createName && (
            <label style={{ display: 'flex', alignItems: 'center', gap: space.xs, padding: `0 ${space.sm}px ${space.xs}px`, fontSize: fontSize.micro, color: color.text.muted }}>
              Colour for the new tag
              <input
                type="color"
                aria-label="New tag colour"
                value={createColor}
                onChange={(e) => setCreateColor(e.target.value)}
                style={{ width: 28, height: 20, padding: 0, border: 'none', background: 'none', cursor: 'pointer' }}
              />
            </label>
          )}
        </div>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: space.sm, padding: `${space.xs}px ${space.sm}px`, borderTop: `1px solid ${color.border.subtle}` }}>
        <span style={{ flex: 1, minWidth: 0, fontSize: 10, color: color.text.muted }}>
          ↑↓ to move · Enter to {mode === 'bulk' ? 'change' : 'select'} · Esc to close
          {mode === 'multi' && ` · ${selected.length} selected`}
          {mode === 'bulk' && ` · ${changes} change${changes === 1 ? '' : 's'}`}
        </span>
        {mode === 'multi' && selected.length > 0 && (
          <button type="button" style={link} onClick={() => onChange?.([])}>Clear</button>
        )}
        {mode === 'bulk' ? (
          <>
            <button type="button" style={footBtn(false)} onClick={() => onClose(true)}>Cancel</button>
            <button
              type="button"
              disabled={changes === 0}
              style={footBtn(true, changes > 0)}
              // Closes at once: the caller shows its own busy state while the write lands.
              onClick={() => { remember(edits.add); void bulk?.onApply(edits); onClose(true); }}
            >
              Apply to {bulk?.total ?? 0}
            </button>
          </>
        ) : (
          <button type="button" style={footBtn(mode === 'multi')} onClick={() => onClose(true)}>Done</button>
        )}
      </div>
    </div>
  );
}
