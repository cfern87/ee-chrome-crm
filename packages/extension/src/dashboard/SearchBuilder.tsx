// Advanced search UI: the visual builder for the boolean query tree in
// search.ts, plus the saved-preset bar above it.
//
// The tree edits itself immutably from the leaves up — every editor gets the
// node it owns and a callback that hands a replacement back to its parent — so
// there is no lookup-by-id and no risk of a stale subtree overwriting a sibling.

import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { color, radius } from '../ui/primitives';
import { useSyncedPref } from '../ui/prefs';
import { bucketTags, showsGroupLabels } from '../tagGrouping';
import type { Tag, TagGroup, CustomFieldDef } from '../storage';
import {
  QueryGroup, QueryNode, Condition, Combinator, SavedSearch, DurationUnit,
  FieldDef, QueryContext,
  buildFields, findField, operatorsFor, operatorDef,
  newGroup, newCondition, switchConditionField, conditionIssue, describeQuery, describeSort, SORT_LABELS, type SortBy, isQueryEmpty, sortSavedSearches,
  TODAY_TOKEN, isTodayToken, moveNode, savedSearchRefIssue, GROUP_NOTE_MAX, groupSearchName,
} from '../search';
import { CollapsedGroup, NoteField, groupHeading, useCollapsedGroups } from './GroupNote';
import { SavedSearchSelect, SavedSearchSortToggle, useOrderedSavedSearches } from './SavedSearchSelect';

// ---- drag and drop -------------------------------------------------------
//
// Conditions and whole groups can be dragged by their ⠿ handle to reorder
// them or move them into another group. The one exception to the leaves-up
// editing described above: a move spans two groups, so it is applied to the
// ROOT query (moveNode in search.ts) by whoever renders the builder, through
// this context. Only the handle is draggable — a draggable row would swallow
// text selection in the inputs inside it.

interface QueryDnd {
  dragId: string | null;
  setDragId: (id: string | null) => void;
  /** Drop the dragged node at `index` among `groupId`'s current children. */
  drop: (groupId: string, index: number) => void;
}

const QueryDndContext = createContext<QueryDnd | null>(null);

/** Set by SavedSearchPreview: everything shown, nothing to collapse or type in. */
const ReadOnlyContext = createContext(false);

/**
 * Saves one group as a saved search of its own (returns the name it got).
 * Only the Contacts builder provides it; elsewhere the control isn't shown.
 */
type SaveGroup = (group: QueryGroup, name: string) => Promise<string | void> | string | void;
const SaveGroupContext = createContext<SaveGroup | null>(null);

/**
 * "save as search", under a nested group. Deliberately quiet — small, muted
 * text rather than a button — and two steps: the first click only opens a
 * name field, so a stray click saves nothing.
 */
function SaveGroupAsSearch({ group }: { group: QueryGroup }) {
  const save = useContext(SaveGroupContext);
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState('');
  const [saved, setSaved] = useState<string | null>(null);
  useEffect(() => {
    if (!saved) return undefined;
    const t = window.setTimeout(() => setSaved(null), 4000);
    return () => window.clearTimeout(t);
  }, [saved]);
  if (!save) return null;
  const empty = group.children.length === 0;
  const submit = async () => {
    const wanted = name.trim();
    if (!wanted) return;
    const got = await save(group, wanted);
    setNaming(false);
    setSaved(typeof got === 'string' ? got : wanted);
  };
  const quiet: React.CSSProperties = {
    border: 'none', background: 'none', padding: '0 2px', fontSize: 10, lineHeight: '14px',
    color: color.text.muted, cursor: 'pointer', textDecoration: 'underline dotted', opacity: 0.75,
  };
  if (naming) {
    return (
      <div data-save-group={group.id} style={{ display: 'flex', gap: 5, alignItems: 'center', marginTop: 4, flexWrap: 'wrap' }}>
        <input
          autoFocus
          value={name}
          maxLength={120}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') void submit(); if (e.key === 'Escape') setNaming(false); }}
          aria-label="Name for the new saved search"
          placeholder="Name this group as a saved search"
          style={{ ...control, flex: '1 1 160px', fontSize: 11, padding: '3px 6px' }}
        />
        <button type="button"
          onClick={() => void submit()}
          disabled={!name.trim()}
          style={{ ...addBtn, cursor: name.trim() ? 'pointer' : 'not-allowed', opacity: name.trim() ? 1 : 0.5 }}
        >
          Save as search
        </button>
        <button type="button" onClick={() => setNaming(false)} style={{ ...quiet, textDecoration: 'none' }}>cancel</button>
      </div>
    );
  }
  return (
    <div data-save-group={group.id} style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 2 }}>
      {saved ? (
        <span role="status" style={{ fontSize: 10, lineHeight: '14px', color: color.text.muted }}>
          Saved as “{saved}” · use it with “is in saved search”
        </span>
      ) : (
        <button type="button"
          onClick={() => { setName(groupSearchName(group)); setNaming(true); }}
          disabled={empty}
          title="Save this group as a saved search of its own, to reuse with “is in saved search”"
          style={{ ...quiet, cursor: empty ? 'default' : 'pointer', opacity: empty ? 0.4 : 0.75 }}
        >
          save as search…
        </button>
      )}
    </div>
  );
}

function QueryDndRoot({ query, onChange, children }: {
  query: QueryGroup;
  onChange: (next: QueryGroup) => void;
  children: React.ReactNode;
}) {
  const [dragId, setDragId] = useState<string | null>(null);
  const drop = (groupId: string, index: number) => {
    if (dragId) {
      const next = moveNode(query, dragId, groupId, index);
      if (next !== query) onChange(next);
    }
    setDragId(null);
  };
  return <QueryDndContext.Provider value={{ dragId, setDragId, drop }}>{children}</QueryDndContext.Provider>;
}

/**
 * Whether the tag pickers inside a search filter are split by tag group.
 *
 * A saved preference (ui/prefs.ts), OFF by default, which is the opposite of the contact
 * list's tag filter. That filter is a standing view you set once; a search
 * condition is a picker you open, choose from, and close, and in that moment a
 * heading per group is a row of chrome between you and the chip you came for.
 * Grouping is still how you find a tag you only half-remember, so it's one
 * click away — and one toggle covers every tag picker in the builder, because
 * "grouped here but flat in the row below" is not a distinction anyone wants.
 */
export const SEARCH_TAGS_GROUPED_KEY = 'searchTagsGrouped';

export function useSearchTagGrouping(): [boolean, () => void] {
  const [grouped, setGrouped] = useSyncedPref<boolean>(SEARCH_TAGS_GROUPED_KEY, false);
  return [grouped, () => setGrouped((v) => !v)];
}

// A raw enum option value is normally its own label — fine for something like
// a custom-field dropdown, whose choices are already whatever the user typed.
// The one built-in enum, 'source', has values that are internal vocabulary
// ('profile' means "added from their Facebook profile page", not a settings
// tab), so it gets human labels here instead of a value-list widget having to
// know the meaning of every field it might render.
const SOURCE_LABELS: Record<string, string> = {
  messenger: 'Captured from Messenger',
  import: 'CSV import',
  profile: 'Added from Facebook profile',
};

// Stored values stay as they are (saved searches and synced contacts hold
// them); only what the picker shows is spelled out.
const READ_STATE_LABELS: Record<string, string> = {
  responded: 'needs response',
  read: 'read (they opened yours)',
  unread: 'not read yet',
  unknown: 'unknown',
};

