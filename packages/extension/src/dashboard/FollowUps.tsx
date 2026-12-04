// The Follow-ups destination: every task on every contact, worked from one
// screen. A filterable, groupable list with multi-select and bulk edits on the
// left; the contact's full profile docked on the right, so reading who someone
// is never means leaving the list.
//
// What it shows and what a bulk action sends are decided in ../followups.ts.
// Edits leave as typed mutations through `onApply`.

import { safeHref } from '../escape';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { Conversation, Tag, TagGroup } from '../storage';
import type { Mutation } from '../mutations';
import { allTasks, formatDue, isOverdue, priorityOf, rescheduleDue, RESCHEDULE_DAYS, TASK_PRIORITIES, type TaskEntry, type TaskPriority } from '../tasks';
import {
  DEFAULT_FILTERS, DUE_SLICE_LABELS, REPLY_LABELS, contactsOf, daysToNextMonday, deleteOf, describeFilters,
  entryKey, filterEntries, groupEntries, overdueEntries, postponeBy, postponeTo, setDoneOf, setPriorityOf,
  sliceCounts, type BulkEdit, type DueSlice, type FollowUpFilters, type GroupBy, type ReplyFilter,
} from '../followups';
import {
  Banner, Button, ButtonLink, Card, EmptyState, Input, Select, Stack, Text,
  Field as FormField, color, radius, space,
} from '../ui/primitives';
import { useSyncedPref } from '../ui/prefs';
import { SubNav, ReadStateChip, formatRelativeTime } from './shared';
import { ContactPicker, PriorityBadge, PRIORITY_LABEL, TaskForm, useNow, type TaskHandlers } from './TasksPanel';
import { TagPicker } from './TagPicker';

/** Above this many chats, opening them takes a second click. */
export const OPEN_CHATS_CONFIRM_OVER = 8;

/** The browser tab "work through the list" reuses, so 30 follow-ups aren't 30 tabs. */
const CHAT_WINDOW = 'crm-followup-chat';

const DUE_SLICES: DueSlice[] = ['all', 'overdue', 'today', 'week', 'later', 'none'];

export interface FollowUpsProps {
  conversations: Conversation[];
  tags: Tag[];
  /** For the tag filter's groups. */
  tagGroups?: Record<string, TagGroup>;
  handlers: TaskHandlers;
  /** Several edits as one write. */
  onApply: (mutations: Mutation[]) => void;
  filters: FollowUpFilters;
  onFiltersChange: (next: FollowUpFilters) => void;
  /** The contact's full profile, for the side panel. */
  renderContact: (conv: Conversation, close: () => void) => React.ReactNode;
  /** Show exactly these contacts in Contacts. `what` says how they were picked. */
  onViewContacts: (ids: string[], what: string) => void;
  onMessage: (ids: string[], what: string) => void;
  onOpenChats: (convs: Conversation[]) => void;
}

// ---------------------------------------------------------------------------
// Row
// ---------------------------------------------------------------------------

function lastContactLine(conv: Conversation): string {
  return conv.lastContactedAt ? `Messaged ${formatRelativeTime(conv.lastContactedAt)}` : 'Never messaged';
}

const tiny: React.CSSProperties = { padding: '0 6px', minHeight: 0, height: 22, fontSize: 11 };

