// Advanced contact search: a nestable boolean query over every field the CRM
// tracks, plus the named presets the dashboard saves.
//
// A query is a tree. Groups combine their children with AND or OR and can be
// negated (NOT); conditions are leaves of the form <field> <operator> <value>.
// Because groups nest arbitrarily, "(A or B) and not (C and D)" is expressible
// without a query language — the dashboard renders the tree directly.
//
// Two rules keep the builder usable while it's being edited:
//   * An INCOMPLETE condition (no value chosen yet, an unparseable number, a
//     bad regex) is IGNORED rather than treated as false — otherwise the result
//     list would collapse to zero the moment you add a row. `conditionIssue`
//     reports why, so the UI can flag the row instead of silently dropping it.
//   * An EMPTY group matches everything, so a fresh query shows all contacts.

import { isInScope, type ArchiveScope } from './archiveScope';
import type { Conversation, Tag, TagGroup, CustomFieldDef } from './storage';
import { lastTaggedAt, firstTaggedAt } from './storage';
import { funnelStages, furthestStage } from './funnel';
import { parseHistory } from './history';
import {
  openTasksOf, doneTasksOf, overdueCount, nextDueAt, lastCompletedAt, lastTaskCreatedAt, priorityOf,
} from './tasks';

// ---------------------------------------------------------------------------
// Query model
// ---------------------------------------------------------------------------

export type Combinator = 'and' | 'or';

export type DurationUnit = 'hours' | 'days' | 'weeks' | 'months' | 'years';

export interface Condition {
  type: 'condition';
  id: string;
  /** Field key — see FIELDS, or `custom:<fieldDefId>` for a user-defined field. */
  field: string;
  op: string;
  /** Primary scalar operand (text, number, or a YYYY-MM-DD date). */
  value?: string;
  /** Second operand, for the `between` operators. */
  value2?: string;
  /** Multi-operand: tag ids, tag group ids, or dropdown choices. */
  values?: string[];
  /** Unit for the relative-date operators (`inLast` / `notInLast` / `inNext`). */
  unit?: DurationUnit;
  /** For `tagDate`: which tags to look at. Empty = any tag. */
  tagIds?: string[];
}

export interface QueryGroup {
  type: 'group';
  id: string;
  combinator: Combinator;
  /** Invert the whole group — this is the NOT in "and not (...)". */
  negate?: boolean;
  /** The user's own words for what this group is for. Never read by the evaluator. */
  note?: string;
  children: QueryNode[];
}

/** A saved search is one storage item (8 KB), so a note can't be unlimited. */
export const GROUP_NOTE_MAX = 500;

export type QueryNode = QueryGroup | Condition;

/** A named, re-runnable search. Persisted as its own store shard (`q:<id>`). */
export interface SavedSearch {
  id: string;
  name: string;
  /** Optional note about what the preset is for. */
  description?: string;
  query: QueryGroup;
  /** View settings captured with the preset, so applying it restores the whole view. */
  sortBy?: string;
  sortDir?: 'asc' | 'desc';
  archiveScope?: ArchiveScope;
  /** Pinned presets get a one-click chip above the contact list. */
  pinned?: boolean;
  // Show this query as a live count tile on the Dashboard.
  //
  // A flag on the preset rather than a separate collection of tiles, because a
  // dashboard tile and a contact-list preset are the same thing asked in two
  // moods — "how many?" and "show me" — and a query worth counting is almost
  // always one worth opening. Keeping them one record means one `q:` shard, one
  // merge rule, and a tile that can hand its query straight to the contact list
  // when clicked. Absent = false, so no existing preset appears uninvited.
  onDashboard?: boolean;
  /** The tile's short name in the daily report (see dashboardTiles.ts). Not copied with the preset. */
  shortname?: string;
  /**
   * Id of the section it is listed under (see searchSections.ts). Absent, or
   * an id no section has any more, means "not in a section".
   */
  section?: string;
  order: number;
  createdAt: number;
  updatedAt: number;
}

export type { ArchiveScope };

export interface QueryContext {
  now: number;
  tags: Record<string, Tag>;
  tagGroups: Record<string, TagGroup>;
  fieldDefs: Record<string, CustomFieldDef>;
  /**
   * Store.history (contact id → encoded event log, see history.ts). Only
   * "Date a specific tag was removed" reads it — removals aren't stamped on
   * the contact record. Absent = no removals known, so that field matches
   * nobody (except on "is never / unknown").
   */
  history?: Record<string, string>;
  /**
   * Every saved search, for "In saved search" conditions. Absent = none are
   * known, and such a condition matches nobody (it fails closed — see
   * matchesSavedSearchRef — so an automation can never widen to everyone
   * because a caller forgot to pass these).
   */
  savedSearches?: Record<string, SavedSearch>;
  /**
   * UI only: the saved search the builder is currently editing, so its "In
   * saved search" picker can leave it out and flag rows that loop back to it.
   * Never read by the evaluator.
   */
  editingSearchId?: string;
}

// ---------------------------------------------------------------------------
// Field registry
// ---------------------------------------------------------------------------

export type FieldKind =
  | 'text'
  | 'number'
  | 'date'
  | 'tags'
  | 'tagGroups'
  | 'tagDate'
  | 'boolean'
  | 'enum'
  | 'funnelStage'
  | 'savedSearch';

export interface FieldDef {
  key: string;
  label: string;
  kind: FieldKind;
  /** Heading the field is listed under in the field picker. */
  category: string;
  hint?: string;
  /** Choices for `enum` fields. */
  options?: string[];
  /**
   * For `funnelStage` fields: the funnel's stages (tag ids and names) in
   * funnel order. Read at evaluation time, so "at or before Qualified" follows
   * the stages if they are later dragged into a different order.
   */
  stages?: { id: string; name: string }[];
}