function enumOptionLabel(fieldKey: string | undefined, value: string): string {
  if (fieldKey === 'source') return SOURCE_LABELS[value] || value;
  if (fieldKey === 'readState') return READ_STATE_LABELS[value] || value;
  return value;
}

// ---- shared styles -------------------------------------------------------

const control: React.CSSProperties = {
  padding: '5px 7px', border: `1px solid ${color.border.control}`, borderRadius: 5,
  fontSize: 12, background: color.surface.raised, color: color.text.primary, outline: 'none',
};
const selectStyle: React.CSSProperties = { ...control, cursor: 'pointer' };
const iconBtn: React.CSSProperties = {
  border: `1px solid ${color.border.subtle}`, background: color.surface.raised, color: color.text.muted, borderRadius: 5,
  fontSize: 12, lineHeight: 1, padding: '5px 7px', cursor: 'pointer',
};
const addBtn: React.CSSProperties = {
  border: '1px dashed #b9d3f2', background: color.surface.raised, color: color.accent.base, borderRadius: 5,
  fontSize: 11, fontWeight: 600, padding: '4px 9px', cursor: 'pointer',
};

// Nesting depth is shown with color rather than only indentation, so a deep
// query stays readable in a narrow panel.
const DEPTH_COLORS = [color.accent.base, color.success.base, color.special.base, color.warning.base];
const depthColor = (d: number) => DEPTH_COLORS[d % DEPTH_COLORS.length];

// ---- multi-select --------------------------------------------------------

interface Choice { value: string; label: string; color?: string; }

/** A heading and the choices that fell under it. One bucket = a flat list. */
interface ChoiceBucket { key: string; label: string; color?: string; choices: Choice[]; }

/**
 * Chip-style multi-select. Selections stay visible as chips; the picker opens
 * inline (rather than as an overlay) so it can't be clipped by the surrounding
 * scroll container.
 *
 * `buckets` is how a tag picker gets split by tag group: the caller decides
 * what the sections are (so this component never has to know what a TagGroup
 * is), and passes `grouping` to render the Group/Ungroup control that switches
 * between them. Everything else — enum options, tag groups themselves — passes
 * one bucket and no grouping, and renders exactly as before.
 */
function MultiChipSelect({ choices, buckets, showBucketLabels, grouping, sortControl, selected, onChange, placeholder }: {
  choices: Choice[];
  buckets?: ChoiceBucket[];
  showBucketLabels?: boolean;
  /** Absent when grouping would change nothing (no choice here belongs to a group). */
  grouping?: { grouped: boolean; onToggle: () => void };
  /** Shown in the open picker, for choices whose order the user can change. */
  sortControl?: React.ReactNode;
  selected: string[];
  onChange: (next: string[]) => void;
  placeholder: string;
}) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState('');

  const toggle = (v: string) =>
    onChange(selected.includes(v) ? selected.filter((x) => x !== v) : [...selected, v]);

  const needle = filter.trim().toLowerCase();
  const match = (c: Choice) => !needle || c.label.toLowerCase().includes(needle);

  // Filtering hides whole sections rather than leaving an empty heading behind.
  const visibleBuckets: ChoiceBucket[] = (buckets ?? [{ key: '__all__', label: '', choices }])
    .map((b) => ({ ...b, choices: b.choices.filter(match) }))
    .filter((b) => b.choices.length > 0);
  const visibleCount = visibleBuckets.reduce((n, b) => n + b.choices.length, 0);

  const chipFor = (c: Choice) => {
    const on = selected.includes(c.value);
    return (
      <button type="button"
        key={c.value}
        onClick={() => toggle(c.value)}
        style={{
          border: `1px solid ${on ? (c.color || color.accent.base) : color.border.subtle}`,
          background: on ? (c.color || color.accent.base) : color.surface.raised,
          color: on ? color.surface.raised : color.text.secondary,
          borderRadius: 10, fontSize: 11, fontWeight: 600, padding: '3px 9px', cursor: 'pointer',
        }}
      >
        {on ? '✓ ' : ''}{c.label}
      </button>
    );
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 170, flex: 1 }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center' }}>
        {selected.length === 0 && (
          <span style={{ fontSize: 11, color: color.text.muted }}>{placeholder}</span>
        )}
        {selected.map((v) => {
          const c = choices.find((x) => x.value === v);
          return (
            <span
              key={v}
              style={{
                display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, fontWeight: 600,
                padding: '2px 7px', borderRadius: 10,
                background: c?.color ? c.color + '22' : '#eef2f7',
                color: c?.color || '#4a5568',
              }}
            >
              {c?.label || 'deleted'}
              <button type="button"
                onClick={() => toggle(v)}
                title="Remove"
                style={{ border: 'none', background: 'none', color: 'inherit', cursor: 'pointer', padding: 0, fontSize: 12, lineHeight: 1 }}
              >
                ×
              </button>
            </span>
          );
        })}
        <button type="button" onClick={() => setOpen(!open)} style={{ ...addBtn, padding: '2px 8px' }}>
          {open ? 'Done' : '+ Choose'}
        </button>
      </div>

      {open && (
        <div style={{ border: `1px solid ${color.border.subtle}`, borderRadius: 6, padding: 6, background: color.surface.sunken }}>
          {(choices.length > 8 || grouping || sortControl) && (
            <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: 6 }}>
              {choices.length > 8 && (
                <input
                  autoFocus
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                  placeholder="Filter…"
                  style={{ ...control, flex: 1, minWidth: 0, boxSizing: 'border-box' }}
                />
              )}
              {grouping && (
                <button type="button"
                  onClick={grouping.onToggle}
                  aria-pressed={grouping.grouped}
                  title={grouping.grouped ? 'Show every tag in one list' : 'Split the tags by tag group'}
                  style={{ ...addBtn, padding: '4px 8px', whiteSpace: 'nowrap' }}
                >
                  {grouping.grouped ? 'Ungroup' : 'Group'}
                </button>
              )}
              {sortControl}
            </div>
          )}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 190, overflowY: 'auto' }}>
            {visibleCount === 0 && <span style={{ fontSize: 11, color: color.text.muted }}>Nothing to choose from.</span>}
            {visibleBuckets.map((b) => (
              <div key={b.key}>
                {showBucketLabels && b.label && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 4, margin: '2px 0 3px' }}>
                    {b.color && <span aria-hidden="true" style={{ width: 7, height: 7, borderRadius: 2, background: b.color, flexShrink: 0 }} />}
                    <span style={{ fontSize: 10, fontWeight: 700, letterSpacing: 0.4, textTransform: 'uppercase', color: color.text.muted }}>
                      {b.label}
                    </span>
                  </div>
                )}
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>{b.choices.map(chipFor)}</div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// ---- condition row -------------------------------------------------------

/** The Group/Ungroup state every tag picker in one builder shares. */
export interface TagGrouping { grouped: boolean; onToggle: () => void; }

interface ConditionRowProps {
  cond: Condition;
  fields: FieldDef[];
  ctx: QueryContext;
  tagGrouping: TagGrouping;
  onChange: (next: Condition) => void;
  onRemove: () => void;
}

/**
 * One date operand: a date picker with a "Today" preset beside it.
 *
 * Picking Today stores TODAY_TOKEN rather than today's date, so the condition
 * keeps meaning the current day whenever the search, preset or dashboard tile
 * runs. A native date input can't display a word, so while the token is set the
 * picker gives way to a chip; clearing the chip brings the picker back.
 */