function FollowUpRow({ entry, now, selected, cursor, open, others, showContact, onSelect, onShow, onApplyEdit, onOpenChat, handlers }: {
  entry: TaskEntry;
  now: number;
  selected: boolean;
  /** Where the keyboard is. */
  cursor: boolean;
  /** This contact is the one in the side panel. */
  open: boolean;
  /** The contact's other open tasks. */
  others: number;
  showContact: boolean;
  onSelect: (range: boolean) => void;
  onShow: () => void;
  onApplyEdit: (edit: BulkEdit, done: string) => void;
  onOpenChat: () => void;
  handlers: TaskHandlers;
}) {
  const { task, conv } = entry;
  const name = conv.participantName || 'Unknown';
  const [editing, setEditing] = useState(false);
  const overdue = isOverdue(task, now);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { if (cursor) ref.current?.scrollIntoView?.({ block: 'nearest' }); }, [cursor]);

  const edge = cursor ? color.accent.base : color.border.subtle;

  if (editing) {
    return (
      <TaskForm
        initial={task}
        submitLabel="Save"
        autoFocus
        onCancel={() => setEditing(false)}
        onSubmit={(input) => {
          handlers.onUpdateTask(conv.id, task.id, {
            title: input.title,
            notes: input.notes || null,
            priority: input.priority,
            dueAt: input.dueAt ?? null,
            allDay: !!input.allDay,
          });
          setEditing(false);
        }}
      />
    );
  }

  return (
    <div
      ref={ref}
      data-task-row={entryKey(entry)}
      aria-current={cursor || undefined}
      onClick={(e) => {
        // The row opens the profile; its own controls keep their own meaning.
        if (!(e.target as Element).closest('button, a, input, select, label')) onShow();
      }}
      style={{
        display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', gap: space.sm, cursor: 'pointer',
        padding: `${space.sm}px ${space.md}px`,
        background: selected || open ? color.surface.selected : color.surface.raised,
        // Side by side rather than `border` + `borderLeft`, which React warns about.
        borderStyle: 'solid', borderWidth: '1px 1px 1px 3px',
        borderColor: [edge, edge, edge, overdue ? color.danger.base : cursor ? color.accent.base : 'transparent'].join(' '),
        borderRadius: radius.sm,
      }}
    >
      <input
        type="checkbox"
        checked={selected}
        onChange={() => { /* handled on click, which knows about Shift */ }}
        onClick={(e) => onSelect(e.shiftKey)}
        aria-label={`Select "${task.title}" for ${name}`}
        style={{ marginTop: 4, cursor: 'pointer', width: 15, height: 15, flexShrink: 0 }}
      />
      <button
        type="button"
        onClick={() => onApplyEdit(setDoneOf([entry], !task.done), task.done ? 'Reopened' : 'Completed')}
        aria-label={task.done ? `Reopen "${task.title}"` : `Mark "${task.title}" done`}
        title={task.done ? 'Reopen' : 'Mark done (D)'}
        style={{
          width: 22, height: 22, flexShrink: 0, borderRadius: '50%', cursor: 'pointer', padding: 0,
          border: `1.5px solid ${task.done ? color.success.base : color.border.control}`,
          background: task.done ? color.success.base : 'transparent',
          color: task.done ? color.surface.raised : color.text.muted, fontSize: 12, lineHeight: 1,
        }}
      >
        ✓
      </button>

      {/* On a narrow list the buttons drop below rather than squeezing the words. */}
      <div style={{ flex: '1 1 240px', minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: space.xs, flexWrap: 'wrap' }}>
          {showContact && (
            <Button size="sm" variant="link" onClick={onShow} title="Show this contact here">{name}</Button>
          )}
          <Text size="body" weight="semibold" tone={task.done ? 'muted' : 'primary'} style={{ overflowWrap: 'anywhere' }}>
            {task.title}
          </Text>
          {!task.done && <PriorityBadge priority={priorityOf(task)} />}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: space.sm, flexWrap: 'wrap', marginTop: 2 }}>
          <Text size="small" tone={overdue ? 'danger' : 'muted'} weight={overdue ? 'semibold' : 'regular'}>
            {task.done
              ? `Done ${task.completedAt ? new Date(task.completedAt).toLocaleDateString() : ''}`.trim()
              : formatDue(task, now)}
          </Text>
          <Text size="small" tone="muted">{lastContactLine(conv)}</Text>
          {conv.readState && <ReadStateChip conv={conv} />}
          {others > 0 && <Text size="small" tone="muted">+{others} more to do</Text>}
        </div>

        {(task.notes || conv.lastMessage) && (
          <div style={{ marginTop: 2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {task.notes
              ? <Text size="small" tone="secondary" title={task.notes}>{task.notes}</Text>
              : <Text size="small" tone="muted" title={conv.lastMessage}>Last message: {conv.lastMessage}</Text>}
          </div>
        )}
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: space.xxs, flexShrink: 0, marginLeft: 'auto' }}>
        <div style={{ display: 'flex', gap: space.xxs, alignItems: 'center' }}>
          {conv.chatUrl && <Button size="sm" variant="ghost" style={tiny} onClick={onOpenChat} title="Open chat (O)">Chat ↗</Button>}
          {!task.done && <Button size="sm" variant="ghost" style={tiny} onClick={() => setEditing(true)}>Edit</Button>}
          <Button size="sm" variant="ghost" style={tiny} title="Delete this task" aria-label={`Delete "${task.title}"`} onClick={() => onApplyEdit(deleteOf([entry]), 'Deleted')}>✕</Button>
        </div>
        {!task.done && (
          <span role="group" aria-label="Postpone" style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
            {RESCHEDULE_DAYS.map((n) => (
              <Button
                key={n}
                size="sm"
                variant="ghost"
                style={tiny}
                title={n === 1 ? 'Due tomorrow' : `Due ${n} days from today`}
                onClick={() => handlers.onUpdateTask(conv.id, task.id, rescheduleDue(task, n, Date.now()))}
              >
                +{n}d
              </Button>
            ))}
          </span>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Bulk bar
// ---------------------------------------------------------------------------

function BulkBar({ entries, done, onApplyEdit, onOpenChats, onMessage, onViewContacts, onClear }: {
  entries: TaskEntry[];
  done: boolean;
  onApplyEdit: (edit: BulkEdit, done: string) => void;
  onOpenChats: (convs: Conversation[]) => void;
  onMessage: () => void;
  onViewContacts: () => void;
  onClear: () => void;
}) {
  const [armed, setArmed] = useState<'delete' | 'chats' | null>(null);
  const [date, setDate] = useState('');
  const convs = contactsOf(entries);
  const chats = convs.filter((c) => c.chatUrl);
  // A confirmation is for the selection it was asked about.
  const selectionKey = entries.map(entryKey).join('|');
  useEffect(() => { setArmed(null); }, [selectionKey]);

  const postpone = (days: number) => onApplyEdit(postponeBy(entries, days, Date.now()), 'Postponed');

  return (
    <div
      role="region"
      aria-label="Actions for selected follow-ups"
      style={{
        background: color.surface.raised, border: `1px solid ${color.accent.base}`, borderRadius: radius.sm,
        padding: `${space.sm}px ${space.md}px`, display: 'flex', flexDirection: 'column', gap: space.xs,
      }}
    >
      <Stack direction="row" gap="sm" align="center" wrap>
        <Text size="small" weight="bold">
          {entries.length} selected · {convs.length} contact{convs.length === 1 ? '' : 's'}
        </Text>
        <div style={{ marginLeft: 'auto' }}>
          <Button size="sm" variant="link" onClick={onClear}>Clear selection</Button>
        </div>
      </Stack>

      {!done && (
        <Stack direction="row" gap="xs" align="center" wrap>
          <Text size="small" tone="secondary">Postpone to</Text>
          {RESCHEDULE_DAYS.map((n) => (
            <Button key={n} size="sm" variant="secondary" onClick={() => postpone(n)} title={n === 1 ? 'Due tomorrow' : `Due ${n} days from today`}>
              +{n}d
            </Button>
          ))}
          <Button size="sm" variant="secondary" onClick={() => postpone(daysToNextMonday(Date.now()))}>Next Monday</Button>
          <Input
            type="date"
            aria-label="Postpone to date"
            value={date}
            min="2000-01-01"
            max="2099-12-31"
            onChange={(e) => setDate(e.target.value)}
            style={{ width: 145 }}
          />
          <Button size="sm" variant="secondary" disabled={!date} onClick={() => { onApplyEdit(postponeTo(entries, date), 'Postponed'); setDate(''); }}>
            Set date
          </Button>
        </Stack>
      )}

      <Stack direction="row" gap="xs" align="center" wrap>
        <Button size="sm" variant="primary" onClick={() => onApplyEdit(setDoneOf(entries, !done), done ? 'Reopened' : 'Completed')}>
          {done ? 'Reopen' : 'Mark done'}
        </Button>
        {!done && (
          <Select
            aria-label="Set priority"
            value=""
            onChange={(e) => { if (e.target.value) onApplyEdit(setPriorityOf(entries, e.target.value as TaskPriority), 'Priority set on'); }}
            style={{ width: 130 }}
          >
            <option value="">Set priority…</option>
            {TASK_PRIORITIES.map((p) => <option key={p} value={p}>{PRIORITY_LABEL[p]}</option>)}
          </Select>
        )}
        <Button
          size="sm"
          variant="secondary"
          disabled={chats.length === 0}
          onClick={() => {
            if (chats.length > OPEN_CHATS_CONFIRM_OVER && armed !== 'chats') { setArmed('chats'); return; }
            setArmed(null);
            onOpenChats(chats);
          }}
        >
          {armed === 'chats' ? `Open ${chats.length} tabs?` : `Open ${chats.length} chat${chats.length === 1 ? '' : 's'}`}
        </Button>
        <Button size="sm" variant="secondary" onClick={onMessage}>Message…</Button>
        <Button size="sm" variant="secondary" onClick={onViewContacts}>View in Contacts</Button>
        {armed === 'delete' ? (
          <>
            <Button size="sm" variant="danger-solid" onClick={() => { setArmed(null); onApplyEdit(deleteOf(entries), 'Deleted'); }}>
              Delete {entries.length}?
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setArmed(null)}>Keep</Button>
          </>
        ) : (
          <Button size="sm" variant="danger" onClick={() => setArmed('delete')}>Delete</Button>
        )}
        {chats.length < convs.length && (
          <Text size="micro" tone="muted">{convs.length - chats.length} without a chat link</Text>
        )}
      </Stack>
    </div>
  );
}

// ---------------------------------------------------------------------------
// The screen
// ---------------------------------------------------------------------------

function isTyping(el: EventTarget | null): boolean {
  const node = el as HTMLElement | null;
  if (!node?.tagName) return false;
  if (node.isContentEditable) return true;
  if (node.tagName === 'INPUT') return (node as HTMLInputElement).type !== 'checkbox';
  return node.tagName === 'TEXTAREA' || node.tagName === 'SELECT';
}

const NO_GROUPS: Record<string, TagGroup> = {};

export function FollowUps({
  conversations, tags, tagGroups = NO_GROUPS, handlers, onApply, filters, onFiltersChange, renderContact, onViewContacts, onMessage, onOpenChats,
}: FollowUpsProps) {
  const tagsById = useMemo(() => Object.fromEntries(tags.map((t) => [t.id, t])), [tags]);
  const now = useNow();
  const [groupBy, setGroupBy] = useSyncedPref<string>('followupsGroupBy', 'due');
  const by: GroupBy = groupBy === 'contact' || groupBy === 'priority' ? groupBy : 'due';
  const [creating, setCreating] = useState(false);
  const [newFor, setNewFor] = useState<Conversation | null>(null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [cursor, setCursor] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [lastEdit, setLastEdit] = useState<{ text: string; undo: Mutation[] } | null>(null);
  const anchor = useRef<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const set = (patch: Partial<FollowUpFilters>) => onFiltersChange({ ...filters, ...patch });

  const entries = useMemo(
    () => allTasks({ conversations: Object.fromEntries(conversations.map((c) => [c.id, c])) }),
    [conversations],
  );
  const openCount = entries.filter((e) => !e.task.done).length;
  const doneCount = entries.length - openCount;
  const counts = sliceCounts(entries, filters, now);
  const matching = filterEntries(entries, filters, now);
  const groups = groupEntries(matching, by, filters.view, now);
  // The order on screen, which is what arrows and Shift-click follow.
  const shown = groups.flatMap((g) => g.items);
  const keys = shown.map(entryKey);
  const picked = shown.filter((e) => selected.has(entryKey(e)));
  const contacts = contactsOf(shown);
  const openPerContact = new Map<string, number>();
  for (const e of entries) if (!e.task.done) openPerContact.set(e.conv.id, (openPerContact.get(e.conv.id) || 0) + 1);

  const openConv = openId ? conversations.find((c) => c.id === openId) : undefined;
  const filtered = JSON.stringify({ ...filters, view: 'open' }) !== JSON.stringify(DEFAULT_FILTERS);
  const tagName = tags.find((t) => t.id === filters.tagId)?.name;
  const what = describeFilters(filters, tagName);

  // A task that left the list is no longer selected: bulk actions only ever
  // touch what is on screen.
  useEffect(() => {
    if (selected.size === 0) return;
    const visible = new Set(keys);
    if ([...selected].every((k) => visible.has(k))) return;
    setSelected(new Set([...selected].filter((k) => visible.has(k))));
  });

  const apply = (edit: BulkEdit, verb: string) => {
    if (!edit.apply.length) return;
    onApply(edit.apply);
    const n = edit.apply.length;
    setLastEdit({ text: `${verb} ${n} follow-up${n === 1 ? '' : 's'}`, undo: edit.undo });
  };

  const select = (key: string, range: boolean) => {
    const next = new Set(selected);
    const from = anchor.current ? keys.indexOf(anchor.current) : -1;
    const to = keys.indexOf(key);
    const on = !next.has(key);
    const span = range && from >= 0 ? keys.slice(Math.min(from, to), Math.max(from, to) + 1) : [key];
    for (const k of span) { if (on) next.add(k); else next.delete(k); }
    anchor.current = key;
    setCursor(key);
    setSelected(next);
  };

  const setMany = (items: TaskEntry[], on: boolean) => {
    const next = new Set(selected);
    for (const e of items) { if (on) next.add(entryKey(e)); else next.delete(entryKey(e)); }
    setSelected(next);
  };

  const show = (e: TaskEntry) => { setCursor(entryKey(e)); setOpenId(e.conv.id); };

  const openOneChat = (conv: Conversation) => { if (conv.chatUrl) onOpenChats([conv]); };

  // --- Previous / next contact in the panel -------------------------------
  const at = openId ? contacts.findIndex((c) => c.id === openId) : -1;
  const step = (delta: number) => {
    const next = contacts[at < 0 ? 0 : at + delta];
    if (!next) return;
    setOpenId(next.id);
    const first = shown.find((e) => e.conv.id === next.id);
    if (first) setCursor(entryKey(first));
  };

  // --- Keyboard -----------------------------------------------------------
  const keyHandler = useRef<(e: KeyboardEvent) => void>(() => {});
  keyHandler.current = (e: KeyboardEvent) => {
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || isTyping(e.target)) return;
    if (e.key === '/') { e.preventDefault(); searchRef.current?.focus(); return; }
    if (e.key === 'Escape') {
      if (openId) setOpenId(null);
      else setSelected(new Set());
      return;
    }
    const index = cursor ? keys.indexOf(cursor) : -1;
    const move = (to: number) => {
      const entry = shown[Math.max(0, Math.min(shown.length - 1, to))];
      if (!entry) return;
      e.preventDefault();
      setCursor(entryKey(entry));
      // With the panel open, it follows the cursor.
      if (openId) setOpenId(entry.conv.id);
    };
    if (e.key === 'j' || e.key === 'ArrowDown') { move(index + 1); return; }
    if (e.key === 'k' || e.key === 'ArrowUp') { move(index < 0 ? 0 : index - 1); return; }

    // A focused button or link keeps Enter for itself.
    const onControl = !!(e.target as Element | null)?.closest?.('button, a');
    const current = index >= 0 ? shown[index] : undefined;
    if (e.key === 'Enter' && current && !onControl) { e.preventDefault(); show(current); return; }
    if (e.key === 'x' && current) { select(entryKey(current), e.shiftKey); return; }
    if (e.key === 'o' && current) { openOneChat(current.conv); return; }

    // Edits act on the selection, or on the cursor row when nothing is selected.
    const targets = picked.length ? picked : current ? [current] : [];
    if (!targets.length || e.repeat) return;
    if (e.key === 'd') { apply(setDoneOf(targets, filters.view === 'open'), filters.view === 'open' ? 'Completed' : 'Reopened'); return; }
    const days = e.key === '0' ? 10 : Number(e.key);
    if (RESCHEDULE_DAYS.includes(days)) apply(postponeBy(targets, days, Date.now()), 'Postponed');
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => keyHandler.current(e);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const closeCreate = () => { setCreating(false); setNewFor(null); };
  const overdue = overdueEntries(shown, now);
  const allPicked = shown.length > 0 && picked.length === shown.length;

  return (
    <div style={{ display: 'flex', height: '100%', minHeight: 0, position: 'relative' }}>
      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
        {/* Filters and bulk actions stay put; only the list scrolls. */}
        <div style={{ padding: `${space.md}px ${space.lg}px`, display: 'flex', flexDirection: 'column', gap: space.sm, borderBottom: `1px solid ${color.border.subtle}` }}>
          <Stack direction="row" gap="md" align="center" wrap>
            <SubNav<'open' | 'done'>
              label="Task views"
              current={filters.view}
              onChange={(view) => { set({ view }); setSelected(new Set()); }}
              items={[
                { id: 'open', label: 'Open', count: openCount || undefined },
                { id: 'done', label: 'Completed', count: doneCount || undefined },
              ]}
            />
            <Button
              size="sm"
              variant="secondary"
              disabled={contacts.length === 0}
              onClick={() => onViewContacts(contacts.map((c) => c.id), what)}
              title="Show exactly the contacts behind the follow-ups listed here"
              style={{ marginLeft: 'auto' }}
            >
              View {contacts.length} matching contact{contacts.length === 1 ? '' : 's'} →
            </Button>
            {!creating && <Button variant="primary" size="sm" onClick={() => setCreating(true)}>New follow-up</Button>}
          </Stack>

          {filters.view === 'open' && (
            <div role="group" aria-label="Filter by due date" style={{ display: 'flex', gap: space.xs, flexWrap: 'wrap' }}>
              {DUE_SLICES.map((slice) => {
                const on = filters.due === slice;
                const red = slice === 'overdue' && counts.overdue > 0;
                return (
                  <button
                    key={slice}
                    type="button"
                    aria-pressed={on}
                    onClick={() => set({ due: slice })}
                    style={{
                      border: `1px solid ${on ? color.accent.base : color.border.subtle}`, borderRadius: 14, cursor: 'pointer',
                      padding: '3px 11px', font: 'inherit', fontSize: 12, fontWeight: 600,
                      background: on ? color.accent.base : color.surface.raised,
                      color: on ? color.accent.onBase : red ? color.danger.base : color.text.secondary,
                    }}
                  >
                    {DUE_SLICE_LABELS[slice]} {counts[slice]}
                  </button>
                );
              })}
            </div>
          )}

          <Stack direction="row" gap="sm" align="center" wrap>
            <Input
              ref={searchRef}
              aria-label="Search tasks"
              value={filters.search}
              onChange={(e) => set({ search: e.target.value })}
              onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); set({ search: '' }); e.currentTarget.blur(); } }}
              placeholder="Search titles, notes, contact names…  ( / )"
              style={{ width: 260 }}
            />
            <Select aria-label="Priority" value={filters.priority} onChange={(e) => set({ priority: e.target.value as FollowUpFilters['priority'] })} style={{ width: 140 }}>
              <option value="any">Any priority</option>
              {TASK_PRIORITIES.map((p) => <option key={p} value={p}>{PRIORITY_LABEL[p]} priority</option>)}
            </Select>
            <TagPicker
              mode="single"
              label="Contact tag"
              placeholder="Any tag"
              clearLabel="Any tag"
              tags={tagsById}
              groups={tagGroups}
              selected={filters.tagId ? [filters.tagId] : []}
              onChange={([tagId]) => set({ tagId: tagId || '' })}
              style={{ width: 160 }}
            />
            <Select aria-label="Reply state" value={filters.reply} onChange={(e) => set({ reply: e.target.value as ReplyFilter })} style={{ width: 160 }}>
              {(Object.keys(REPLY_LABELS) as ReplyFilter[]).map((r) => <option key={r} value={r}>{REPLY_LABELS[r]}</option>)}
            </Select>
            <Select aria-label="Group by" value={by} onChange={(e) => setGroupBy(e.target.value)} style={{ width: 160 }}>
              <option value="due">Group by due date</option>
              <option value="contact">Group by contact</option>
              <option value="priority">Group by priority</option>
            </Select>
            {filtered && (
              <Button size="sm" variant="link" onClick={() => onFiltersChange({ ...DEFAULT_FILTERS, view: filters.view })}>Clear filters</Button>
            )}
          </Stack>

          {shown.length > 0 && (
            <Stack direction="row" gap="sm" align="center" wrap>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: space.xs, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={allPicked}
                  ref={(el) => { if (el) el.indeterminate = picked.length > 0 && !allPicked; }}
                  onChange={() => setSelected(picked.length > 0 ? new Set() : new Set(keys))}
                />
                <Text size="small" tone="secondary">Select all {shown.length}</Text>
              </label>
              {filters.view === 'open' && overdue.length > 0 && picked.length === 0 && (
                <Button size="sm" variant="link" onClick={() => setMany(overdue, true)}>Select {overdue.length} overdue</Button>
              )}
              <Text size="micro" tone="muted" style={{ marginLeft: 'auto' }}>
                J/K move · X select · Enter profile · O chat · D done · 1 3 5 7 0 postpone
              </Text>
            </Stack>
          )}

          {picked.length > 0 && (
            <BulkBar
              entries={picked}
              done={filters.view === 'done'}
              onApplyEdit={apply}
              onOpenChats={onOpenChats}
              onMessage={() => onMessage(contactsOf(picked).map((c) => c.id), what)}
              onViewContacts={() => onViewContacts(contactsOf(picked).map((c) => c.id), `${picked.length} selected follow-ups`)}
              onClear={() => setSelected(new Set())}
            />
          )}

          {lastEdit && (
            <Banner tone="info" live>
              {lastEdit.text}{' '}
              <Button size="sm" variant="link" onClick={() => { onApply(lastEdit.undo); setLastEdit(null); }}>Undo</Button>{' '}
              <Button size="sm" variant="link" onClick={() => setLastEdit(null)}>Dismiss</Button>
            </Banner>
          )}
        </div>

        <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: `${space.md}px ${space.lg}px ${space.xl}px` }}>
          <Stack gap="lg">
            {creating && (
              <Card padding="lg">
                <TaskForm
                  submitLabel={newFor ? `Add for ${newFor.participantName || 'contact'}` : 'Pick a contact first'}
                  submitDisabled={!newFor}
                  onCancel={closeCreate}
                  extra={<ContactPicker conversations={conversations} value={newFor} onChange={setNewFor} />}
                  onSubmit={(input) => {
                    if (!newFor) return;
                    handlers.onAddTask(newFor.id, input);
                    closeCreate();
                  }}
                />
              </Card>
            )}

            {groups.length === 0 ? (
              <Card>
                <EmptyState
                  title={
                    entries.length === 0 ? 'No follow-ups yet'
                      : filtered ? 'No tasks match'
                      : filters.view === 'open' ? 'Nothing left to do' : 'Nothing completed yet'
                  }
                  hint={
                    entries.length === 0
                      ? 'Add one from a contact’s detail, from the CRM panel in Messenger, or with a Quick action that includes “Add follow-up task”.'
                      : undefined
                  }
                />
              </Card>
            ) : (
              groups.map((g) => {
                const all = g.items.every((e) => selected.has(entryKey(e)));
                return (
                  <section key={g.key} aria-label={g.label}>
                    <Stack direction="row" gap="sm" align="center" style={{ marginBottom: space.xs }}>
                      <input
                        type="checkbox"
                        checked={all}
                        onChange={() => setMany(g.items, !all)}
                        aria-label={`Select all in ${g.label}`}
                        style={{ marginLeft: space.md + 3 }}
                      />
                      {by === 'contact' ? (
                        <Button size="sm" variant="link" onClick={() => show(g.items[0])}>{g.label}</Button>
                      ) : (
                        <Text size="small" weight="bold" tone={g.danger ? 'danger' : 'secondary'} style={{ textTransform: 'uppercase', letterSpacing: 0.4 }}>
                          {g.label}
                        </Text>
                      )}
                      <Text size="small" tone="muted">{g.items.length}</Text>
                    </Stack>
                    <Stack gap="xs">
                      {g.items.map((e) => {
                        const key = entryKey(e);
                        return (
                          <FollowUpRow
                            key={key}
                            entry={e}
                            now={now}
                            selected={selected.has(key)}
                            cursor={cursor === key}
                            open={openId === e.conv.id}
                            others={(openPerContact.get(e.conv.id) || 0) - (e.task.done ? 0 : 1)}
                            showContact={by !== 'contact'}
                            onSelect={(range) => select(key, range)}
                            onShow={() => show(e)}
                            onApplyEdit={apply}
                            onOpenChat={() => openOneChat(e.conv)}
                            handlers={handlers}
                          />
                        );
                      })}
                    </Stack>
                  </section>
                );
              })
            )}
          </Stack>
        </div>
      </div>

      {openConv && (
        <aside
          aria-label={`Profile of ${openConv.participantName || 'Unknown'}`}
          style={{
            width: 'clamp(340px, 38%, 520px)', maxWidth: '100%', flexShrink: 0,
            display: 'flex', flexDirection: 'column', minHeight: 0,
            borderLeft: `1px solid ${color.border.subtle}`, background: color.surface.page,
          }}
        >
          <Stack direction="row" gap="xs" align="center" wrap style={{ padding: `${space.sm}px ${space.md}px`, borderBottom: `1px solid ${color.border.subtle}` }}>
            <Button size="sm" variant="ghost" disabled={at <= 0} onClick={() => step(-1)}>‹ Previous</Button>
            <Button size="sm" variant="ghost" disabled={at >= contacts.length - 1} onClick={() => step(1)}>Next ›</Button>
            {at >= 0 && <Text size="micro" tone="muted">{at + 1} of {contacts.length}</Text>}
            <div style={{ marginLeft: 'auto', display: 'flex', gap: space.xs }}>
              {openConv.chatUrl && (
                <ButtonLink
                  size="sm"
                  variant="secondary"
                  href={safeHref(openConv.chatUrl)}
                  target={CHAT_WINDOW}
                  title="Open in one chat tab that each next contact reuses"
                >
                  Chat in same tab ↗
                </ButtonLink>
              )}
              <Button size="sm" variant="ghost" onClick={() => setOpenId(null)}>Close</Button>
            </div>
          </Stack>
          <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: space.md }}>
            {renderContact(openConv, () => setOpenId(null))}
          </div>
        </aside>
      )}
    </div>
  );
}