/** Fields that exist regardless of how the user has configured their CRM. */
export const BUILTIN_FIELDS: FieldDef[] = [
  { key: 'anyText', label: 'Any text field', kind: 'text', category: 'Contact', hint: 'Name, last message, email, username and profile URL at once' },
  { key: 'name', label: 'Name', kind: 'text', category: 'Contact' },
  { key: 'lastMessage', label: 'Last message', kind: 'text', category: 'Contact' },
  { key: 'email', label: 'Email', kind: 'text', category: 'Contact' },
  { key: 'profileUrl', label: 'Facebook profile URL', kind: 'text', category: 'Contact' },
  { key: 'fbUsername', label: 'Facebook username', kind: 'text', category: 'Contact' },
  { key: 'fbUserId', label: 'Facebook user id', kind: 'text', category: 'Contact' },
  { key: 'chatUrl', label: 'Messenger chat URL', kind: 'text', category: 'Contact', hint: 'Use "is not empty" to find contacts you can actually message' },

  {
    key: 'savedSearch',
    label: 'In saved search',
    kind: 'savedSearch',
    category: 'Contact',
    hint: 'Matches contacts the chosen saved searches currently find, including their archived setting. Live: when a contact stops matching that search, it stops matching here too. A search that refers back to itself counts as matching nobody at that point.',
  },

  { key: 'tags', label: 'Tags', kind: 'tags', category: 'Tags' },
  { key: 'tagGroup', label: 'Tag group', kind: 'tagGroups', category: 'Tags', hint: 'Matches on any tag belonging to the chosen group' },
  { key: 'tagCount', label: 'Number of tags', kind: 'number', category: 'Tags' },
  { key: 'tagDate', label: 'Date a specific tag was added', kind: 'tagDate', category: 'Tags' },
  // Same kind as tagDate, so it gets the same tag picker, operators and date
  // inputs; only the evaluation (from the history log) differs.
  {
    key: 'tagRemovedDate',
    label: 'Date a specific tag was removed',
    kind: 'tagDate',
    category: 'Tags',
    hint: 'Uses the most recent removal of each tag. Only removals recorded in the contact\'s history are known — older ones don\'t match. A tag that was removed and later added back still counts as removed on that date; add "Tags has none of" to exclude those.',
  },
  { key: 'lastTagAt', label: 'Last tagged', kind: 'date', category: 'Tags', hint: 'Most recent tag application. Only recorded for tags added since tag dates were introduced.' },
  { key: 'firstTagAt', label: 'First tagged', kind: 'date', category: 'Tags' },

  // Key kept as 'updatedAt' so saved searches and tiles keep working; the
  // value is lastActivityAt(), NOT the updatedAt write stamp (see there).
  {
    key: 'updatedAt',
    label: 'Last activity',
    kind: 'date',
    category: 'Dates',
    hint: 'Most recent thing that happened to the contact: added, messaged, tagged or untagged, a field or name changed, archived, a task added or done, an automation run. Opening their chat or checking read state does not count.',
  },
  { key: 'createdAt', label: 'Date added', kind: 'date', category: 'Dates' },
  { key: 'lastContactedAt', label: 'Last contacted', kind: 'date', category: 'Dates' },
  { key: 'lastOpenedAt', label: 'Last opened', kind: 'date', category: 'Dates' },
  { key: 'lastMessageTime', label: 'Last message date', kind: 'date', category: 'Dates' },

  { key: 'archived', label: 'Archived', kind: 'boolean', category: 'Status' },
  { key: 'source', label: 'Source', kind: 'enum', category: 'Status', options: ['messenger', 'import', 'profile'] },
  { key: 'nameManual', label: 'Name edited by hand', kind: 'boolean', category: 'Status' },
  {
    key: 'readState',
    label: 'Read / needs response',
    kind: 'enum',
    category: 'Status',
    options: ['responded', 'read', 'unread', 'unknown'],
    hint: '"Needs response" means their message is the latest in the conversation — you owe them a reply, whether or not you have opened it. "Read" and "not read" describe YOUR latest message when it is the last one: whether they have opened it. "Unknown" means nothing has been observed yet, which is not the same as "not read".',
  },
  {
    key: 'readStateAt',
    label: 'Read state changed',
    kind: 'date',
    category: 'Dates',
    // Deliberately not "last checked". The stamp is only written when the
    // state actually changes — a sweep that confirms what we already knew
    // writes nothing at all, which is what keeps a passive observer from
    // being a source of store churn. There is no record of the last look.
    hint: 'When their read state last CHANGED — e.g. when they opened your message. Not when it was last checked.',
  },

  // Follow-up tasks (tasks.ts). A contact can hold several, so these are
  // per-CONTACT readings of its task list, not per-task rows: counts, the
  // soonest due date, and "any open task whose title…". Two task conditions
  // in one query may therefore be satisfied by two different tasks.
  { key: 'openTaskCount', label: 'Open tasks', kind: 'number', category: 'Tasks', hint: 'How many follow-ups are still to do. "> 0" finds everyone with something pending.' },
  { key: 'overdueTaskCount', label: 'Overdue tasks', kind: 'number', category: 'Tasks', hint: 'Open tasks whose due date has passed. An all-day task is overdue once its whole day is over.' },
  { key: 'doneTaskCount', label: 'Completed tasks', kind: 'number', category: 'Tasks' },
  { key: 'nextTaskDue', label: 'Next task due', kind: 'date', category: 'Tasks', hint: 'The soonest due date among open tasks. "is never / unknown" = no dated open task.' },
  { key: 'taskTitle', label: 'Open task title', kind: 'text', category: 'Tasks', hint: 'Matches if ANY open task matches. "doesn\'t contain" / "is not" mean NO open task does.' },
  { key: 'taskNotes', label: 'Open task notes', kind: 'text', category: 'Tasks', hint: 'Matches if ANY open task\'s notes match.' },
  { key: 'taskPriority', label: 'Open task priority', kind: 'enum', category: 'Tasks', options: ['high', 'normal', 'low'], hint: '"is any of" = some open task has that priority; "is none of" = no open task does; "is empty" = no open tasks.' },
  { key: 'doneTaskTitle', label: 'Completed task title', kind: 'text', category: 'Tasks', hint: 'Matches if ANY completed task matches.' },
  { key: 'lastTaskCompletedAt', label: 'Last task completed', kind: 'date', category: 'Tasks' },
  { key: 'lastTaskCreatedAt', label: 'Last task added', kind: 'date', category: 'Tasks' },
];

const CUSTOM_PREFIX = 'custom:';

const CUSTOM_KIND: Record<CustomFieldDef['type'], FieldKind> = {
  text: 'text',
  number: 'number',
  date: 'date',
  select: 'enum',
};

const FUNNEL_PREFIX = 'funnel:';

/**
 * Every searchable field, including the user's custom field definitions and one
 * position field per funnel group (see funnel.ts). Funnel fields are keyed by
 * GROUP id, so a preset survives its stages being renamed or reordered; turning
 * funnel mode off (or deleting the group) makes the field "no longer exist",
 * and the condition is ignored rather than silently matching nobody.
 */
export function buildFields(
  fieldDefs: Record<string, CustomFieldDef>,
  tags: Record<string, Tag> = {},
  tagGroups: Record<string, TagGroup> = {}
): FieldDef[] {
  const funnels = funnelStages(tags, tagGroups).map<FieldDef>(({ group, stages }) => ({
    key: FUNNEL_PREFIX + group.id,
    label: `${group.name} (stage)`,
    kind: 'funnelStage',
    category: 'Funnels',
    hint: 'Compares by position in the funnel. Contacts who haven\'t entered it match none of the before/after options — add "hasn\'t started" with OR to include them.',
    stages: stages.map((t) => ({ id: t.id, name: t.name })),
  }));
  const custom = Object.values(fieldDefs)
    .sort((a, b) => a.order - b.order || a.createdAt - b.createdAt)
    .map<FieldDef>((d) => ({
      key: CUSTOM_PREFIX + d.id,
      label: d.name,
      kind: CUSTOM_KIND[d.type],
      category: 'Custom fields',
      options: d.type === 'select' ? d.options || [] : undefined,
    }));
  return [...BUILTIN_FIELDS, ...funnels, ...custom];
}

export function findField(fields: FieldDef[], key: string): FieldDef | undefined {
  return fields.find((f) => f.key === key);
}

// ---------------------------------------------------------------------------
// Operators
// ---------------------------------------------------------------------------

/** How many operands an operator takes, which is what the UI renders. */
export type Arity = 'none' | 'one' | 'two' | 'multi' | 'duration';

export interface OperatorDef {
  op: string;
  label: string;
  arity: Arity;
}

const TEXT_OPS: OperatorDef[] = [
  { op: 'contains', label: 'contains', arity: 'one' },
  { op: 'notContains', label: "doesn't contain", arity: 'one' },
  { op: 'is', label: 'is exactly', arity: 'one' },
  { op: 'isNot', label: 'is not', arity: 'one' },
  { op: 'startsWith', label: 'starts with', arity: 'one' },
  { op: 'endsWith', label: 'ends with', arity: 'one' },
  { op: 'regex', label: 'matches regex', arity: 'one' },
  { op: 'isEmpty', label: 'is empty', arity: 'none' },
  { op: 'isNotEmpty', label: 'is not empty', arity: 'none' },
];

const NUMBER_OPS: OperatorDef[] = [
  { op: 'eq', label: '=', arity: 'one' },
  { op: 'neq', label: '≠', arity: 'one' },
  { op: 'gt', label: '>', arity: 'one' },
  { op: 'gte', label: '≥', arity: 'one' },
  { op: 'lt', label: '<', arity: 'one' },
  { op: 'lte', label: '≤', arity: 'one' },
  { op: 'between', label: 'is between', arity: 'two' },
  { op: 'isEmpty', label: 'is empty', arity: 'none' },
  { op: 'isNotEmpty', label: 'is not empty', arity: 'none' },
];

const DATE_OPS: OperatorDef[] = [
  // Named days, first because they're the common ask. Each resolves against
  // the day the search RUNS, so a saved preset "tagged today" keeps meaning
  // today. ("is on" + Today does the same, but hidden one level down.)
  { op: 'isToday', label: 'is today', arity: 'none' },
  { op: 'isYesterday', label: 'is yesterday', arity: 'none' },
  { op: 'isTomorrow', label: 'is tomorrow', arity: 'none' },
  { op: 'inLast', label: 'is in the last', arity: 'duration' },
  { op: 'notInLast', label: 'is not in the last', arity: 'duration' },
  { op: 'inNext', label: 'is in the next', arity: 'duration' },
  { op: 'on', label: 'is on', arity: 'one' },
  { op: 'before', label: 'is before', arity: 'one' },
  { op: 'after', label: 'is after', arity: 'one' },
  { op: 'between', label: 'is between', arity: 'two' },
  { op: 'isEmpty', label: 'is never / unknown', arity: 'none' },
  { op: 'isNotEmpty', label: 'is known', arity: 'none' },
];

const TAGS_OPS: OperatorDef[] = [
  { op: 'hasAny', label: 'has any of', arity: 'multi' },
  { op: 'hasAll', label: 'has all of', arity: 'multi' },
  { op: 'hasNone', label: 'has none of', arity: 'multi' },
  { op: 'isExactly', label: 'is exactly', arity: 'multi' },
  { op: 'isEmpty', label: 'has no tags', arity: 'none' },
  { op: 'isNotEmpty', label: 'has any tag', arity: 'none' },
];

const TAG_GROUP_OPS: OperatorDef[] = [
  { op: 'inAny', label: 'has a tag in any of', arity: 'multi' },
  { op: 'inAll', label: 'has a tag in each of', arity: 'multi' },
  { op: 'inNone', label: 'has no tag in', arity: 'multi' },
];