function DateOperand({ value, onChange }: { value: string | undefined; onChange: (v: string) => void }) {
  if (isTodayToken(value)) {
    return (
      <span
        title="Always the current date when the search runs"
        style={{ ...control, display: 'inline-flex', alignItems: 'center', gap: 6, width: 130, boxSizing: 'border-box' }}
      >
        <span style={{ flex: 1 }}>Today</span>
        <button
          type="button"
          aria-label="Pick a specific date instead"
          onClick={() => onChange('')}
          style={{ border: 'none', background: 'none', padding: 0, cursor: 'pointer', color: color.text.muted, fontSize: 12, lineHeight: 1 }}
        >
          ✕
        </button>
      </span>
    );
  }
  return (
    <span style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }}>
      <input
        type="date"
        value={value ?? ''}
        onChange={(e) => onChange(e.target.value)}
        style={{ ...control, width: 130 }}
      />
      <button
        type="button"
        title="Always the current date when the search runs"
        onClick={() => onChange(TODAY_TOKEN)}
        style={iconBtn}
      >
        Today
      </button>
    </span>
  );
}

function ConditionRow({ cond, fields, ctx, tagGrouping, onChange, onRemove }: ConditionRowProps) {
  const field = findField(fields, cond.field);
  const kind = field?.kind ?? 'text';
  const ops = operatorsFor(kind);
  const def = operatorDef(kind, cond.op);
  const issue = conditionIssue(cond, fields);
  const refIssue = issue ? null : savedSearchRefIssue(cond, ctx, ctx.editingSearchId);

  // Same data type keeps the operator and values; a different one starts over.
  const changeField = (key: string) => onChange(switchConditionField(cond, fields, key));

  const changeOp = (op: string) => {
    const nextArity = operatorDef(kind, op)?.arity;
    const next: Condition = { ...cond, op };
    // Keep operands the new operator can still use; drop the rest so a leftover
    // value can't quietly participate in the match.
    if (nextArity !== 'multi') delete next.values;
    if (nextArity === 'none') { delete next.value; delete next.value2; delete next.unit; }
    if (nextArity === 'duration' && !next.unit) { next.unit = 'days'; next.value = next.value || '30'; }
    if (nextArity === 'two' && !next.value2) next.value2 = '';
    onChange(next);
  };

  const categories = useMemo(() => {
    const seen: string[] = [];
    for (const f of fields) if (!seen.includes(f.category)) seen.push(f.category);
    return seen;
  }, [fields]);

  // Tag choices come out of the same bucketing every other tag list in the app
  // uses (tagGrouping.ts), so a tag sits in the same place — and in the same
  // order within its group — here as it does in the panel and the tag filter.
  // Flat mode is one bucket, which is also what the picker renders when the
  // store has no tag groups at all.
  const tagPicker = useMemo(() => {
    const all = Object.values(ctx.tags);
    const raw = bucketTags(all, ctx.tagGroups, tagGrouping.grouped);
    const buckets: ChoiceBucket[] = raw.map((b) => ({
      key: b.key,
      label: b.label,
      color: b.color,
      choices: b.tags.map((t) => ({ value: t.id, label: t.name, color: t.color })),
    }));
    return {
      buckets,
      choices: buckets.flatMap((b) => b.choices),
      showBucketLabels: showsGroupLabels(raw),
      // Offer the toggle only when it would actually change something — one tag
      // in one real group is enough, since that alone produces a heading flat
      // mode wouldn't. Same rule as the panel's sections and the tag filter.
      groupable: all.some((t: Tag) => t.groupId && ctx.tagGroups[t.groupId]),
    };
  }, [ctx.tags, ctx.tagGroups, tagGrouping.grouped]);

  const tagChoices = tagPicker.choices;
  const tagPickerProps = {
    buckets: tagPicker.buckets,
    showBucketLabels: tagPicker.showBucketLabels,
    grouping: tagPicker.groupable ? { grouped: tagGrouping.grouped, onToggle: tagGrouping.onToggle } : undefined,
  };

  const groupChoices: Choice[] = useMemo(
    () => Object.values(ctx.tagGroups).map((g: TagGroup) => ({ value: g.id, label: g.name, color: g.color })),
    [ctx.tagGroups]
  );

  // A search can't sensibly contain itself, so the one being edited is left
  // out; one already chosen stays listed (as "deleted search" if it's gone) so
  // it can be removed.
  const orderedSearches = useOrderedSavedSearches(ctx.savedSearches);
  const searchChoices: Choice[] = useMemo(() => {
    const list = orderedSearches
      .filter((s) => s.id !== ctx.editingSearchId || (cond.values || []).includes(s.id))
      .map((s) => ({ value: s.id, label: s.name }));
    for (const id of cond.values || []) {
      if (!ctx.savedSearches?.[id]) list.push({ value: id, label: 'deleted search' });
    }
    return list;
  }, [orderedSearches, ctx.savedSearches, ctx.editingSearchId, cond.values]);

  const valueInputType = kind === 'number' ? 'number' : kind === 'date' || kind === 'tagDate' ? 'date' : 'text';

  const renderOperands = () => {
    switch (def?.arity) {
      case 'none':
        return null;

      case 'duration':
        return (
          <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
            <input
              type="number"
              min={1}
              value={cond.value ?? ''}
              onChange={(e) => onChange({ ...cond, value: e.target.value })}
              style={{ ...control, width: 62 }}
            />
            <select
              value={cond.unit || 'days'}
              onChange={(e) => onChange({ ...cond, unit: e.target.value as DurationUnit })}
              style={selectStyle}
            >
              <option value="hours">hours</option>
              <option value="days">days</option>
              <option value="weeks">weeks</option>
              <option value="months">months</option>
              <option value="years">years</option>
            </select>
          </div>
        );

      case 'two':
        if (valueInputType === 'date') {
          return (
            <div style={{ display: 'flex', gap: 4, alignItems: 'center', flexWrap: 'wrap' }}>
              <DateOperand value={cond.value} onChange={(value) => onChange({ ...cond, value })} />
              <span style={{ fontSize: 11, color: color.text.muted }}>and</span>
              <DateOperand value={cond.value2} onChange={(value2) => onChange({ ...cond, value2 })} />
            </div>
          );
        }
        return (
          <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
            <input
              type={valueInputType}
              value={cond.value ?? ''}
              onChange={(e) => onChange({ ...cond, value: e.target.value })}
              style={{ ...control, width: 80 }}
            />
            <span style={{ fontSize: 11, color: color.text.muted }}>and</span>
            <input
              type={valueInputType}
              value={cond.value2 ?? ''}
              onChange={(e) => onChange({ ...cond, value2: e.target.value })}
              style={{ ...control, width: 80 }}
            />
          </div>
        );

      case 'multi': {
        const choices = kind === 'tags' ? tagChoices
          : kind === 'tagGroups' ? groupChoices
          : kind === 'savedSearch' ? searchChoices
          : (field?.options || []).map((o) => ({ value: o, label: enumOptionLabel(field?.key, o) }));
        return (
          <MultiChipSelect
            choices={choices}
            {...(kind === 'tags' ? tagPickerProps : {})}
            sortControl={kind === 'savedSearch' && searchChoices.length > 1 ? <SavedSearchSortToggle /> : undefined}
            selected={cond.values || []}
            onChange={(values) => onChange({ ...cond, values })}
            placeholder={kind === 'tags' ? 'no tags chosen' : kind === 'tagGroups' ? 'no groups chosen' : kind === 'savedSearch' ? (searchChoices.length ? 'no searches chosen' : 'no other saved searches yet') : 'no options chosen'}
          />
        );
      }

      case 'one':
      default:
        // A funnel condition compares against one of the funnel's own stages,
        // numbered so the order being compared is visible in the picker.
        if (kind === 'funnelStage') {
          return (
            <select
              value={cond.value ?? ''}
              onChange={(e) => onChange({ ...cond, value: e.target.value })}
              style={{ ...selectStyle, minWidth: 130 }}
            >
              <option value="" disabled>choose a stage…</option>
              {(field?.stages || []).map((st, i) => (
                <option key={st.id} value={st.id}>{i + 1}. {st.name}</option>
              ))}
            </select>
          );
        }
        if (valueInputType === 'date') {
          return <DateOperand value={cond.value} onChange={(value) => onChange({ ...cond, value })} />;
        }
        return (
          <input
            type={valueInputType}
            value={cond.value ?? ''}
            onChange={(e) => onChange({ ...cond, value: e.target.value })}
            placeholder={cond.op === 'regex' ? 'e.g. ^Dr\\.' : 'value'}
            style={{ ...control, flex: 1, minWidth: 110 }}
          />
        );
    }
  };

  return (
    <div style={{ background: color.surface.raised, border: `1px solid ${issue ? '#f3d0a0' : color.border.subtle}`, borderRadius: 6, padding: '6px 8px' }}>
      <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
        <select value={cond.field} onChange={(e) => changeField(e.target.value)} style={{ ...selectStyle, maxWidth: 190 }}>
          {categories.map((cat) => (
            <optgroup key={cat} label={cat}>
              {fields.filter((f) => f.category === cat).map((f) => (
                <option key={f.key} value={f.key}>{f.label}</option>
              ))}
            </optgroup>
          ))}
        </select>

        {/* A per-tag date condition needs to know WHICH tags before the date test. */}
        {kind === 'tagDate' && (
          <MultiChipSelect
            choices={tagChoices}
            {...tagPickerProps}
            selected={cond.tagIds || []}
            onChange={(tagIds) => onChange({ ...cond, tagIds })}
            placeholder="any tag"
          />
        )}

        <select value={cond.op} onChange={(e) => changeOp(e.target.value)} style={selectStyle}>
          {ops.map((o) => (
            <option key={o.op} value={o.op}>{o.label}</option>
          ))}
        </select>

        {renderOperands()}

        <button type="button" onClick={onRemove} title="Remove this condition" style={{ ...iconBtn, marginLeft: 'auto' }}>×</button>
      </div>

      {issue && (
        <div style={{ fontSize: 11, color: '#b45309', marginTop: 5 }}>
          {issue} <span style={{ color: color.text.muted }}>— this condition is ignored until you finish it.</span>
        </div>
      )}
      {refIssue && (
        <div style={{ fontSize: 11, color: '#b45309', marginTop: 5 }}>{refIssue}</div>
      )}
      {!issue && !refIssue && field?.hint && (
        <div style={{ fontSize: 11, color: color.text.muted, marginTop: 4 }}>{field.hint}</div>
      )}
    </div>
  );
}

// ---- group editor --------------------------------------------------------

interface GroupEditorProps {
  group: QueryGroup;
  fields: FieldDef[];
  ctx: QueryContext;
  tagGrouping: TagGrouping;
  depth: number;
  onChange: (next: QueryGroup) => void;
  onRemove?: () => void;
}

function GroupEditor({ group, fields, ctx, tagGrouping, depth, onChange, onRemove }: GroupEditorProps) {
  const setChild = (index: number, next: QueryNode) => {
    const children = group.children.slice();
    children[index] = next;
    onChange({ ...group, children });
  };
  const removeChild = (index: number) =>
    onChange({ ...group, children: group.children.filter((_, i) => i !== index) });

  const accent = depthColor(depth);

  // The note is part of the search; whether the group is folded up behind it is
  // how this person likes to see it (a synced preference).
  const readOnly = useContext(ReadOnlyContext);
  const collapse = useCollapsedGroups();
  const hasNote = !!group.note?.trim();
  const [addingNote, setAddingNote] = useState(false);
  const collapsed = !readOnly && hasNote && collapse.isCollapsed(group.id);
  // Focus follows the control that was used, which expanding removes.
  const refocus = useRef(false);
  const collapseBtn = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!collapsed && refocus.current) { refocus.current = false; collapseBtn.current?.focus(); }
  }, [collapsed]);
  const setNote = (text: string) => {
    const { note: _old, ...rest } = group;
    onChange(text ? { ...rest, note: text } : rest);
  };

  // Where a drop would land in THIS group, drawn as a line. Every group keeps
  // its own, and the innermost one under the pointer claims the event, so a
  // nested group's rows win over the row that contains the whole group.
  const dnd = useContext(QueryDndContext);
  const [hint, setHint] = useState<number | null>(null);
  useEffect(() => { if (!dnd?.dragId) setHint(null); }, [dnd?.dragId]);
  // A group being dragged can't be dropped into itself, so it offers no target.
  const dragging = !!dnd?.dragId && dnd.dragId !== group.id;

  const overRow = (e: React.DragEvent<HTMLDivElement>, i: number) => {
    if (!dragging) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'move';
    const r = e.currentTarget.getBoundingClientRect();
    setHint(e.clientY < r.top + r.height / 2 ? i : i + 1);
  };
  const dropHere = (e: React.DragEvent, index: number) => {
    if (!dragging) return;
    e.preventDefault();
    e.stopPropagation();
    setHint(null);
    dnd!.drop(group.id, index);
  };
  const leaveGroup = (e: React.DragEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setHint(null);
  };
  const line = <div aria-hidden="true" style={{ height: 3, borderRadius: 2, background: color.accent.base, margin: '-1px 0' }} />;

  // The whole query already has "+ Save current"; this is for the groups inside it.
  const saveLink = !readOnly && depth > 0 ? <SaveGroupAsSearch group={group} /> : null;

  if (collapsed) {
    return (
      <div>
        <CollapsedGroup
          group={group}
          fields={fields}
          ctx={ctx}
          depth={depth}
          accentFor={depthColor}
          onExpand={() => { refocus.current = true; collapse.setCollapsed(group.id, false); }}
        />
        {saveLink}
      </div>
    );
  }

  return (
    <div
      style={{
        border: `1px solid ${accent}33`,
        borderLeft: `3px solid ${accent}`,
        borderRadius: 6,
        background: depth % 2 === 0 ? '#fafbfc' : color.surface.raised,
        padding: 8,
      }}
    >
      {readOnly && hasNote && (
        <div style={{ fontSize: 12, color: color.text.primary, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', marginBottom: 6 }}>{group.note}</div>
      )}
      {/* width 0 + min-width 100%: a long note wraps rather than widening the panel. */}
      {!readOnly && (group.note !== undefined || addingNote) && (
        <div style={{ width: 0, minWidth: '100%' }}>
          <NoteField
            value={group.note || ''}
            maxLength={GROUP_NOTE_MAX}
            autoFocus={addingNote}
            onChange={setNote}
            onDone={() => { setAddingNote(false); if (group.note !== undefined && !hasNote) setNote(''); }}
          />
        </div>
      )}

      <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: group.children.length ? 8 : 0, flexWrap: 'wrap' }}>
        {!readOnly && hasNote && (
          <button type="button"
            ref={collapseBtn}
            onClick={() => collapse.setCollapsed(group.id, true)}
            aria-expanded={true}
            title="Hide the conditions and show only the note"
            style={iconBtn}
          >
            ▾ Collapse
          </button>
        )}
        {/* AND / OR */}
        <div style={{ display: 'flex', border: `1px solid ${accent}`, borderRadius: 5, overflow: 'hidden' }}>
          {(['and', 'or'] as Combinator[]).map((c) => (
            <button type="button"
              key={c}
              onClick={() => onChange({ ...group, combinator: c })}
              style={{
                border: 'none', padding: '4px 10px', fontSize: 11, fontWeight: 700, cursor: 'pointer',
                background: group.combinator === c ? accent : color.surface.raised,
                color: group.combinator === c ? color.surface.raised : accent,
              }}
            >
              {c.toUpperCase()}
            </button>
          ))}
        </div>

        <label
          title="Invert this whole group — matches contacts that do NOT satisfy it"
          style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 11, fontWeight: 600, color: group.negate ? color.danger.base : color.text.muted, cursor: 'pointer' }}
        >
          <input
            type="checkbox"
            checked={!!group.negate}
            onChange={(e) => onChange({ ...group, negate: e.target.checked || undefined })}
            style={{ cursor: 'pointer' }}
          />
          NOT
        </label>

        <span style={{ fontSize: 11, color: color.text.muted }}>
          {groupHeading(group)}
        </span>

        <div style={{ marginLeft: 'auto', display: 'flex', gap: 5 }}>
          {!readOnly && group.note === undefined && !addingNote && (
            <button type="button" onClick={() => setAddingNote(true)} title="Describe what this group is for" style={addBtn}>
              + Note
            </button>
          )}
          <button type="button" onClick={() => onChange({ ...group, children: [...group.children, newCondition()] })} style={addBtn}>
            + Condition
          </button>
          <button type="button"
            onClick={() => onChange({ ...group, children: [...group.children, newGroup(group.combinator === 'and' ? 'or' : 'and', [newCondition()])] })}
            title="Add a nested group, so you can mix AND and OR"
            style={addBtn}
          >
            + Group
          </button>
          {onRemove && <button type="button" onClick={onRemove} title="Remove this group" style={iconBtn}>×</button>}
        </div>
      </div>

      <div
        style={{ display: 'flex', flexDirection: 'column', gap: 6 }}
        onDragLeave={leaveGroup}
      >
        {group.children.map((child, i) => (
          <React.Fragment key={child.id}>
          {hint === i && line}
          <div
            data-qnode={child.id}
            onDragOver={(e) => overRow(e, i)}
            onDrop={(e) => dropHere(e, hint ?? i)}
            style={{ display: 'flex', gap: 6, alignItems: 'stretch', opacity: dnd?.dragId === child.id ? 0.4 : 1 }}
          >
            {i > 0 && (
              <div style={{ flex: '0 0 34px', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 10, fontWeight: 700, color: accent }}>
                {group.combinator.toUpperCase()}
              </div>
            )}
            {i === 0 && group.children.length > 1 && <div style={{ flex: '0 0 34px' }} />}
            {dnd && (
              <span
                draggable
                role="button"
                aria-label={child.type === 'group' ? 'Drag to move this group' : 'Drag to move this condition'}
                title={child.type === 'group' ? 'Drag to move this group' : 'Drag to reorder, or into another group'}
                onDragStart={(e) => {
                  e.dataTransfer.effectAllowed = 'move';
                  e.dataTransfer.setData('text/plain', child.id);
                  const row = (e.currentTarget as HTMLElement).closest('[data-qnode]');
                  if (row) e.dataTransfer.setDragImage(row, 12, 12);
                  dnd.setDragId(child.id);
                }}
                onDragEnd={() => dnd.setDragId(null)}
                style={{ flex: '0 0 14px', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'grab', color: color.text.muted, fontSize: 13, userSelect: 'none' }}
              >
                ⠿
              </span>
            )}
            <div style={{ flex: 1, minWidth: 0 }}>
              {child.type === 'group' ? (
                <GroupEditor
                  group={child}
                  fields={fields}
                  ctx={ctx}
                  tagGrouping={tagGrouping}
                  depth={depth + 1}
                  onChange={(next) => setChild(i, next)}
                  onRemove={() => removeChild(i)}
                />
              ) : (
                <ConditionRow
                  cond={child}
                  fields={fields}
                  ctx={ctx}
                  tagGrouping={tagGrouping}
                  onChange={(next) => setChild(i, next)}
                  onRemove={() => removeChild(i)}
                />
              )}
            </div>
          </div>
          </React.Fragment>
        ))}
        {hint === group.children.length && group.children.length > 0 && line}
        {/* While dragging: a target for the END of this group — the only way
            into a group with no children yet, and an easy one for any other. */}
        {dragging && (
          <div
            onDragOver={(e) => { if (!dragging) return; e.preventDefault(); e.stopPropagation(); setHint(group.children.length); }}
            onDrop={(e) => dropHere(e, group.children.length)}
            style={{
              border: `1px dashed ${hint === group.children.length ? color.accent.base : color.border.control}`,
              borderRadius: 5, padding: '4px 8px', fontSize: 11, color: color.text.muted, textAlign: 'center',
              background: hint === group.children.length ? `${color.accent.base}14` : 'transparent',
            }}
          >
            Drop here to add to this {group.combinator.toUpperCase()} group
          </div>
        )}
      </div>
      {saveLink}
    </div>
  );
}