// Ordered comparisons against one chosen stage. "Before" and "after" only ever
// match contacts who are IN the funnel: someone who hasn't started isn't at
// stage 0.5, and folding them into "at or before Qualified" would make the most
// common question — "who is stuck early?" — return everyone never touched.
const FUNNEL_OPS: OperatorDef[] = [
  { op: 'atOrBefore', label: 'is at or before', arity: 'one' },
  { op: 'atOrAfter', label: 'is at or after', arity: 'one' },
  { op: 'at', label: 'is at', arity: 'one' },
  { op: 'notAt', label: 'is not at', arity: 'one' },
  { op: 'before', label: 'is before', arity: 'one' },
  { op: 'after', label: 'is after', arity: 'one' },
  { op: 'isNotEmpty', label: 'has started', arity: 'none' },
  { op: 'isEmpty', label: "hasn't started", arity: 'none' },
];

const SAVED_SEARCH_OPS: OperatorDef[] = [
  { op: 'inAny', label: 'is in any of', arity: 'multi' },
  { op: 'inAll', label: 'is in all of', arity: 'multi' },
  { op: 'inNone', label: 'is in none of', arity: 'multi' },
];

const BOOLEAN_OPS: OperatorDef[] = [
  { op: 'isTrue', label: 'is yes', arity: 'none' },
  { op: 'isFalse', label: 'is no', arity: 'none' },
];

const ENUM_OPS: OperatorDef[] = [
  { op: 'isAnyOf', label: 'is any of', arity: 'multi' },
  { op: 'isNoneOf', label: 'is none of', arity: 'multi' },
  { op: 'isEmpty', label: 'is empty', arity: 'none' },
  { op: 'isNotEmpty', label: 'is not empty', arity: 'none' },
];

const OPS_BY_KIND: Record<FieldKind, OperatorDef[]> = {
  text: TEXT_OPS,
  number: NUMBER_OPS,
  date: DATE_OPS,
  tags: TAGS_OPS,
  tagGroups: TAG_GROUP_OPS,
  tagDate: DATE_OPS,
  boolean: BOOLEAN_OPS,
  enum: ENUM_OPS,
  funnelStage: FUNNEL_OPS,
  savedSearch: SAVED_SEARCH_OPS,
};

export function operatorsFor(kind: FieldKind): OperatorDef[] {
  return OPS_BY_KIND[kind];
}

export function operatorDef(kind: FieldKind, op: string): OperatorDef | undefined {
  return OPS_BY_KIND[kind].find((o) => o.op === op);
}

/** The operator a freshly-picked field starts on. */
export function defaultOperator(kind: FieldKind): string {
  // Date fields list the named days first for visibility, but a new condition
  // still starts as "in the last 30 days" (newCondition presets that operand).
  if (kind === 'date' || kind === 'tagDate') return 'inLast';
  return OPS_BY_KIND[kind][0].op;
}

// ---------------------------------------------------------------------------
// Construction helpers
// ---------------------------------------------------------------------------

let idSeq = 0;
function nodeId(prefix: string): string {
  idSeq += 1;
  return `${prefix}_${Date.now().toString(36)}_${idSeq.toString(36)}`;
}

export function newGroup(combinator: Combinator = 'and', children: QueryNode[] = []): QueryGroup {
  return { type: 'group', id: nodeId('g'), combinator, children };
}

export function newCondition(field = 'name', kind: FieldKind = 'text'): Condition {
  const cond: Condition = { type: 'condition', id: nodeId('c'), field, op: defaultOperator(kind) };
  if (kind === 'date' || kind === 'tagDate') { cond.value = '30'; cond.unit = 'days'; }
  return cond;
}

// Kinds whose operators and operands are interchangeable. A tag-date field is
// a date test with a tag picker in front of it, so a date condition can move
// to or from it without losing "in the last 30 days".
const isDateKind = (k: FieldKind) => k === 'date' || k === 'tagDate';
const sameDataType = (a: FieldKind, b: FieldKind) => a === b || (isDateKind(a) && isDateKind(b));

/**
 * Point a condition at a different field.
 *
 * Moving between fields of the same data type (Last contacted → Last
 * activity, one text field → another) keeps the operator and values: they are
 * most likely exactly what the user wants to test on the new field. A change
 * of data type starts over, because the old operands mean nothing there and a
 * stale `values` array would silently keep filtering. Within a type, operands
 * that can't apply to the new field are still dropped: enum choices the new
 * field doesn't offer, a funnel stage from another funnel, and the tag picker
 * when leaving a per-tag date field.
 */
export function switchConditionField(cond: Condition, fields: FieldDef[], nextKey: string): Condition {
  if (nextKey === cond.field) return cond;
  const prevKind = findField(fields, cond.field)?.kind;
  const nextField = findField(fields, nextKey);
  const nextKind = nextField?.kind ?? 'text';
  if (!prevKind || !sameDataType(prevKind, nextKind)) {
    return { ...newCondition(nextKey, nextKind), id: cond.id };
  }
  const next: Condition = { ...cond, field: nextKey };
  if (nextKind !== 'tagDate') delete next.tagIds;
  if (nextKind === 'enum' && next.values) {
    const allowed = new Set(nextField?.options || []);
    next.values = next.values.filter((v) => allowed.has(v));
  }
  if (nextKind === 'funnelStage' && next.value && !(nextField?.stages || []).some((s) => s.id === next.value)) {
    next.value = '';
  }
  return next;
}

export function emptyQuery(): QueryGroup {
  return newGroup('and', []);
}

/** True when the query would match every contact (nothing to apply). */
export function isQueryEmpty(q: QueryGroup | null | undefined): boolean {
  if (!q) return true;
  return countConditions(q) === 0;
}

export function countConditions(node: QueryNode): number {
  if (node.type === 'condition') return 1;
  return node.children.reduce((n, c) => n + countConditions(c), 0);
}

function containsNode(node: QueryNode, id: string): boolean {
  return node.id === id || (node.type === 'group' && node.children.some((c) => containsNode(c, id)));
}

/**
 * Move one node (a condition or a whole group) to position `index` among the
 * children of group `targetGroupId` — the drag-and-drop in the builder. Pure:
 * returns a new tree, or the same one when the move is impossible (unknown
 * ids, the root itself, or a group dropped inside its own subtree).
 *
 * `index` is where the node should land in the target's children as they are
 * BEFORE the move; dragging a node down within its own group accounts for the
 * gap it leaves.
 */
export function moveNode(root: QueryGroup, nodeId: string, targetGroupId: string, index: number): QueryGroup {
  if (nodeId === root.id) return root;
  const found: { node: QueryNode | null; group: string; index: number } = { node: null, group: '', index: -1 };
  const find = (g: QueryGroup) => {
    g.children.forEach((c, i) => {
      if (c.id === nodeId) { found.node = c; found.group = g.id; found.index = i; }
      else if (c.type === 'group') find(c);
    });
  };
  find(root);
  const moving = found.node;
  if (!moving) return root;
  if (containsNode(moving, targetGroupId)) return root; // into itself or a descendant
  if (!containsNode(root, targetGroupId)) return root;

  let at = index;
  if (found.group === targetGroupId && found.index < index) at -= 1;
  if (found.group === targetGroupId && at === found.index) return root; // dropped where it was

  const without = (g: QueryGroup): QueryGroup => ({
    ...g,
    children: g.children.filter((c) => c.id !== nodeId).map((c) => (c.type === 'group' ? without(c) : c)),
  });
  const insert = (g: QueryGroup): QueryGroup => {
    if (g.id === targetGroupId) {
      const children = g.children.map((c) => (c.type === 'group' ? insert(c) : c));
      const clamped = Math.max(0, Math.min(at, children.length));
      children.splice(clamped, 0, moving);
      return { ...g, children };
    }
    return { ...g, children: g.children.map((c) => (c.type === 'group' ? insert(c) : c)) };
  };
  return insert(without(root));
}

/**
 * Defensive parse of a query loaded from storage (a preset written by a newer
 * version, or hand-edited JSON from a restored backup). Anything unrecognized
 * is dropped rather than allowed to throw inside the evaluator.
 */
export function normalizeQuery(raw: unknown): QueryGroup {
  const node = normalizeNode(raw);
  if (node && node.type === 'group') return node;
  if (node) return newGroup('and', [node]);
  return emptyQuery();
}

function normalizeNode(raw: unknown): QueryNode | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (o.type === 'group' || Array.isArray(o.children)) {
    const children = (Array.isArray(o.children) ? o.children : [])
      .map(normalizeNode)
      .filter((n): n is QueryNode => n !== null);
    return {
      type: 'group',
      id: typeof o.id === 'string' ? o.id : nodeId('g'),
      combinator: o.combinator === 'or' ? 'or' : 'and',
      ...(o.negate === true ? { negate: true } : {}),
      ...(typeof o.note === 'string' && o.note.trim() ? { note: o.note } : {}),
      children,
    };
  }
  if (typeof o.field !== 'string' || typeof o.op !== 'string') return null;
  const strArray = (v: unknown): string[] | undefined =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined;
  return {
    type: 'condition',
    id: typeof o.id === 'string' ? o.id : nodeId('c'),
    field: o.field,
    op: o.op,
    ...(typeof o.value === 'string' ? { value: o.value } : {}),
    ...(typeof o.value2 === 'string' ? { value2: o.value2 } : {}),
    ...(strArray(o.values) ? { values: strArray(o.values) } : {}),
    ...(typeof o.unit === 'string' ? { unit: o.unit as DurationUnit } : {}),
    ...(strArray(o.tagIds) ? { tagIds: strArray(o.tagIds) } : {}),
  };
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/**
 * Why a condition can't be applied yet, or null when it's ready. The evaluator
 * skips conditions with an issue; the builder shows the message on the row.
 */
export function conditionIssue(cond: Condition, fields: FieldDef[]): string | null {
  const field = findField(fields, cond.field);
  if (!field) return 'This field no longer exists.';
  const def = operatorDef(field.kind, cond.op);
  if (!def) return 'Pick a condition.';

  switch (def.arity) {
    case 'none':
      return null;
    case 'multi':
      return cond.values && cond.values.length > 0 ? null : 'Choose at least one option.';
    case 'duration': {
      const n = Number(cond.value);
      if (!cond.value || !Number.isFinite(n) || n <= 0) return 'Enter a number of days.';
      return null;
    }
    case 'two': {
      if (!cond.value || !cond.value2) return 'Enter both ends of the range.';
      if (field.kind === 'number' && (!Number.isFinite(Number(cond.value)) || !Number.isFinite(Number(cond.value2)))) {
        return 'Both ends must be numbers.';
      }
      return null;
    }
    case 'one':
    default: {
      if (field.kind === 'funnelStage') {
        if (!cond.value) return 'Choose a stage.';
        if (!field.stages?.some((s) => s.id === cond.value)) return 'That stage is no longer in this funnel.';
        return null;
      }
      if (cond.value === undefined || cond.value === '') return 'Enter a value.';
      if (field.kind === 'number' && !Number.isFinite(Number(cond.value))) return 'Enter a number.';
      if (cond.op === 'regex') {
        try { new RegExp(cond.value, 'i'); } catch { return 'That regular expression is invalid.'; }
      }
      return null;
    }
  }
}

/**
 * Can every condition be applied as written, those in the saved searches it
 * refers to included? The evaluator skips a condition it can't apply, and
 * treats a deleted or circular reference as matching nobody — which "is none
 * of" turns into everybody. An empty query passes: it says "everyone".
 */
export function canApplyQuery(
  node: QueryNode, fields: FieldDef[], savedSearches: Record<string, SavedSearch> | undefined, visiting: string[] = [],
): boolean {
  if (node.type === 'group') return node.children.every((c) => canApplyQuery(c, fields, savedSearches, visiting));
  if (conditionIssue(node, fields)) return false;
  if (node.field !== 'savedSearch') return true;
  return (node.values || []).every((id) => {
    const search = savedSearches?.[id];
    return !!search && !visiting.includes(id)
      && canApplyQuery(normalizeQuery(search.query), fields, savedSearches, [...visiting, id]);
  });
}

function hasEmptyGroup(node: QueryNode): boolean {
  return node.type === 'group' && (node.children.length === 0 || node.children.some(hasEmptyGroup));
}

/**
 * For a filter added to an action: every condition ready to apply and no group
 * left empty. Anything less would match more people than it says.
 */
export function isCompleteQuery(
  node: QueryNode, fields: FieldDef[], savedSearches?: Record<string, SavedSearch>,
): boolean {
  return !hasEmptyGroup(node) && canApplyQuery(node, fields, savedSearches);
}

// ---------------------------------------------------------------------------
// Value access
// ---------------------------------------------------------------------------

function textOf(conv: Conversation, key: string): string {
  switch (key) {
    case 'name': return conv.participantName || '';
    case 'lastMessage': return conv.lastMessage || '';
    case 'email': return conv.email || '';
    case 'profileUrl': return conv.profileUrl || '';
    case 'fbUsername': return conv.fbUsername || '';
    case 'fbUserId': return conv.fbUserId || '';
    case 'chatUrl': return conv.chatUrl || '';
    case 'anyText':
      return [conv.participantName, conv.lastMessage, conv.email, conv.fbUsername, conv.profileUrl]
        .filter(Boolean).join('   ');
    default: return '';
  }
}

/**
 * "Last activity": the newest event that MEANS something about the contact.
 *
 * This used to be `updatedAt`, which is the cross-machine merge stamp (see
 * mergeStores) and has to move on every write — including the bookkeeping a
 * Messenger tab does just by opening a thread (lastOpenedAt, read-state
 * checks, binding the thread id, repairing a damaged name). So "Open all in
 * Messenger" over a search made every opened contact's "Last activity" jump
 * to now, and a dashboard tile on it grew by the number of tabs opened.
 *
 * Built instead from the stamps and the history log that only real activity
 * writes. `updatedAt` remains only as the fallback for a contact with none of
 * them at all (none should exist: every contact has createdAt).
 */
export function lastActivityAt(conv: Conversation, encodedHistory?: string): number | undefined {
  let at = 0;
  const take = (v: number | undefined) => { if (v && v > at) at = v; };
  take(conv.createdAt);
  take(conv.lastMessageTime);
  take(conv.lastContactedAt);
  take(lastTaggedAt(conv));
  take(lastTaskCreatedAt(conv));
  take(lastCompletedAt(conv));
  take(lastHistoryAt(encodedHistory));
  return at || conv.updatedAt || undefined;
}

const lastEventCache = new Map<string, number>();

/** Time of the newest event in an encoded history log. Memoized like lastRemovals. */
function lastHistoryAt(encoded: string | undefined): number | undefined {
  if (!encoded) return undefined;
  const hit = lastEventCache.get(encoded);
  if (hit !== undefined) return hit || undefined;
  let at = 0;
  for (const e of parseHistory(encoded)) if (e.at > at) at = e.at;
  if (lastEventCache.size >= 5000) lastEventCache.clear();
  lastEventCache.set(encoded, at);
  return at || undefined;
}

function dateOf(conv: Conversation, key: string, ctx: QueryContext): number | undefined {
  switch (key) {
    case 'updatedAt': return lastActivityAt(conv, ctx.history?.[conv.id]);
    case 'createdAt': return conv.createdAt || undefined;
    case 'lastContactedAt': return conv.lastContactedAt || undefined;
    case 'lastOpenedAt': return conv.lastOpenedAt || undefined;
    case 'lastMessageTime': return conv.lastMessageTime || undefined;
    case 'lastTagAt': return lastTaggedAt(conv);
    case 'firstTagAt': return firstTaggedAt(conv);
    case 'readStateAt': return conv.readStateAt || undefined;
    case 'nextTaskDue': return nextDueAt(conv);
    case 'lastTaskCompletedAt': return lastCompletedAt(conv);
    case 'lastTaskCreatedAt': return lastTaskCreatedAt(conv);
    default: return undefined;
  }
}

/**
 * The tags a contact visibly has: ids that still resolve to a tag definition.
 * A contact can hold ids whose definition is gone (deleted, or lost in a
 * sync/merge), and every surface that shows tags already drops those — so
 * counting them here made a contact that shows no tags fail "Number of tags
 * = 0" and "Tags is empty".
 */
function liveTagsOf(conv: Conversation, ctx: QueryContext): string[] {
  return conv.tags.filter((id) => !!ctx.tags[id]);
}

/** Built-in numeric fields. Undefined only for a key that isn't one. */
function numberOf(conv: Conversation, key: string, ctx: QueryContext): number | undefined {
  const now = ctx.now;
  switch (key) {
    case 'tagCount': return liveTagsOf(conv, ctx).length;
    case 'openTaskCount': return openTasksOf(conv).length;
    case 'overdueTaskCount': return overdueCount(conv, now);
    case 'doneTaskCount': return doneTasksOf(conv).length;
    default: return undefined;
  }
}

/**
 * Text fields with one value PER TASK. Returns undefined for a single-valued
 * field, so the caller falls through to textOf.
 */
function textListOf(conv: Conversation, key: string): string[] | undefined {
  switch (key) {
    case 'taskTitle': return openTasksOf(conv).map((t) => t.title);
    case 'taskNotes': return openTasksOf(conv).map((t) => t.notes || '');
    case 'doneTaskTitle': return doneTasksOf(conv).map((t) => t.title);
    default: return undefined;
  }
}