/**
 * The advanced-search condition builder on its own — no preset bar, no match
 * count — for anything else that needs "which contacts" answered the same way
 * the contact list answers it (a quick action's "only if" condition).
 */
export function QueryEditor({ query, onChange, tags, tagGroups, fieldDefs, savedSearches }: {
  query: QueryGroup;
  onChange: (next: QueryGroup) => void;
  tags: QueryContext['tags'];
  tagGroups: QueryContext['tagGroups'];
  fieldDefs: QueryContext['fieldDefs'];
  savedSearches?: QueryContext['savedSearches'];
}) {
  const ctx: QueryContext = useMemo(
    () => ({ now: Date.now(), tags, tagGroups, fieldDefs, savedSearches }),
    [tags, tagGroups, fieldDefs, savedSearches]
  );
  const fields = useMemo(() => buildFields(fieldDefs, tags, tagGroups), [fieldDefs, tags, tagGroups]);
  const [tagsGrouped, toggleTagsGrouped] = useSearchTagGrouping();
  return (
    <QueryDndRoot query={query} onChange={onChange}>
      <GroupEditor
        group={query}
        fields={fields}
        ctx={ctx}
        tagGrouping={{ grouped: tagsGrouped, onToggle: toggleTagsGrouped }}
        depth={0}
        onChange={onChange}
      />
    </QueryDndRoot>
  );
}

/**
 * A saved search's conditions, shown exactly as the search builder shows them
 * but frozen: for checking what a search does from a place that only picks it
 * (a ratio tile, a quick action). The disabled fieldset turns every native
 * control off, and the wrapper swallows pointer events for the rest.
 */