function customValue(conv: Conversation, key: string): string {
  return conv.customFields?.[key.slice(CUSTOM_PREFIX.length)] ?? '';
}

// ---------------------------------------------------------------------------
// Comparators
// ---------------------------------------------------------------------------

function norm(s: string): string {
  return s.trim().toLowerCase();
}

function matchesText(raw: string, cond: Condition): boolean {
  const value = cond.value ?? '';
  switch (cond.op) {
    case 'isEmpty': return raw.trim() === '';
    case 'isNotEmpty': return raw.trim() !== '';
    case 'regex': {
      try { return new RegExp(value, 'i').test(raw); } catch { return false; }
    }
    default: break;
  }
  const hay = norm(raw);
  const needle = norm(value);
  switch (cond.op) {
    case 'contains': return hay.includes(needle);
    case 'notContains': return !hay.includes(needle);
    case 'is': return hay === needle;
    case 'isNot': return hay !== needle;
    case 'startsWith': return hay.startsWith(needle);
    case 'endsWith': return hay.endsWith(needle);
    default: return true;
  }
}

/**
 * A text condition over several values — one per task. Reads the way the
 * sentence does: "task title contains X" holds when SOME task's title does,
 * while the negative operators ("doesn't contain", "is not") hold only when
 * NO task matches, and "is empty" when no task has any text at all. Treating
 * the negatives as "some task doesn't contain X" would make them true for
 * almost everyone with two tasks, which is never what's meant.
 */
function matchesTextList(values: string[], cond: Condition): boolean {
  switch (cond.op) {
    case 'notContains':
    case 'isNot':
    case 'isEmpty':
      return values.every((v) => matchesText(v, cond));
    default:
      return values.some((v) => matchesText(v, cond));
  }
}

/** The same any / none reading for a multi-valued choice field. */
function matchesEnumList(values: string[], cond: Condition): boolean {
  const want = cond.values || [];
  switch (cond.op) {
    case 'isEmpty': return values.length === 0;
    case 'isNotEmpty': return values.length > 0;
    case 'isAnyOf': return values.some((v) => want.includes(v));
    case 'isNoneOf': return !values.some((v) => want.includes(v));
    default: return true;
  }
}

function matchesNumber(raw: number | undefined, cond: Condition): boolean {
  if (cond.op === 'isEmpty') return raw === undefined;
  if (cond.op === 'isNotEmpty') return raw !== undefined;
  if (raw === undefined) return false;
  const a = Number(cond.value);
  const b = Number(cond.value2);
  switch (cond.op) {
    case 'eq': return raw === a;
    case 'neq': return raw !== a;
    case 'gt': return raw > a;
    case 'gte': return raw >= a;
    case 'lt': return raw < a;
    case 'lte': return raw <= a;
    case 'between': return raw >= Math.min(a, b) && raw <= Math.max(a, b);
    default: return true;
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Midnight local time on a YYYY-MM-DD string, or null if unparseable. */
function startOfDay(iso: string | undefined): number | null {
  if (!iso) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
}

/**
 * A date operand that means "whatever day it is when the search runs", stored
 * in place of a YYYY-MM-DD string. A saved preset or dashboard tile that says
 * "due on today" should still mean today tomorrow, not the day it was saved.
 */
export const TODAY_TOKEN = 'today';

export function isTodayToken(v: string | undefined): boolean {
  return v === TODAY_TOKEN;
}

/** Midnight local time of a date operand, resolving TODAY_TOKEN against `now`. */
function operandDay(v: string | undefined, now: number): number | null {
  if (isTodayToken(v)) {
    const d = new Date(now);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  }
  return startOfDay(v);
}

/**
 * Shift a timestamp by a whole number of units. Calendar-aware, so "in the last
 * 3 months" means three calendar months back, not 90 days.
 */
function shift(from: number, n: number, unit: DurationUnit): number {
  const d = new Date(from);
  switch (unit) {
    case 'hours': d.setHours(d.getHours() + n); break;
    case 'weeks': d.setDate(d.getDate() + n * 7); break;
    case 'months': d.setMonth(d.getMonth() + n); break;
    case 'years': d.setFullYear(d.getFullYear() + n); break;
    case 'days':
    default: d.setDate(d.getDate() + n); break;
  }
  return d.getTime();
}

function matchesDate(ts: number | undefined, cond: Condition, now: number): boolean {
  if (cond.op === 'isEmpty') return ts === undefined;
  if (cond.op === 'isNotEmpty') return ts !== undefined;
  if (ts === undefined) return false;

  const n = Number(cond.value);
  const unit = cond.unit || 'days';
  // Local-midnight bounds of the day `offset` days from today. Through shift()
  // (calendar days), so a DST change can't make a day 23 or 25 hours long.
  const inDay = (offset: number) => {
    const today = operandDay(TODAY_TOKEN, now)!;
    const start = shift(today, offset, 'days');
    return ts >= start && ts < shift(start, 1, 'days');
  };
  switch (cond.op) {
    case 'isToday': return inDay(0);
    case 'isYesterday': return inDay(-1);
    case 'isTomorrow': return inDay(1);
    case 'inLast': return ts <= now && ts >= shift(now, -n, unit);
    case 'notInLast': return !(ts <= now && ts >= shift(now, -n, unit));
    case 'inNext': return ts >= now && ts <= shift(now, n, unit);
    case 'on': {
      const start = operandDay(cond.value, now);
      return start !== null && ts >= start && ts < start + DAY_MS;
    }
    case 'before': {
      const start = operandDay(cond.value, now);
      return start !== null && ts < start;
    }
    case 'after': {
      const start = operandDay(cond.value, now);
      return start !== null && ts >= start + DAY_MS;
    }
    case 'between': {
      const a = operandDay(cond.value, now);
      const b = operandDay(cond.value2, now);
      if (a === null || b === null) return false;
      const lo = Math.min(a, b);
      const hi = Math.max(a, b) + DAY_MS;
      return ts >= lo && ts < hi;
    }
    default: return true;
  }
}

function matchesTags(convTags: string[], cond: Condition): boolean {
  const want = cond.values || [];
  const have = new Set(convTags);
  switch (cond.op) {
    case 'isEmpty': return convTags.length === 0;
    case 'isNotEmpty': return convTags.length > 0;
    case 'hasAny': return want.some((t) => have.has(t));
    case 'hasAll': return want.every((t) => have.has(t));
    case 'hasNone': return !want.some((t) => have.has(t));
    case 'isExactly': return convTags.length === want.length && want.every((t) => have.has(t));
    default: return true;
  }
}

function matchesTagGroups(conv: Conversation, cond: Condition, ctx: QueryContext): boolean {
  const wantGroups = cond.values || [];
  // Which of the selected groups this contact has at least one tag in.
  const hit = new Set<string>();
  for (const tagId of conv.tags) {
    const g = ctx.tags[tagId]?.groupId;
    if (g && wantGroups.includes(g)) hit.add(g);
  }
  switch (cond.op) {
    case 'inAny': return hit.size > 0;
    case 'inAll': return wantGroups.every((g) => hit.has(g));
    case 'inNone': return hit.size === 0;
    default: return true;
  }
}

/**
 * Per-tag dates: "was <tag> added in the last 30 days". The condition passes
 * when ANY of the selected tags (or any tag at all, when none are selected) has
 * a recorded date satisfying the date operator.
 */
function matchesTagDate(conv: Conversation, cond: Condition, now: number): boolean {
  const stamps = conv.tagAddedAt || {};
  const scope = cond.tagIds && cond.tagIds.length > 0
    ? cond.tagIds.filter((id) => conv.tags.includes(id))
    : conv.tags;

  if (cond.op === 'isEmpty') return scope.every((id) => stamps[id] === undefined);
  if (cond.op === 'isNotEmpty') return scope.some((id) => stamps[id] !== undefined);
  return scope.some((id) => stamps[id] !== undefined && matchesDate(stamps[id], cond, now));
}

/**
 * Tag id → when it was most recently removed, read from one contact's history.
 * Memoized on the encoded string: a long list re-filtered on every render
 * would otherwise re-decode every contact's log each time, and an unchanged
 * log is the same string.
 */
const removalCache = new Map<string, Record<string, number>>();
const REMOVAL_CACHE_MAX = 5000;

function lastRemovals(encoded: string | undefined): Record<string, number> {
  if (!encoded) return {};
  const hit = removalCache.get(encoded);
  if (hit) return hit;
  const out: Record<string, number> = {};
  for (const e of parseHistory(encoded)) {
    if (e.op === '-' && e.arg && e.at > (out[e.arg] ?? -Infinity)) out[e.arg] = e.at;
  }
  if (removalCache.size >= REMOVAL_CACHE_MAX) removalCache.clear();
  removalCache.set(encoded, out);
  return out;
}

/**
 * "Was <tag> removed in the last 30 days" — the removal counterpart of
 * matchesTagDate, with the same ANY-of-the-selected-tags reading. Removal
 * dates come from the history log ('-' events), not the contact record, and
 * only the latest removal of each tag counts (as tagAddedAt holds only the
 * latest addition). With no tags selected, the scope is every tag this
 * contact has ever had removed.
 */
function matchesTagRemovedDate(conv: Conversation, cond: Condition, ctx: QueryContext): boolean {
  const stamps = lastRemovals(ctx.history?.[conv.id]);
  const scope = cond.tagIds && cond.tagIds.length > 0 ? cond.tagIds : Object.keys(stamps);

  if (cond.op === 'isEmpty') return scope.every((id) => stamps[id] === undefined);
  if (cond.op === 'isNotEmpty') return scope.some((id) => stamps[id] !== undefined);
  return scope.some((id) => stamps[id] !== undefined && matchesDate(stamps[id], cond, ctx.now));
}

/**
 * Position in a funnel against one chosen stage. The contact's position is the
 * FURTHEST stage they hold, the same reading the funnel bar uses (funnel.ts).
 */
function matchesFunnelStage(conv: Conversation, cond: Condition, field: FieldDef): boolean {
  const stages = field.stages || [];
  const at = furthestStage(conv, stages);
  if (cond.op === 'isEmpty') return at < 0;
  if (cond.op === 'isNotEmpty') return at >= 0;
  const target = stages.findIndex((s) => s.id === cond.value);
  if (target < 0) return true; // unreachable: conditionIssue flags it first
  if (cond.op === 'notAt') return at !== target;
  if (at < 0) return false;
  switch (cond.op) {
    case 'at': return at === target;
    case 'atOrBefore': return at <= target;
    case 'atOrAfter': return at >= target;
    case 'before': return at < target;
    case 'after': return at > target;
    default: return true;
  }
}

function matchesEnum(raw: string, cond: Condition): boolean {
  const want = cond.values || [];
  switch (cond.op) {
    case 'isEmpty': return raw === '';
    case 'isNotEmpty': return raw !== '';
    case 'isAnyOf': return want.includes(raw);
    case 'isNoneOf': return !want.includes(raw);
    default: return true;
  }
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

/**
 * Is this contact in saved search `id`? The search's own archive scope applies
 * first, exactly as the contact list applies it when the search is opened.
 *
 * Fails closed: a deleted search, a context without saved searches, or a
 * reference back to a search already being evaluated (A uses B, B uses A)
 * counts as NOT in it. Ignoring the reference instead (the rule for
 * half-finished rows) would make "is in any of [deleted]" match everyone —
 * and saved searches feed automations that send messages.
 */
function inSavedSearch(conv: Conversation, id: string, fields: FieldDef[], ctx: QueryContext, visiting: string[]): boolean {
  const search = ctx.savedSearches?.[id];
  if (!search || visiting.includes(id)) return false;
  if (!isInScope(conv, search.archiveScope)) return false;
  return evaluateNode(conv, normalizeQuery(search.query), fields, ctx, [...visiting, id]);
}

function matchesSavedSearchRef(conv: Conversation, cond: Condition, fields: FieldDef[], ctx: QueryContext, visiting: string[]): boolean {
  const ids = cond.values || [];
  const hit = (id: string) => inSavedSearch(conv, id, fields, ctx, visiting);
  switch (cond.op) {
    case 'inAny': return ids.some(hit);
    case 'inAll': return ids.every(hit);
    // Unknown references fail closed here too: "in none of [deleted]" would
    // otherwise be true for everyone.
    case 'inNone': return ids.every((id) => !!ctx.savedSearches?.[id] && !visiting.includes(id)) && !ids.some(hit);
    default: return true;
  }
}

/**
 * Why a saved-search condition can't do what it says, or null. Separate from
 * conditionIssue because it needs the saved searches, and because these rows
 * still RUN (failing closed) rather than being skipped.
 */
export function savedSearchRefIssue(cond: Condition, ctx: QueryContext, selfId?: string): string | null {
  if (cond.field !== 'savedSearch') return null;
  const ids = cond.values || [];
  if (ids.some((id) => !ctx.savedSearches?.[id])) return 'A chosen saved search no longer exists — this row matches nobody until it is removed.';
  if (selfId && refersTo(ids, selfId, ctx, [])) return 'This refers back to the search being edited, which can not be in itself — that part matches nobody.';
  return null;
}

/** Does following these saved-search ids (transitively) reach `target`? */
function refersTo(ids: string[], target: string, ctx: QueryContext, seen: string[]): boolean {
  for (const id of ids) {
    if (id === target) return true;
    if (seen.includes(id)) continue;
    seen.push(id);
    const s = ctx.savedSearches?.[id];
    if (s && refersTo(savedSearchIdsIn(normalizeQuery(s.query)), target, ctx, seen)) return true;
  }
  return false;
}

/** Saved-search ids a query refers to directly. */
export function savedSearchIdsIn(node: QueryNode): string[] {
  if (node.type === 'condition') return node.field === 'savedSearch' ? node.values || [] : [];
  return node.children.flatMap(savedSearchIdsIn);
}

function evaluateCondition(conv: Conversation, cond: Condition, fields: FieldDef[], ctx: QueryContext, visiting: string[]): boolean {
  const field = findField(fields, cond.field);
  // An unusable condition is skipped, not failed — see the file header.
  if (!field || conditionIssue(cond, fields)) return true;

  const isCustom = cond.field.startsWith(CUSTOM_PREFIX);

  switch (field.kind) {
    case 'text': {
      if (isCustom) return matchesText(customValue(conv, cond.field), cond);
      const list = textListOf(conv, cond.field);
      return list ? matchesTextList(list, cond) : matchesText(textOf(conv, cond.field), cond);
    }

    case 'number': {
      if (!isCustom) return matchesNumber(numberOf(conv, cond.field, ctx), cond);
      const raw = customValue(conv, cond.field);
      const parsed = raw === '' ? undefined : Number(raw);
      return matchesNumber(parsed !== undefined && Number.isFinite(parsed) ? parsed : undefined, cond);
    }

    case 'date': {
      const ts = isCustom ? startOfDay(customValue(conv, cond.field)) ?? undefined : dateOf(conv, cond.field, ctx);
      return matchesDate(ts, cond, ctx.now);
    }

    case 'tags': return matchesTags(liveTagsOf(conv, ctx), cond);
    case 'tagGroups': return matchesTagGroups(conv, cond, ctx);
    case 'tagDate':
      return field.key === 'tagRemovedDate' ? matchesTagRemovedDate(conv, cond, ctx) : matchesTagDate(conv, cond, ctx.now);
    case 'funnelStage': return matchesFunnelStage(conv, cond, field);
    case 'savedSearch': return matchesSavedSearchRef(conv, cond, fields, ctx, visiting);

    case 'boolean': {
      const v = cond.field === 'archived' ? !!conv.archived : !!conv.nameManual;
      return cond.op === 'isTrue' ? v : !v;
    }

    case 'enum': {
      if (cond.field === 'taskPriority') return matchesEnumList(openTasksOf(conv).map(priorityOf), cond);
      // Contacts captured before `source` existed came from Messenger.
      // An absent readState is 'unknown' — a real answer here, and the one
      // every contact starts with, so it has to be selectable.
      const raw = isCustom ? customValue(conv, cond.field)
        : cond.field === 'source' ? (conv.source || 'messenger')
        : cond.field === 'readState' ? (conv.readState || 'unknown')
        : '';
      return matchesEnum(raw, cond);
    }

    default:
      return true;
  }
}

function evaluateNode(conv: Conversation, node: QueryNode, fields: FieldDef[], ctx: QueryContext, visiting: string[] = []): boolean {
  if (node.type === 'condition') return evaluateCondition(conv, node, fields, ctx, visiting);

  // Only children that can actually be applied get a vote, so a half-finished
  // row never turns an OR group into a match-everything.
  const votes = node.children
    .filter((c) => c.type === 'group' || !conditionIssue(c, fields))
    .map((c) => evaluateNode(conv, c, fields, ctx, visiting));

  if (votes.length === 0) return true; // empty group matches everything
  const result = node.combinator === 'and' ? votes.every(Boolean) : votes.some(Boolean);
  return node.negate ? !result : result;
}

/** Does this contact satisfy the query? An empty query matches everything. */
export function matchesQuery(conv: Conversation, query: QueryGroup | null | undefined, ctx: QueryContext): boolean {
  if (!query) return true;
  return evaluateNode(conv, query, buildFields(ctx.fieldDefs, ctx.tags, ctx.tagGroups), ctx);
}

/** Filter a list in one pass, building the field registry only once. */
export function filterByQuery(convs: Conversation[], query: QueryGroup | null | undefined, ctx: QueryContext): Conversation[] {
  if (isQueryEmpty(query)) return convs;
  const fields = buildFields(ctx.fieldDefs, ctx.tags, ctx.tagGroups);
  return convs.filter((c) => evaluateNode(c, query!, fields, ctx));
}

// ---------------------------------------------------------------------------
// Human-readable summary
// ---------------------------------------------------------------------------

function quote(s: string | undefined): string {
  return `"${s ?? ''}"`;
}

/** One condition in words, in the three pieces the builder row shows. */
export interface ConditionParts {
  subject: string;
  op: string;
  values: { text: string; color?: string }[];
  /** How the values read together. */
  shape: 'none' | 'plain' | 'quoted' | 'list' | 'range';
}

function conditionParts(cond: Condition, fields: FieldDef[], ctx: QueryContext): ConditionParts {
  const field = findField(fields, cond.field);
  if (!field) return { subject: '(unknown field)', op: '', values: [], shape: 'none' };
  const def = operatorDef(field.kind, cond.op);
  const opLabel = def?.label || cond.op;

  const tagName = (id: string) => ctx.tags[id]?.name || 'deleted tag';
  const groupName = (id: string) => ctx.tagGroups[id]?.name || 'deleted group';
  const searchName = (id: string) => ctx.savedSearches?.[id]?.name || 'deleted search';

  // tagDate reads as "<tag> added is in the last 30 days" rather than repeating
  // the generic field label, because the tag scope is the real subject.
  const subject = field.kind === 'tagDate'
    ? `${cond.tagIds && cond.tagIds.length ? cond.tagIds.map(tagName).join(' / ') : 'Any tag'} ${field.key === 'tagRemovedDate' ? 'removed' : 'added'}`
    : field.label;
  // On a date field "today" is a moving date, not literal text — shown bare so
  // it reads that way.
  const isDate = field.kind === 'date' || field.kind === 'tagDate';
  const isToday = (v: string | undefined) => isDate && isTodayToken(v);
  const operand = (v: string | undefined) => ({ text: isToday(v) ? 'today' : v ?? '' });
  const parts = (values: ConditionParts['values'], shape: ConditionParts['shape']): ConditionParts =>
    ({ subject, op: opLabel, values, shape });

  switch (def?.arity) {
    case 'none':
      return parts([], 'none');
    case 'duration':
      return parts([{ text: `${cond.value || '?'} ${cond.unit || 'days'}` }], 'plain');
    case 'two':
      return parts([operand(cond.value), operand(cond.value2)], 'range');
    case 'multi':
      return parts((cond.values || []).map((v) => (
        field.kind === 'tags' ? { text: tagName(v), color: ctx.tags[v]?.color }
          : field.kind === 'tagGroups' ? { text: groupName(v), color: ctx.tagGroups[v]?.color }
            : field.kind === 'savedSearch' ? { text: searchName(v) }
              : { text: v }
      )), 'list');
    case 'one':
    default:
      if (field.kind === 'funnelStage') {
        return parts([{ text: field.stages?.find((s) => s.id === cond.value)?.name ?? tagName(cond.value || '') }], 'quoted');
      }
      return parts([operand(cond.value)], isToday(cond.value) ? 'plain' : 'quoted');
  }
}

function describeCondition(cond: Condition, fields: FieldDef[], ctx: QueryContext): string {
  const { subject, op, values, shape } = conditionParts(cond, fields, ctx);
  const field = findField(fields, cond.field);
  if (!field) return subject;
  const phrase = `${subject} ${op}`;
  switch (shape) {
    case 'none': return phrase;
    case 'plain': return `${phrase} ${values[0].text}`;
    case 'list': return `${phrase} [${values.map((v) => v.text).join(', ')}]`;
    case 'range': {
      // A moving "today" stays bare inside a range too.
      const isDate = field.kind === 'date' || field.kind === 'tagDate';
      return `${phrase} ${values.map((v) => (isDate && v.text === 'today' ? v.text : quote(v.text))).join(' and ')}`;
    }
    default: return `${phrase} ${quote(values[0].text)}`;
  }
}

/** A query as the builder lays it out: nested groups of single lines. */
export type OutlineNode =
  | { type: 'condition'; id: string; parts: ConditionParts; unfinished: boolean }
  | { type: 'group'; id: string; combinator: Combinator; negate: boolean; note: string; children: OutlineNode[] };

export function outlineQuery(node: QueryNode, ctx: QueryContext): OutlineNode {
  const fields = buildFields(ctx.fieldDefs, ctx.tags, ctx.tagGroups);
  const walk = (n: QueryNode): OutlineNode => n.type === 'condition'
    ? { type: 'condition', id: n.id, parts: conditionParts(n, fields, ctx), unfinished: !!conditionIssue(n, fields) }
    : { type: 'group', id: n.id, combinator: n.combinator, negate: !!n.negate, note: n.note?.trim() || '', children: n.children.map(walk) };
  return walk(node);
}

function describeNode(node: QueryNode, fields: FieldDef[], ctx: QueryContext, depth: number): string {
  // Describe only what actually runs — an incomplete condition is skipped by
  // the evaluator, so listing it here would misstate the filter.
  if (node.type === 'condition') {
    return conditionIssue(node, fields) ? '' : describeCondition(node, fields, ctx);
  }

  const parts = node.children.map((c) => describeNode(c, fields, ctx, depth + 1)).filter(Boolean);
  if (parts.length === 0) return '';
  const joined = parts.join(node.combinator === 'and' ? ' AND ' : ' OR ');
  const needsParens = depth > 0 && parts.length > 1;
  const body = needsParens ? `(${joined})` : joined;
  return node.negate ? `NOT (${joined})` : body;
}

/** One-line plain-English rendering of a query, for preset lists and tooltips. */
export function describeQuery(query: QueryGroup | null | undefined, ctx: QueryContext): string {
  if (isQueryEmpty(query)) return 'All contacts';
  return describeNode(query!, buildFields(ctx.fieldDefs, ctx.tags, ctx.tagGroups), ctx, 0) || 'All contacts';
}

// ---------------------------------------------------------------------------
// Saved searches
// ---------------------------------------------------------------------------

export function newSavedSearch(name: string, query: QueryGroup, order: number): SavedSearch {
  const now = Date.now();
  return {
    id: `sq_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    name,
    query: JSON.parse(JSON.stringify(query)),
    order,
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Duplicate a saved search, placed directly after the original.
 *
 * Query, description and view settings come along; `pinned` and `onDashboard`
 * do not. A copy is almost always made to be changed, and a second identical
 * chip in the quick bar or a second identical tile on the Dashboard would be
 * noise until it has been. Named "<name> (copy)", numbered if that is taken.
 *
 * Returns the new collection and the copy's id, or null if `id` is unknown.
 */
export function copySavedSearch(
  searches: Record<string, SavedSearch>,
  id: string,
  now = Date.now()
): { searches: Record<string, SavedSearch>; id: string } | null {
  const source = searches[id];
  if (!source) return null;

  const taken = new Set(Object.values(searches).map((s) => s.name));
  let name = `${source.name} (copy)`;
  for (let n = 2; taken.has(name); n++) name = `${source.name} (copy ${n})`;

  const base = newSavedSearch(name, normalizeQuery(source.query), source.order);
  const copy: SavedSearch = {
    ...base,
    ...(source.description ? { description: source.description } : {}),
    ...(source.sortBy ? { sortBy: source.sortBy } : {}),
    ...(source.sortDir ? { sortDir: source.sortDir } : {}),
    ...(source.archiveScope ? { archiveScope: source.archiveScope } : {}),
    ...(source.section ? { section: source.section } : {}),
    createdAt: now,
    updatedAt: now,
  };

  const ordered = sortSavedSearches(searches).map((s) => s.id);
  ordered.splice(ordered.indexOf(id) + 1, 0, copy.id);
  return { searches: applyPresetOrder({ ...searches, [copy.id]: copy }, ordered, now), id: copy.id };
}

/** A copy of a query node with fresh ids, so it shares no fold state or drag target with the original. */
function withFreshIds(node: QueryNode): QueryNode {
  if (node.type === 'condition') return { ...node, id: newCondition().id };
  return { ...node, id: newGroup().id, children: node.children.map(withFreshIds) };
}

/** The group's note as a search name: first line, trimmed to fit a picker. */
export function groupSearchName(group: QueryGroup): string {
  const first = (group.note || '').trim().split('\n')[0].trim();
  return first.length > 60 ? `${first.slice(0, 57)}…` : first;
}

/**
 * One group of a query, saved as a search of its own, so other searches can
 * use it through "is in saved search". The group becomes the new search's whole
 * query (NOT and AND/OR included); its note becomes the description. The name
 * is made unique among the existing searches. Placed last in the list.
 */
export function groupAsSavedSearch(
  group: QueryGroup,
  name: string,
  searches: Record<string, SavedSearch>,
  archiveScope?: ArchiveScope,
): SavedSearch {
  const wanted = name.trim() || 'Saved group';
  const taken = new Set(Object.values(searches).map((s) => s.name));
  let unique = wanted;
  for (let n = 2; taken.has(unique); n++) unique = `${wanted} (${n})`;
  const { note, ...rest } = withFreshIds(normalizeQuery(group)) as QueryGroup;
  const order = Object.values(searches).reduce((m, s) => Math.max(m, s.order + 1), 0);
  const description = note?.trim();
  return {
    ...newSavedSearch(unique, rest, order),
    ...(description ? { description } : {}),
    ...(archiveScope ? { archiveScope } : {}),
  };
}

export function sortSavedSearches(searches: Record<string, SavedSearch>): SavedSearch[] {
  return Object.values(searches).sort((a, b) => a.order - b.order || a.createdAt - b.createdAt);
}

/**
 * Renumber `searches` so they sort in the order `orderedIds` lists them.
 *
 * Expressed as "here is the order I want" rather than "here is the new store"
 * on purpose, because a reorder has to survive being replayed. The dashboard
 * applies a reorder to the screen immediately but writes it a moment later
 * (see reorderPreset), and in that gap a store can arrive from storage — a
 * sync, another tab, this machine's own save coming back — carrying the
 * PREVIOUS order. Re-applying the wanted order to whatever store arrives is
 * what stops that from putting the old list back under the cursor.
 *
 * Ids that no longer exist are ignored, and presets missing from `orderedIds`
 * (created elsewhere while the reorder was pending) keep their existing
 * relative order at the end rather than being dropped or shuffled.
 *
 * Only records whose `order` actually changes are rewritten, and only those
 * get a new `updatedAt`: re-stamping an unchanged record would make every
 * replay look like a fresh edit to the cross-machine merge, and two machines
 * replaying at each other is a write-back loop with no fixed point.
 *
 * And as few as possible change: the longest run of searches already in the
 * wanted relative order keeps its numbers, and only the others get new ones,
 * placed between their neighbours (fractions where needed). Dragging one
 * search from 15th to 2nd rewrites that one search, not the 13 it passed —
 * so two machines reordering different searches at once can't overwrite each
 * other's move, since each record is merged on its own. Numbers are renumbered
 * densely only when the gaps get too fine to split.
 */
export function applyPresetOrder(
  searches: Record<string, SavedSearch>,
  orderedIds: string[],
  now = Date.now()
): Record<string, SavedSearch> {
  const seen = new Set<string>();
  const wanted = orderedIds.filter((id) => searches[id] && !seen.has(id) && (seen.add(id), true));
  const rest = sortSavedSearches(searches)
    .filter((p) => !seen.has(p.id))
    .map((p) => p.id);
  const ids = [...wanted, ...rest];
  const orders = minimalOrders(ids.map((id) => searches[id].order)) ?? ids.map((_, i) => i);
  const out: Record<string, SavedSearch> = {};
  let changed = false;
  ids.forEach((id, index) => {
    const p = searches[id];
    if (p.order === orders[index]) { out[id] = p; return; }
    out[id] = { ...p, order: orders[index], updatedAt: now };
    changed = true;
  });
  return changed ? out : searches;
}

/** Smallest gap minimalOrders will split; finer than this and it gives up. */
const MIN_ORDER_GAP = 1e-6;

/**
 * New `order` values for a list that should sort in its given sequence,
 * keeping as many current values as possible: those on the longest strictly
 * increasing run stay, the rest are spread between their kept neighbours.
 * Null when a gap is too fine to split (the caller renumbers densely).
 */
export function minimalOrders(current: number[]): number[] | null {
  const n = current.length;
  // Longest strictly increasing subsequence, O(n log n), with back-links.
  const tails: number[] = [];
  const prev: number[] = new Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
    const v = current[i];
    if (!Number.isFinite(v)) continue;
    let lo = 0, hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (current[tails[mid]] < v) lo = mid + 1; else hi = mid;
    }
    if (lo > 0) prev[i] = tails[lo - 1];
    tails[lo] = i;
  }
  const keep = new Array<boolean>(n).fill(false);
  for (let i = tails.length ? tails[tails.length - 1] : -1; i >= 0; i = prev[i]) keep[i] = true;

  const out = current.slice();
  let i = 0;
  while (i < n) {
    if (keep[i]) { i++; continue; }
    let j = i;
    while (j < n && !keep[j]) j++;
    // Items i..j-1 go strictly between out[i-1] and current[j].
    const count = j - i;
    const lo = i > 0 ? out[i - 1] : undefined;
    const hi = j < n ? current[j] : undefined;
    for (let k = 0; k < count; k++) {
      let v: number;
      if (lo === undefined && hi === undefined) v = k;
      else if (lo === undefined) v = hi! - (count - k);
      else if (hi === undefined) v = lo + k + 1;
      else v = lo + ((hi - lo) * (k + 1)) / (count + 1);
      out[i + k] = v;
    }
    if (lo !== undefined && hi !== undefined && (hi - lo) / (count + 1) < MIN_ORDER_GAP) return null;
    i = j;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Sorting — part of a saved search, so the list, a campaign and an Action all
// have to order contacts the same way.
// ---------------------------------------------------------------------------

export type SortBy = 'recent' | 'lastContacted' | 'lastOpened' | 'dateAdded' | 'lastTagged' | 'tagCount' | 'nextTask' | 'name';

export const SORT_LABELS: Record<string, string> = {
  recent: 'Recent activity',
  lastContacted: 'Last contacted',
  lastOpened: 'Last opened',
  dateAdded: 'Date added',
  lastTagged: 'Last tagged',
  tagCount: 'Number of tags',
  nextTask: 'Next follow-up due',
  name: 'Name',
};

/** "Name, A→Z", "Date added, ascending ↑". */
export function describeSort(sortBy: string, sortDir: 'asc' | 'desc' = 'desc'): string {
  const dir = sortBy === 'name'
    ? (sortDir === 'asc' ? 'A→Z' : 'Z→A')
    : (sortDir === 'asc' ? 'ascending ↑' : 'descending ↓');
  return `${SORT_LABELS[sortBy] || sortBy}, ${dir}`;
}

/** Sorts `list` in place and returns it. */
export function sortContacts(
  list: Conversation[], sortBy: string, sortDir: 'asc' | 'desc', tags: Record<string, Tag>,
): Conversation[] {
  const dir = sortDir === 'asc' ? 1 : -1;
  return list.sort((a, b) => {
    switch (sortBy) {
      case 'lastContacted':
        return dir * ((a.lastContactedAt || 0) - (b.lastContactedAt || 0));
      case 'lastOpened':
        return dir * ((a.lastOpenedAt || 0) - (b.lastOpenedAt || 0));
      case 'dateAdded':
        return dir * ((a.createdAt || 0) - (b.createdAt || 0));
      case 'lastTagged':
        return dir * ((lastTaggedAt(a) || 0) - (lastTaggedAt(b) || 0));
      case 'tagCount':
        // Only tags that still exist — the same count "Number of tags" searches on.
        return dir * (a.tags.filter((id) => tags[id]).length - b.tags.filter((id) => tags[id]).length);
      // Contacts with no dated open task sort after everyone who has one, in
      // either direction — "soonest follow-up" should never open on a page of
      // people who have nothing scheduled.
      case 'nextTask': {
        const an = nextDueAt(a);
        const bn = nextDueAt(b);
        if (an === undefined || bn === undefined) return an === bn ? 0 : an === undefined ? 1 : -1;
        return dir * (an - bn);
      }
      case 'name':
        return dir * (a.participantName || '').localeCompare(b.participantName || '');
      // "Recent activity" means the most recent CONVERSATION, not the most
      // recent edit to the record.
      //
      // This used to sort on `updatedAt`, which is a write stamp: it moves when
      // anything at all is written to a contact. Every bulk action therefore
      // reshuffled the default view — assign a tag to 200 people and all 200
      // jumped to the top, above someone who had actually messaged that
      // morning. The reply check made it impossible to ignore, since a single
      // run can rewrite hundreds of contacts at once.
      //
      // `updatedAt` can't stop moving — it's the key the cross-machine merge
      // resolves records by (see mergeStores), and a change that didn't move it
      // could be reverted by another machine's older copy. So the stamp stays
      // and the SORT changes to the field that already means what this option
      // says. ("Last activity" in advanced search no longer reads `updatedAt`
      // either — see lastActivityAt.)
      case 'recent':
      default:
        return dir * ((a.lastMessageTime || 0) - (b.lastMessageTime || 0));
    }
  });
}