export function SavedSearchPreview({ search, ctx }: { search: SavedSearch; ctx: QueryContext }) {
  const scope = search.archiveScope && search.archiveScope !== 'active' ? ` · archived: ${search.archiveScope}` : '';
  return (
    <div
      data-testid="saved-search-preview"
      aria-label={`Preview of ${search.name} (read only)`}
      style={{ marginTop: 6, padding: 8, border: `1px dashed ${color.border.subtle}`, borderRadius: radius.sm, background: color.surface.sunken }}
    >
      <div style={{ fontSize: 11, color: color.text.muted, marginBottom: 4 }}>
        Preview only — edit this search in Contacts{scope}
      </div>
      <fieldset disabled style={{ border: 'none', margin: 0, padding: 0, minWidth: 0, pointerEvents: 'none', opacity: 0.9 }}>
        <ReadOnlyContext.Provider value={true}>
          <QueryEditor
            query={search.query}
            onChange={() => { /* read only */ }}
            tags={ctx.tags}
            tagGroups={ctx.tagGroups}
            fieldDefs={ctx.fieldDefs}
          />
        </ReadOnlyContext.Provider>
      </fieldset>
    </div>
  );
}

// ---- saved presets -------------------------------------------------------

interface PresetBarProps {
  savedSearches: Record<string, SavedSearch>;
  activeId: string | null;
  dirty: boolean;
  ctx: QueryContext;
  onApply: (preset: SavedSearch) => void;
  onSaveNew: (name: string, description?: string) => void;
  onUpdateActive: () => void;
  /** The list's sort, which saving and updating store with the search. */
  sort?: SortSetting;
  onRename: (id: string, name: string) => void;
  /** Set the search's note ('' clears it). Without it the description can't be edited. */
  onDescribe?: (id: string, description: string) => void;
  onTogglePin: (id: string) => void;
  /** Show or hide this query as a count tile on the Dashboard. */
  onToggleDashboard: (id: string) => void;
  /** Duplicate this preset as a starting point for a variation. */
  onCopy: (id: string) => void;
  onDelete: (id: string) => void;
  onReorder: (id: string, delta: number) => void;
  /** Names of the Dashboard ratio tiles that would break if this search were deleted. */
  usedByTiles?: (id: string) => string[];
}

function PresetBar({
  savedSearches, activeId, dirty, ctx,
  onApply, onSaveNew, onUpdateActive, onRename, onDescribe, onTogglePin, onToggleDashboard, onCopy, onDelete, onReorder,
  usedByTiles, sort,
}: PresetBarProps) {
  const [naming, setNaming] = useState(false);
  const [draftName, setDraftName] = useState('');
  const [draftDescription, setDraftDescription] = useState('');
  const [describeDraft, setDescribeDraft] = useState('');
  const [managing, setManaging] = useState(false);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);

  const presets = sortSavedSearches(savedSearches);
  const active = activeId ? savedSearches[activeId] : undefined;

  const submitNew = () => {
    const name = draftName.trim();
    if (!name) return;
    onSaveNew(name, draftDescription.trim() || undefined);
    setDraftName('');
    setDraftDescription('');
    setNaming(false);
  };
  // Rename and describe are one edit row: both say what the search is.
  const commitEdit = (p: SavedSearch) => {
    const name = renameDraft.trim();
    if (!name) return;
    if (name !== p.name) onRename(p.id, name);
    const description = describeDraft.trim();
    if (onDescribe && description !== (p.description || '')) onDescribe(p.id, description);
    setRenamingId(null);
  };

  return (
    <div style={{ marginBottom: 10 }}>
      {/* One line however many searches there are: the list lives in the
          dropdown (and in Manage), not in a row of chips that wrapped onto
          several lines and pushed the conditions down. */}
      <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
        <span style={{ fontSize: 11, fontWeight: 700, color: color.text.secondary }}>Saved search</span>
        {presets.length === 0 ? (
          <span style={{ fontSize: 11, color: color.text.muted }}>none yet — build a query and save it</span>
        ) : (
          <SavedSearchPicker
            savedSearches={savedSearches}
            activeId={activeId}
            dirty={dirty}
            onApply={onApply}
            ctx={ctx}
            style={{ flex: '1 1 180px', maxWidth: 340 }}
          />
        )}

        <div style={{ marginLeft: 'auto', display: 'flex', gap: 5 }}>
          {active && dirty && (
            <button type="button"
              onClick={onUpdateActive}
              title={`Overwrite "${active.name}" with the current query`}
              style={{ ...addBtn, border: `1px solid ${color.accent.base}`, background: color.accent.base, color: color.surface.raised }}
            >
              Update “{active.name}”
            </button>
          )}
          <button type="button" onClick={() => { setNaming(!naming); setManaging(false); }} style={addBtn}>
            {naming ? 'Cancel' : '+ Save current'}
          </button>
          {presets.length > 0 && (
            <button type="button" onClick={() => { setManaging(!managing); setNaming(false); }} style={addBtn}>
              {managing ? 'Done' : 'Manage'}
            </button>
          )}
        </div>
      </div>

      {sort && <SortRow sort={sort} />}

      {naming && (
        <div style={{ display: 'flex', gap: 6, marginTop: 8, alignItems: 'center' }}>
          <input
            autoFocus
            value={draftName}
            onChange={(e) => setDraftName(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') submitNew(); if (e.key === 'Escape') setNaming(false); }}
            placeholder="Name this search, e.g. “Warm leads not contacted in 30 days”"
            style={{ ...control, flex: 1 }}
          />
          <input
            value={draftDescription}
            onChange={(e) => setDraftDescription(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') submitNew(); if (e.key === 'Escape') setNaming(false); }}
            placeholder="Description (optional): what it's for"
            aria-label="Description"
            style={{ ...control, flex: 1 }}
          />
          <button type="button"
            onClick={submitNew}
            disabled={!draftName.trim()}
            style={{
              border: 'none', borderRadius: 5, padding: '6px 12px', fontSize: 11, fontWeight: 700,
              background: draftName.trim() ? color.accent.base : color.border.subtle, color: draftName.trim() ? color.surface.raised : color.text.muted,
              cursor: draftName.trim() ? 'pointer' : 'not-allowed',
            }}
          >
            Save
          </button>
        </div>
      )}

      {managing && (
        <div style={{ marginTop: 8, border: `1px solid ${color.border.subtle}`, borderRadius: 6, background: color.surface.sunken, padding: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
          {/* Always this order, whatever the lists are sorted by: it is the one
              the arrows here set. */}
          {presets.length > 1 && (
            <span style={{ fontSize: 11, color: color.text.muted }}>
              The arrows set the order saved searches are listed in when sorted “Manual”.
            </span>
          )}
          {presets.map((p, i) => (
            <div key={p.id} style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
              {renamingId === p.id ? (
                <>
                  <input
                    autoFocus
                    value={renameDraft}
                    onChange={(e) => setRenameDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') commitEdit(p);
                      if (e.key === 'Escape') setRenamingId(null);
                    }}
                    aria-label="Name"
                    style={{ ...control, flex: 1, minWidth: 140 }}
                  />
                  {onDescribe && (
                    <input
                      value={describeDraft}
                      onChange={(e) => setDescribeDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') commitEdit(p);
                        if (e.key === 'Escape') setRenamingId(null);
                      }}
                      placeholder="Description (optional)"
                      aria-label="Description"
                      style={{ ...control, flex: 2, minWidth: 180 }}
                    />
                  )}
                  <button type="button"
                    onClick={() => commitEdit(p)}
                    style={addBtn}
                  >
                    Save
                  </button>
                  <button type="button" onClick={() => setRenamingId(null)} style={iconBtn}>×</button>
                </>
              ) : (
                <>
                  <span style={{ fontSize: 12, fontWeight: 600, color: color.text.primary, minWidth: 110 }}>{p.name}</span>
                  <span
                    title={searchTooltip(p, ctx)}
                    style={{ fontSize: 11, color: color.text.muted, flex: 1, minWidth: 120, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                  >
                    {p.description
                      ? <><span style={{ color: color.text.secondary }}>{p.description}</span> · {describeQuery(p.query, ctx)}</>
                      : describeQuery(p.query, ctx)}
                  </span>
                  {p.sortBy && (
                    <span style={{ fontSize: 11, color: color.text.muted }}>Sort: {describeSort(p.sortBy, p.sortDir)}</span>
                  )}
                  <button type="button" onClick={() => onReorder(p.id, -1)} disabled={i === 0} title="Move up" style={{ ...iconBtn, opacity: i === 0 ? 0.4 : 1 }}>↑</button>
                  <button type="button" onClick={() => onReorder(p.id, 1)} disabled={i === presets.length - 1} title="Move down" style={{ ...iconBtn, opacity: i === presets.length - 1 ? 0.4 : 1 }}>↓</button>
                  <button type="button"
                    onClick={() => onTogglePin(p.id)}
                    title={p.pinned ? 'Unpin from the quick bar' : 'Pin to the quick bar'}
                    style={{ ...iconBtn, color: p.pinned ? color.warning.base : color.text.muted }}
                  >
                    {p.pinned ? '★' : '☆'}
                  </button>
                  {/* A preset and a Dashboard tile are the same record asked in
                      two moods — "show me" and "how many" — so a query built
                      here can be counted without being rebuilt there. */}
                  <button type="button"
                    onClick={() => onToggleDashboard(p.id)}
                    title={p.onDashboard ? 'Remove this count tile from the Dashboard' : 'Show a live count of this query on the Dashboard'}
                    style={{ ...iconBtn, color: p.onDashboard ? color.accent.base : color.text.muted, fontWeight: p.onDashboard ? 700 : 600 }}
                  >
                    {p.onDashboard ? '▦ On dashboard' : '▦ Dashboard'}
                  </button>
                  <button type="button"
                    onClick={() => { setRenamingId(p.id); setRenameDraft(p.name); setDescribeDraft(p.description || ''); }}
                    title={onDescribe ? 'Rename or describe this search' : 'Rename this search'}
                    style={iconBtn}
                  >
                    {onDescribe ? 'Edit' : 'Rename'}
                  </button>
                  <button type="button"
                    onClick={() => onCopy(p.id)}
                    title="Make a copy of this search to change without touching the original"
                    style={iconBtn}
                  >
                    Copy
                  </button>
                  {confirmDelete === p.id ? (
                    <>
                      <button type="button"
                        onClick={() => { onDelete(p.id); setConfirmDelete(null); }}
                        style={{ ...iconBtn, background: color.danger.base, color: color.surface.raised, border: `1px solid ${color.danger.base}`, fontWeight: 700 }}
                      >
                        Delete?
                      </button>
                      <button type="button" onClick={() => setConfirmDelete(null)} style={iconBtn}>No</button>
                      <DeleteTileWarning names={usedByTiles?.(p.id) ?? []} />
                    </>
                  ) : (
                    <button type="button" onClick={() => setConfirmDelete(p.id)} style={{ ...iconBtn, color: color.danger.base }}>Delete</button>
                  )}
                </>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export interface SortSetting {
  by: SortBy;
  dir: 'asc' | 'desc';
  onChange: (by: SortBy, dir: 'asc' | 'desc') => void;
}

function SortRow({ sort }: { sort: SortSetting }) {
  const { by, dir, onChange } = sort;
  return (
    <div style={{ display: 'flex', gap: 6, marginTop: 8, alignItems: 'center', flexWrap: 'wrap' }}>
      <span style={{ fontSize: 11, fontWeight: 700, color: color.text.secondary }}>Sort by</span>
      <select aria-label="Saved search sort by" value={by} onChange={(e) => onChange(e.target.value as SortBy, dir)} style={selectStyle}>
        {Object.entries(SORT_LABELS).map(([value, text]) => <option key={value} value={value}>{text}</option>)}
      </select>
      <button type="button"
        onClick={() => onChange(by, dir === 'asc' ? 'desc' : 'asc')}
        aria-label={`Saved search sort ${dir === 'asc' ? 'ascending' : 'descending'}. Activate to reverse.`}
        style={addBtn}
      >
        {by === 'name' ? (dir === 'asc' ? 'A→Z' : 'Z→A') : (dir === 'asc' ? '↑ Ascending' : '↓ Descending')}
      </button>
      <span style={{ fontSize: 11, color: color.text.muted }}>Saved with the search.</span>
    </div>
  );
}

/**
 * Shown next to "Delete?" when Dashboard ratio tiles use the search: the
 * tile would otherwise only say so after the fact, by showing "—".
 */
function DeleteTileWarning({ names }: { names: string[] }) {
  if (names.length === 0) return null;
  const quoted = names.map((n) => `“${n || 'Untitled tile'}”`);
  const list = quoted.length <= 2 ? quoted.join(' and ') : `${quoted.slice(0, 2).join(', ')} and ${quoted.length - 2} more`;
  return (
    <span
      role="alert"
      data-delete-warning
      style={{ flexBasis: '100%', fontSize: 11, lineHeight: 1.4, color: color.danger.base, fontWeight: 600 }}
    >
      ⚠ Used by the Dashboard ratio tile{names.length !== 1 ? 's' : ''} {list}. {names.length !== 1 ? 'They' : 'It'} will show “—”
      until you pick another search in {names.length !== 1 ? 'their' : 'its'} formula.
    </span>
  );
}

/** Hover text for a saved search: its description (when it has one), what it matches, and its sort. */
function searchTooltip(p: SavedSearch, ctx: QueryContext): string {
  const sorted = p.sortBy ? `\nSorted by ${describeSort(p.sortBy, p.sortDir)}` : '';
  const query = describeQuery(p.query, ctx) + sorted;
  return p.description ? `${p.description}\n\n${query}` : query;
}

/**
 * Every saved search in one compact dropdown. Used both outside the builder
 * (pick a search without opening Advanced search) and as the header of the
 * builder's saved-search bar, where a wrapping row of chips used to take
 * several lines once there were more than a handful of searches.
 *
 * Choosing the blank row clears the active search when `onClear` is given.
 */
export function SavedSearchPicker({ savedSearches, activeId, dirty, onApply, onClear, ctx, style, label = 'Saved search' }: {
  savedSearches: Record<string, SavedSearch>;
  activeId: string | null;
  dirty?: boolean;
  onApply: (preset: SavedSearch) => void;
  onClear?: () => void;
  ctx: QueryContext;
  style?: React.CSSProperties;
  label?: string;
}) {
  const count = Object.keys(savedSearches).length;
  const active = activeId ? savedSearches[activeId] : undefined;
  const value = active ? active.id : '';
  return (
    <SavedSearchSelect
      savedSearches={savedSearches}
      aria-label={label}
      data-saved-search-picker
      value={value}
      title={active ? searchTooltip(active, ctx) : count ? 'Apply a saved search' : 'No saved searches yet — build a query in Advanced search and save it'}
      disabled={count === 0}
      onChange={(e) => {
        const next = e.target.value ? savedSearches[e.target.value] : undefined;
        if (next) onApply(next);
        else onClear?.();
      }}
      style={{
        ...selectStyle,
        minWidth: 0, maxWidth: '100%', textOverflow: 'ellipsis',
        fontWeight: active ? 700 : 400,
        borderColor: active ? color.accent.base : color.border.control,
        color: active ? color.accent.base : count ? color.text.primary : color.text.muted,
        cursor: count ? 'pointer' : 'not-allowed',
        ...style,
      }}
      // Without onClear there is nothing for the blank row to do while a
      // search is active, so it is only a placeholder.
      before={(
        <option value="" disabled={!!active && !onClear}>
          {count === 0 ? 'No saved searches yet' : active && onClear ? '— No saved search —' : `Choose a saved search (${count})…`}
        </option>
      )}
      optionTitle={(p) => searchTooltip(p, ctx)}
      optionLabel={(p) => `${p.pinned ? '★ ' : ''}${p.name}${p.id === activeId && dirty ? ' (edited)' : ''}`}
    />
  );
}

/** The pinned presets, rendered as one-click chips outside the builder panel. */
export function PinnedSearchChips({ savedSearches, activeId, onApply, onClear, ctx }: {
  savedSearches: Record<string, SavedSearch>;
  activeId: string | null;
  onApply: (preset: SavedSearch) => void;
  onClear: () => void;
  ctx: QueryContext;
}) {
  const pinned = useOrderedSavedSearches(savedSearches).filter((p) => p.pinned);
  if (pinned.length === 0) return null;
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 10, alignItems: 'center' }}>
      <span style={{ fontSize: 11, color: color.text.muted, fontWeight: 600 }}>★</span>
      {pinned.map((p) => {
        const isActive = p.id === activeId;
        return (
          <button type="button"
            key={p.id}
            onClick={() => (isActive ? onClear() : onApply(p))}
            title={searchTooltip(p, ctx)}
            style={{
              padding: '4px 10px', borderRadius: 12, fontSize: 11, fontWeight: 600, cursor: 'pointer',
              border: `1px solid ${isActive ? color.warning.base : '#e0d5c0'}`,
              background: isActive ? color.warning.base : color.warning.subtle,
              color: isActive ? color.surface.raised : '#92670a',
            }}
          >
            {p.name}
          </button>
        );
      })}
    </div>
  );
}

// ---- panel ---------------------------------------------------------------

export interface AdvancedSearchProps {
  query: QueryGroup;
  onQueryChange: (next: QueryGroup) => void;
  tags: Record<string, Tag>;
  tagGroups: Record<string, TagGroup>;
  fieldDefs: Record<string, CustomFieldDef>;
  savedSearches: Record<string, SavedSearch>;
  activePresetId: string | null;
  dirty: boolean;
  matchCount: number;
  totalCount: number;
  onApplyPreset: (preset: SavedSearch) => void;
  onSaveNewPreset: (name: string, description?: string) => void;
  onUpdateActivePreset: () => void;
  onRenamePreset: (id: string, name: string) => void;
  onDescribePreset?: (id: string, description: string) => void;
  onTogglePinPreset: (id: string) => void;
  onToggleDashboardPreset: (id: string) => void;
  onCopyPreset: (id: string) => void;
  onDeletePreset: (id: string) => void;
  onReorderPreset: (id: string, delta: number) => void;
  /** Names of the Dashboard ratio tiles that would break if this search were deleted. */
  usedByTiles?: (id: string) => string[];
  /**
   * Hide the saved-preset bar, leaving just the query editor.
   *
   * For callers that own the saving themselves — the Dashboard's tile editor,
   * which has its own Save button. Showing both would put two save controls
   * with different meanings on one screen ("save this as a preset" vs "save
   * this as a tile"), and the manage/pin/reorder controls next to them would
   * be editing a list that screen doesn't show.
   */
  hidePresetBar?: boolean;
  /** The list's sort, shown with the saved-search bar. */
  sort?: SortSetting;
  /**
   * Save one nested group as a saved search of its own; resolves to the name
   * it was saved under. Without it the groups offer no "save as search".
   */
  onSaveGroupAsSearch?: SaveGroup;
}

export default function AdvancedSearch(props: AdvancedSearchProps) {
  const { query, onQueryChange, tags, tagGroups, fieldDefs, matchCount, totalCount } = props;

  const { savedSearches, activePresetId } = props;
  const ctx: QueryContext = useMemo(
    () => ({ now: Date.now(), tags, tagGroups, fieldDefs, savedSearches, editingSearchId: activePresetId || undefined }),
    [tags, tagGroups, fieldDefs, savedSearches, activePresetId]
  );
  const fields = useMemo(() => buildFields(fieldDefs, tags, tagGroups), [fieldDefs, tags, tagGroups]);
  const empty = isQueryEmpty(query);
  // One toggle for every tag picker in this builder — see SEARCH_TAGS_GROUPED_KEY.
  const [tagsGrouped, toggleTagsGrouped] = useSearchTagGrouping();
  const tagGrouping: TagGrouping = { grouped: tagsGrouped, onToggle: toggleTagsGrouped };

  return (
    <div style={{ background: color.surface.raised, border: `1px solid ${color.border.subtle}`, borderRadius: 8, padding: 12, marginBottom: 12 }}>
      {/* width 0 + min-width 100%: these fill the panel but never WIDEN it —
          the condition rows decide how wide Advanced search grows (it sizes
          to fit them), not a long row of saved-search chips or the one-line
          summary below. */}
      {!props.hidePresetBar && (
        <div style={{ width: 0, minWidth: '100%' }}>
        <PresetBar
          savedSearches={props.savedSearches}
          activeId={props.activePresetId}
          dirty={props.dirty}
          ctx={ctx}
          onApply={props.onApplyPreset}
          onSaveNew={props.onSaveNewPreset}
          onUpdateActive={props.onUpdateActivePreset}
          onRename={props.onRenamePreset}
          onDescribe={props.onDescribePreset}
          onTogglePin={props.onTogglePinPreset}
          onToggleDashboard={props.onToggleDashboardPreset}
          onCopy={props.onCopyPreset}
          onDelete={props.onDeletePreset}
          onReorder={props.onReorderPreset}
          usedByTiles={props.usedByTiles}
          sort={props.sort}
        />
        </div>
      )}

      <SaveGroupContext.Provider value={props.onSaveGroupAsSearch ?? null}>
        <QueryDndRoot query={query} onChange={onQueryChange}>
          <GroupEditor
            group={query}
            fields={fields}
            ctx={ctx}
            tagGrouping={tagGrouping}
            depth={0}
            onChange={onQueryChange}
          />
        </QueryDndRoot>
      </SaveGroupContext.Provider>

      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 10, flexWrap: 'wrap', width: 0, minWidth: '100%' }}>
        <span style={{ fontSize: 12, fontWeight: 700, color: empty ? color.text.muted : color.accent.base }}>
          {matchCount} of {totalCount} contacts match
        </span>
        <span
          title={describeQuery(query, ctx)}
          style={{ fontSize: 11, color: color.text.muted, flex: 1, minWidth: 140, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
        >
          {describeQuery(query, ctx)}
        </span>
        <button type="button"
          onClick={() => onQueryChange(newGroup('and', []))}
          disabled={empty}
          style={{ ...iconBtn, color: empty ? color.border.control : color.danger.base, cursor: empty ? 'not-allowed' : 'pointer', fontWeight: 600 }}
        >
          Clear query
        </button>
      </div>
    </div>
  );
}
