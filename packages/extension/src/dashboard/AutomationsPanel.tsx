// The Actions destination (route id 'automations'): every saved action, what
// it does, what starts it, when it last ran, and ways to run it from here.
//
// Quick actions and automations were merged into one thing (see the Automation
// type in ../automations.ts). An action is "do THIS to a contact", started by
// any mix of triggers: a button in the Messenger panel and bulk pane, a
// schedule over a saved search or unread conversations, a tag being added or
// removed, an incoming webhook — or by hand here, with "Run now" or "Run on…".
//
// Definitions are saved into store.settings through writeActions (so they sync,
// and so the old quick-action list is emptied once they've moved over); run
// results come from the background, which keeps them per machine.

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Store, SaveResult } from '../storage';
import {
  readActions, writeActions, newAction, hasRunnableSource,
  whyNotRunnable, describeSchedule, describeRun, describeActions, describeTriggers, matchSavedSearch,
  contactsPassingCondition, filterIsComplete, actionFilterProblem, savedSearchProblem,
  AUTOMATION_RUNS_KEY, DEPTH_OPTIONS, SCHEDULE_OPTIONS, MAX_AUTOMATIONS, MESSAGE_CAP_OPTIONS, DEFAULT_MESSAGE_CAP,
  DAILY_MINUTES, formatHour, isCalendarMinutes, calendarFor, MONTH_NAMES, WEEKDAY_NAMES, ordinal,
  type Automation, type AutomationRuns, type AutomationRun, type AutomationMessage, type TagTrigger, type CalendarRule, type MonthDay,
} from '../automations';
import { isDestructive } from '../presets';
import { repeatTooOften, type ActionMessagePreview } from '../actionMessages';
import { savedSearchPart } from '../campaignSource';
import type { CampaignSourcePart } from '../campaigns';
import {
  emptyQuery, newCondition, newGroup, newSavedSearch, normalizeQuery, describeQuery,
  type SavedSearch, type QueryContext, type QueryGroup,
} from '../search';
import { NarrowFilter } from './NarrowFilter';
import { QueryEditor, SavedSearchPreview } from './SearchBuilder';
import { SavedSearchSelect, useOrderedSavedSearches } from './SavedSearchSelect';
import {
  Banner, Button, Card, ColorInput, EmptyState, Input, Select, Stack, Text, Textarea, Toggle,
  Field as FormField, color, radius, space,
} from '../ui/primitives';
import { onColor } from '../ui/contrast';
import { sendBg, formatRelativeTime } from './shared';
import { SendAsPicker, sendAsInvalid } from './SendAsPicker';
import { StepListEditor, RecentCampaignPicker, StepCondition } from './PresetActionsSettings';
import { TagPicker } from './TagPicker';
import { LinkedTemplateSelect } from './MessageTemplates';
import { useWorkspaces } from './TeamSettings';
import { isTeamWorkspace } from '../team';
import { useSyncedPref } from '../ui/prefs';
import { BETA_PREF } from '../tracker';
import { BIRTHDAYS_PREF, BIRTHDAY_FIELD_ID, DEFAULT_BIRTHDAY_HOUR } from '../birthdays';

/** The open team workspace, for "which computer runs this". Null in Personal. */
interface TeamRunCtx { ownerEmail: string; myEmail: string }

function useTeamRunCtx(): TeamRunCtx | null {
  const { view } = useWorkspaces();
  if (!view || !isTeamWorkspace(view.active)) return null;
  const team = view.list.find((w) => w.id === view.active);
  if (!team) return null;
  return { ownerEmail: (team.ownerEmail || '').toLowerCase(), myEmail: view.myEmail || '' };
}

/** Whose computer runs `runOn` on its schedule, in words. */
export function describeRunner(runOn: string | undefined, team: TeamRunCtx): string {
  const runner = runOn || team.ownerEmail;
  if (runner && runner === team.myEmail) return 'your computer';
  if (!runOn) return team.ownerEmail ? `the owner's computer (${team.ownerEmail})` : "the owner's computer";
  return `${runOn}'s computer`;
}

interface RunsResponse { runs: AutomationRuns; runningId: string | null; runningIds?: string[] }

/** Does it delete contacts or send messages? Those take a second click to run. */
function isRisky(a: Automation): boolean {
  const sends = !!a.message && (!!a.message.template.trim() || !!a.message.templateId);
  return sends || isDestructive({ id: a.id, label: '', order: 0, createdAt: 0, steps: a.steps });
}

export function AutomationsPanel({ store, updateStore, onOpenTags, onOpenSearch, openId, onOpened }: {
  store: Store;
  updateStore: (s: Store) => Promise<SaveResult>;
  onOpenTags: () => void;
  /** Show a saved search's contacts in the contact list. */
  onOpenSearch: (search: SavedSearch) => void;
  /** Open this action's editor on arrival (Campaigns → Upcoming's "Edit in Actions"). */
  openId?: string | null;
  /** The editor for `openId` is open (or it no longer exists). */
  onOpened?: () => void;
}) {
  const actions = readActions(store);
  const team = useTeamRunCtx();
  const [runs, setRuns] = useState<AutomationRuns>({});
  const [runningIds, setRunningIds] = useState<string[]>([]);
  // The unread scan borrows the Facebook window, so only one can run at once.
  const [scanRunningId, setScanRunningId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftNew, setDraftNew] = useState<Automation | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [runningOn, setRunningOn] = useState(false);
  // To bring an action's card (where progress shows) into view once started.
  const cardRefs = useRef<Record<string, HTMLDivElement | null>>({});

  const refreshRuns = useCallback(async () => {
    const res = await sendBg<RunsResponse>({ type: 'GET_AUTOMATION_RUNS' });
    if (res?.runs) {
      setRuns(res.runs);
      setScanRunningId(res.runningId);
      setRunningIds(res.runningIds ?? (res.runningId ? [res.runningId] : []));
    }
  }, []);

  // Polled: the job lives in the service worker, which can be restarted at any
  // time, so storage is the only reliable place to read it from.
  const anyRunning = runningIds.length > 0;
  useEffect(() => {
    void refreshRuns();
    const interval = setInterval(refreshRuns, anyRunning ? 1500 : 10_000);
    return () => clearInterval(interval);
  }, [refreshRuns, anyRunning]);

  // Refresh the moment a run record changes — a run started by a tag or an
  // incoming webhook has no click on this page to trigger one.
  useEffect(() => {
    const onChanged = (changes: Record<string, unknown>, area: string) => {
      if (area === 'local' && AUTOMATION_RUNS_KEY in changes) void refreshRuns();
    };
    try { chrome.storage.onChanged.addListener(onChanged); } catch { /* no chrome.storage (tests) */ }
    return () => { try { chrome.storage.onChanged.removeListener(onChanged); } catch { /* ditto */ } };
  }, [refreshRuns]);

  // Arriving to edit one action: open its editor and bring it into view.
  const editorRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!openId) return;
    if (actions.some((a) => a.id === openId)) {
      setDraftNew(null);
      setEditingId(openId);
    }
    onOpened?.();
  }, [openId]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (editingId) editorRef.current?.scrollIntoView?.({ block: 'start' });
  }, [editingId]);

  const persist = async (next: Automation[]) => {
    await updateStore({ ...store, settings: writeActions(store.settings, next) });
  };

  const save = async (a: Automation) => {
    const exists = actions.some((x) => x.id === a.id);
    await persist(exists ? actions.map((x) => (x.id === a.id ? a : x)) : [...actions, a]);
    setEditingId(null);
    setDraftNew(null);
  };

  const remove = async (id: string) => {
    setConfirmDelete(null);
    if (editingId === id) setEditingId(null);
    await persist(actions.filter((a) => a.id !== id));
  };

  // Order is the order buttons appear in, in the Messenger panel and bulk pane.
  const move = async (id: string, delta: number) => {
    const i = actions.findIndex((a) => a.id === id);
    const j = i + delta;
    if (i < 0 || j < 0 || j >= actions.length) return;
    const next = actions.slice();
    [next[i], next[j]] = [next[j], next[i]];
    await persist(next);
  };

  const run = async (id: string, ids?: string[], selection?: CampaignSourcePart) => {
    setError(null);
    const res = await sendBg<{ success: boolean; error?: string }>({
      type: 'RUN_AUTOMATION',
      payload: { automationId: id, ...(ids ? { ids } : {}), ...(selection ? { selection } : {}) },
    });
    if (!res?.success) setError(res?.error || 'Could not start the action.');
    await refreshRuns();
    return !!res?.success;
  };

  // A refused run leaves the picker open, so the choices (and any custom search) aren't lost.
  const runOn = async (id: string, ids: string[], selection: CampaignSourcePart) => {
    if (!await run(id, ids, selection)) return;
    setRunningOn(false);
    cardRefs.current[id]?.scrollIntoView?.({ block: 'nearest' });
  };

  // Set the moment Stop is clicked, so the card answers the click straight away.
  const [stoppingId, setStoppingId] = useState<string | null>(null);
  useEffect(() => {
    if (stoppingId && !runningIds.includes(stoppingId)) setStoppingId(null);
  }, [stoppingId, runningIds]);

  const cancel = async (id: string) => {
    setStoppingId(id);
    await sendBg({ type: 'CANCEL_AUTOMATION' });
    await refreshRuns();
  };

  const startNew = () => {
    setEditingId(null);
    const fresh = newAction(actions.length);
    // In a team, a member's new action runs its schedule on their own computer by default.
    setDraftNew(team && team.myEmail && team.myEmail !== team.ownerEmail ? { ...fresh, runOn: team.myEmail } : fresh);
  };

  return (
    <Stack gap="sm">
      <Card padding="lg">
        <Stack direction="row" gap="md" align="flex-start" justify="space-between" wrap>
          <div style={{ flex: 1, minWidth: 260 }}>
            <Text as="h2" size="strong" weight="bold" style={{ margin: 0 }}>Actions</Text>
            <Text as="p" size="small" tone="muted" leading="relaxed" style={{ margin: `${space.xs}px 0 0` }}>
              Things to do to a contact — tags, funnel stages, fields, follow-ups, a message — and what starts them:
              a button, a schedule, a tag change, a message being sent, or an incoming webhook. Click ▸ on an action
              for its details.
            </Text>
          </div>
          <Stack direction="row" gap="sm" align="center">
            <Button
              variant="secondary"
              onClick={() => setRunningOn((v) => !v)}
              disabled={!actions.length}
              aria-expanded={runningOn}
              title="Choose an action and who to run it on, and run it now"
            >
              Run on…
            </Button>
            <Button variant="primary" onClick={startNew} disabled={!!draftNew || actions.length >= MAX_AUTOMATIONS}>
              New action
            </Button>
          </Stack>
        </Stack>
      </Card>

      {runningOn && actions.length > 0 && (
        <RunOnPanel
          actions={actions}
          store={store}
          runningIds={runningIds}
          editingId={editingId}
          onCancel={() => setRunningOn(false)}
          onRun={runOn}
        />
      )}

      {error && <Banner tone="danger" live>{error}</Banner>}

      {draftNew && (
        <ActionEditor
          initial={draftNew}
          store={store}
          team={team}
          isNew
          onSave={save}
          onCancel={() => setDraftNew(null)}
          onOpenTags={onOpenTags}
          onOpenSearch={onOpenSearch}
        />
      )}

      {actions.length === 0 && !draftNew && (
        <Card>
          <EmptyState
            title="No actions yet"
            hint="For example: a “Qualified” button that adds two tags and moves them to the “Contacted” funnel stage — and also runs whenever someone is tagged “Hot lead”."
            action={<Button variant="primary" onClick={startNew}>New action</Button>}
          />
        </Card>
      )}

      {actions.map((a, i) => (
        editingId === a.id ? (
          <div key={a.id} ref={editorRef}>
            <ActionEditor
              initial={a}
              store={store}
              team={team}
              onSave={save}
              onCancel={() => setEditingId(null)}
              onOpenTags={onOpenTags}
              onOpenSearch={onOpenSearch}
            />
          </div>
        ) : (
          <div key={a.id} ref={(el) => { cardRefs.current[a.id] = el; }}>
            <ActionCard
              action={a}
              store={store}
              team={team}
              run={runs[a.id]}
              isRunning={runningIds.includes(a.id)}
              scanBusy={a.kind === 'tagUnread' && !!scanRunningId}
              confirmingDelete={confirmDelete === a.id}
              first={i === 0}
              last={i === actions.length - 1}
              onRun={() => { void run(a.id); }}
              stopping={stoppingId === a.id}
              onCancel={() => cancel(a.id)}
              onEdit={() => { setDraftNew(null); setEditingId(a.id); }}
              onMove={(d) => move(a.id, d)}
              onOpenSearch={onOpenSearch}
              onToggleEnabled={(enabled) => persist(actions.map((x) => (x.id === a.id ? { ...x, enabled } : x)))}
              onAskDelete={() => setConfirmDelete(a.id)}
              onConfirmDelete={() => remove(a.id)}
              onCancelDelete={() => setConfirmDelete(null)}
            />
          </div>
        )
      ))}
    </Stack>
  );
}

// ---------------------------------------------------------------------------
// One saved action
// ---------------------------------------------------------------------------

function TriggerChip({ children, tone = 'default' }: { children: React.ReactNode; tone?: 'default' | 'muted' }) {
  return (
    <span
      style={{
        display: 'inline-flex', alignItems: 'center', padding: '2px 8px', borderRadius: 10, fontSize: 11, fontWeight: 600,
        whiteSpace: 'nowrap', flex: '0 0 auto',
        background: tone === 'muted' ? color.surface.sunken : color.surface.selected,
        color: tone === 'muted' ? color.text.muted : color.accent.base,
        border: `1px solid ${tone === 'muted' ? color.border.subtle : '#b3d9f2'}`,
      }}
    >
      {children}
    </span>
  );
}

function ActionCard({
  action: a, store, team, run, isRunning, scanBusy, confirmingDelete, stopping: stoppingLocal, first, last,
  onRun, onCancel, onEdit, onMove, onOpenSearch, onToggleEnabled, onAskDelete, onConfirmDelete, onCancelDelete,
}: {
  action: Automation;
  store: Store;
  team: TeamRunCtx | null;
  run?: AutomationRun;
  isRunning: boolean;
  /** Another unread scan holds the Facebook window. */
  scanBusy: boolean;
  confirmingDelete: boolean;
  stopping: boolean;
  first: boolean;
  last: boolean;
  /** Run the scheduled job now, on its own contacts. */
  onRun: () => void;
  onCancel: () => void;
  onEdit: () => void;
  onMove: (delta: number) => void;
  onOpenSearch: (search: SavedSearch) => void;
  onToggleEnabled: (enabled: boolean) => void;
  onAskDelete: () => void;
  onConfirmDelete: () => void;
  onCancelDelete: () => void;
}) {
  const blocked = whyNotRunnable(a, store);
  const interrupted = !!run?.running && !isRunning;
  const scheduled = a.everyMinutes > 0;
  const automatic = scheduled || a.tagTriggers.length > 0 || !!a.onMessageSent || !!a.onMessageRead || !!a.onReplied || !!a.onBirthday;
  const search = scheduled && a.kind === 'search' && a.savedSearchId ? store.savedSearches[a.savedSearchId] : undefined;
  // Not put into words while part of it can't be applied: the words would leave that part out.
  const filterWords = a.when && filterIsComplete(a.when, store) ? describeQuery(a.when, { ...store, now: Date.now() }) : '';
  const stopping = stoppingLocal || !!run?.stopping;
  const shownRun = run && stopping ? { ...run, stopping: true } : run;
  const triggers = describeTriggers(a, store);
  // Collapsed by default: one summary row per action, so a long list fits on
  // screen. The details and the less-used controls (reorder, delete, run the
  // schedule) are one click away, the same ▸/▾ disclosure the delivery logs use.
  const [open, setOpen] = useState(false);
  const name = a.name || a.button?.label || 'Untitled action';
  const lastRun = !isRunning && run
    ? interrupted
      ? `Last run ${formatRelativeTime(run.startedAt)} was interrupted before it finished.`
      : `Last run ${formatRelativeTime(run.finishedAt || run.startedAt)}${run.trigger === 'schedule' ? ' (scheduled)' : run.trigger === 'webhook' ? ' (webhook)' : run.trigger === 'tag' ? ' (tag change)' : run.trigger === 'message' ? ' (message sent)' : run.trigger === 'read' ? ' (message read)' : run.trigger === 'replied' ? ' (they replied)' : run.trigger === 'birthday' ? ' (birthday)' : run.trigger === 'action' ? ' (run by another action)' : ''}: ${describeRun(run)}`
    : null;
  const lastRunBad = !!run && (!!run.error || interrupted);
  const does = describeActions(a, store);
  const oneLine: React.CSSProperties = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 };
  // The button preview already says "it has a button", so its chip is left out of the summary row.
  const rowChips = a.button ? triggers.filter((t) => t !== 'Button') : triggers;
  const MAX_ROW_CHIPS = 2;

  return (
    <Card padding="md">
      <Stack gap="xs">
        {/* Summary row: what it is and what starts it, whether it's on, and Edit. */}
        <Stack direction="row" gap="sm" align="center">
          <button
            onClick={() => setOpen(!open)}
            aria-expanded={open}
            title={open ? 'Hide details' : 'Show details'}
            style={{ all: 'unset', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: space.xs, flex: '0 1 auto', ...oneLine }}
          >
            <span aria-hidden style={{ fontSize: 11, color: color.text.muted, width: 10 }}>{open ? '▾' : '▸'}</span>
            <Text size="body" weight="semibold" style={oneLine}>{name}</Text>
          </button>
          {a.button && (
            <span
              title="How the button looks in Messenger and the contacts screen"
              style={{
                padding: '1px 8px', borderRadius: 6, fontSize: 11, fontWeight: 600, flex: '0 0 auto', maxWidth: 140, ...oneLine,
                background: a.button.color || color.surface.raised,
                color: a.button.color ? onColor(a.button.color) : color.text.primary,
                border: `1px solid ${a.button.color || color.border.control}`,
              }}
            >
              {a.button.label.trim() || a.name || 'Untitled'}
            </span>
          )}
          {!open && (
            <div style={{ display: 'flex', gap: space.xs, flex: '1 1 auto', overflow: 'hidden', minWidth: 0 }}>
              {rowChips.slice(0, MAX_ROW_CHIPS).map((t) => <TriggerChip key={t}>{t}</TriggerChip>)}
              {rowChips.length > MAX_ROW_CHIPS && (
                <span title={rowChips.slice(MAX_ROW_CHIPS).join('\n')}><TriggerChip tone="muted">+{rowChips.length - MAX_ROW_CHIPS}</TriggerChip></span>
              )}
              {!triggers.length && <TriggerChip tone="muted">Only when run from here</TriggerChip>}
            </div>
          )}
          {open && <div style={{ flex: '1 1 auto' }} />}
          {automatic && (
            <Toggle
              label={<span style={{ fontSize: 12 }}>{a.enabled ? 'On' : 'Paused'}</span>}
              labelFirst={false}
              checked={a.enabled}
              title="Automatic: turns the schedule, tag and message triggers on or off. The button and running it from here still work."
              onChange={(e) => onToggleEnabled(e.target.checked)}
            />
          )}
          <Button size="sm" variant="secondary" onClick={onEdit} disabled={isRunning}>Edit</Button>
        </Stack>

        {/* One muted line: what it does, and how the last run went. Full text on hover and when open. */}
        {!open && (
          <Text
            as="div"
            size="small"
            tone={lastRunBad ? 'danger' : 'muted'}
            title={[`Does: ${does}`, filterWords && `Only if: ${filterWords}`, lastRun].filter(Boolean).join('\n')}
            style={{ ...oneLine, paddingLeft: 14 }}
          >
            {does}{lastRun ? ` · ${lastRun}` : ''}
          </Text>
        )}

        {/* Always visible, open or not: things that need attention right now. */}
        {blocked && <Banner tone="warning">{blocked} Edit this action to fix it.</Banner>}

        {isRunning && shownRun && (
          <div role="status" style={{ background: color.surface.selected, borderRadius: radius.sm, padding: `${space.xs}px ${space.md}px` }}>
            <Stack direction="row" gap="sm" align="center" justify="space-between">
              <Text size="small" weight="semibold" tone="accent">
                {describeRun(shownRun)}
                {!stopping && shownRun.phase !== 'saving' && shownRun.unreadFound ? ` · ${shownRun.unreadFound} unread so far` : ''}
              </Text>
              {a.kind === 'tagUnread' && shownRun.phase !== 'saving' && (
                <Button size="sm" variant="link" onClick={onCancel} disabled={stopping}>
                  {stopping ? 'Stopping…' : 'Stop'}
                </Button>
              )}
            </Stack>
          </div>
        )}

        {open && (
          <Stack gap="xs" style={{ paddingLeft: 14, paddingTop: space.xs }}>
            <Stack direction="row" gap="xs" wrap align="center">
              <Text size="small" tone="secondary"><strong>Starts:</strong></Text>
              {triggers.length
                ? triggers.map((t) => <TriggerChip key={t}>{t}</TriggerChip>)
                : <TriggerChip tone="muted">Only when run from here</TriggerChip>}
              {scheduled && team && <Text size="small" tone="muted">· schedule runs on {describeRunner(a.runOn, team)}</Text>}
            </Stack>
            <Text size="small" tone="secondary"><strong>Does:</strong> {does}</Text>
            {filterWords && <Text size="small" tone="secondary"><strong>Only if:</strong> {filterWords}</Text>}
            {search && !savedSearchProblem(search, store) && !actionFilterProblem(a, store) && (
              <Text size="small" tone="muted">
                <MatchCount search={search} when={a.when} store={store} lead="The schedule’s search matches" /> ·{' '}
                <Button size="sm" variant="link" onClick={() => onOpenSearch(narrowedSearch(search, a.when))}>show them</Button>
              </Text>
            )}
            {lastRun && <Text size="small" tone={lastRunBad ? 'danger' : 'muted'}>{lastRun}</Text>}

            <Stack direction="row" gap="sm" align="center" wrap style={{ paddingTop: space.xs }}>
              {scheduled && hasRunnableSource(a, store) && (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => onRun()}
                  disabled={isRunning || scanBusy || !!blocked}
                  title={scanBusy ? 'Another unread scan is using the Facebook window' : 'Run the scheduled job now, on its own contacts'}
                >
                  Run schedule now
                </Button>
              )}
              <Button size="sm" variant="ghost" onClick={() => onMove(-1)} disabled={first} title="Move up (also moves its button)">↑</Button>
              <Button size="sm" variant="ghost" onClick={() => onMove(1)} disabled={last} title="Move down (also moves its button)">↓</Button>
              <div style={{ marginLeft: 'auto', display: 'flex', gap: space.xs }}>
                {confirmingDelete ? (
                  <>
                    <Button size="sm" variant="danger-solid" onClick={onConfirmDelete}>Delete?</Button>
                    <Button size="sm" variant="ghost" onClick={onCancelDelete}>No</Button>
                  </>
                ) : (
                  <Button size="sm" variant="danger" onClick={onAskDelete} disabled={isRunning}>Delete</Button>
                )}
              </div>
            </Stack>
          </Stack>
        )}
      </Stack>
    </Card>
  );
}

/** The list choice that means "build the search here" instead of a saved one. */
const CUSTOM_LIST = '__custom__';

/**
 * What a run on `search` would reach once the action's filter has had its say,
 * as a search of its own to open in Contacts. It gets an id no saved search
 * has, so nothing done there can overwrite the saved one.
 */
function narrowedSearch(search: SavedSearch, when: QueryGroup | undefined): SavedSearch {
  if (!when) return search;
  return {
    ...search,
    id: `narrowed:${search.id}`,
    name: `${search.name} (narrowed)`,
    query: newGroup('and', [normalizeQuery(search.query), when]),
  };
}

/** "Matches 12 contacts right now", or how many of them the action's filter lets through. */
function MatchCount({ search, when, store, lead = 'Matches' }: {
  search: SavedSearch; when: QueryGroup | undefined; store: Store; lead?: string;
}) {
  const ids = matchSavedSearch(search, store).map((c) => c.id);
  if (!when) return <>{lead} <strong>{ids.length}</strong> contact{ids.length === 1 ? '' : 's'} right now</>;
  const passing = contactsPassingCondition({ when }, ids, store).length;
  return <>{lead} <strong>{passing}</strong> of {ids.length} contact{ids.length === 1 ? '' : 's'} right now, after the filter</>;
}

/**
 * "Run on…": pick an action and who to run it on — a saved search, or a search
 * built here for this one run — see how many it matches, and run. Actions that
 * delete or message people need a second click, like their buttons do.
 */
function RunOnPanel({ actions, store, runningIds, editingId, onCancel, onRun }: {
  actions: Automation[];
  store: Store;
  runningIds: string[];
  /** Open in the editor: running it would use the saved version, not what's on screen. */
  editingId: string | null;
  onCancel: () => void;
  onRun: (actionId: string, ids: string[], selection: CampaignSourcePart) => Promise<void>;
}) {
  const unavailable = (a: Automation): string | null =>
    a.id === editingId ? 'being edited'
      : runningIds.includes(a.id) ? 'running now'
        : whyNotRunnable(a, store) ? 'needs fixing' : null;
  // Chosen for you only when there is nothing to choose between.
  const [actionId, setActionId] = useState(() => {
    const ready = actions.filter((a) => !unavailable(a));
    return ready.length === 1 ? ready[0].id : '';
  });
  const action = actions.find((a) => a.id === actionId && !unavailable(a));

  const hasSearches = Object.keys(store.savedSearches).length > 0;
  // Until a list is picked here, it follows the chosen action's own saved search.
  const [pickedList, setPickedList] = useState<string | null>(null);
  const ownList = action?.savedSearchId && store.savedSearches[action.savedSearchId] ? action.savedSearchId : '';
  const listId = pickedList ?? (hasSearches ? ownList : CUSTOM_LIST);
  const custom = listId === CUSTOM_LIST;

  const [query, setQuery] = useState<QueryGroup>(() => ({ ...emptyQuery(), children: [newCondition()] }));
  const complete = useMemo(
    () => filterIsComplete(query, store),
    [query, store.fieldDefs, store.tags, store.tagGroups], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const search = useMemo(
    () => (custom ? (complete ? newSavedSearch('Custom search', query, 0) : undefined) : store.savedSearches[listId]),
    [custom, complete, query, listId, store.savedSearches],
  );
  const searchProblem = search && !custom ? savedSearchProblem(search, store) : null;
  const listed = useMemo(
    () => (search && !searchProblem ? matchSavedSearch(search, store).map((c) => c.id) : []),
    [search, searchProblem, store],
  );
  // The action's own filter applies to this run too, so count who it lets through.
  const ids = useMemo(() => (action ? contactsPassingCondition(action, listed, store) : listed), [action, listed, store]);

  // The confirming click only counts for the action and contacts it was asked about.
  const target = `${actionId}|${ids.join(',')}`;
  const [armedFor, setArmedFor] = useState<string | null>(null);
  const armed = armedFor === target;
  const [starting, setStarting] = useState(false);

  return (
    <Card style={{ border: `1px solid ${color.accent.base}` }}>
      <div role="group" aria-label="Run an action now">
        <Stack gap="sm">
          <Text size="strong" weight="semibold">Run an action now</Text>
          <Stack direction="row" gap="md" wrap align="flex-end">
            <FormField label="Action">
              {(fp) => (
                <Select {...fp} autoFocus value={action ? actionId : ''} onChange={(e) => setActionId(e.target.value)} style={{ width: 260 }}>
                  <option value="" disabled>Choose an action…</option>
                  {actions.map((a) => {
                    const why = unavailable(a);
                    return (
                      <option key={a.id} value={a.id} disabled={!!why}>
                        {a.name || a.button?.label || 'Untitled action'}{why ? ` (${why})` : ''}
                      </option>
                    );
                  })}
                </Select>
              )}
            </FormField>
            <FormField label="On everyone in">
              {(fp) => (
                <SavedSearchSelect
                  {...fp}
                  className="crm-select"
                  savedSearches={store.savedSearches}
                  value={custom || search ? listId : ''}
                  onChange={(e) => setPickedList(e.target.value)}
                  style={{ width: 260 }}
                  before={<option value="" disabled>Choose a saved search…</option>}
                  after={<option value={CUSTOM_LIST}>Custom search…</option>}
                />
              )}
            </FormField>
          </Stack>
          {custom && (
            <>
              <QueryEditor
                query={query}
                onChange={setQuery}
                tags={store.tags}
                tagGroups={store.tagGroups}
                fieldDefs={store.fieldDefs}
                savedSearches={store.savedSearches}
              />
              <Text size="small" tone="muted">
                For this run only — it isn’t saved. Archived contacts are left out. To keep a search, save it in
                Contacts → Advanced search.
              </Text>
            </>
          )}
          {(custom || search) && (
            <Text size="small" tone="muted" role="status">
              {!search ? 'Finish every condition to see who it matches.'
                : searchProblem ? searchProblem
                : ids.length === listed.length ? `${ids.length} contact${ids.length === 1 ? '' : 's'} right now`
                  : `${ids.length} of ${listed.length} contacts right now. The rest don’t pass this action’s filter.`}
            </Text>
          )}
          <Stack direction="row" gap="sm" align="center" wrap>
            <Button
              size="sm"
              variant={armed ? 'danger-solid' : 'primary'}
              disabled={!action || !ids.length || starting}
              onClick={() => {
                if (!action || !search) return;
                if (isRisky(action) && !armed) { setArmedFor(target); return; }
                setStarting(true);
                // The list in words, kept on any campaign the run queues: a
                // one-off search exists nowhere else once this closes.
                const part = savedSearchPart(search, store);
                const selection = custom ? { ...part, title: 'One-off custom search' } : part;
                void onRun(action.id, ids, selection).finally(() => setStarting(false));
              }}
            >
              {!ids.length ? 'Run' : `${armed ? 'Yes, run' : 'Run'} on ${ids.length} contact${ids.length === 1 ? '' : 's'}`}
            </Button>
            <Button size="sm" variant="ghost" onClick={onCancel}>Cancel</Button>
            {armed && action && (
              <Text size="small" tone="danger">
                This action {action.message ? 'sends messages' : 'deletes contacts'} — click again to confirm.
              </Text>
            )}
          </Stack>
        </Stack>
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Create / edit
// ---------------------------------------------------------------------------

function blankMessage(): AutomationMessage {
  return { template: '', skipIfUnread: false, dryRun: false, oncePerContact: true, maxPerRun: DEFAULT_MESSAGE_CAP, sendAs: 'profile' };
}

/** A schedule field with a hint: capped, so the hint wraps under its own control. */
const SCHEDULE_FIELD: React.CSSProperties = { maxWidth: 280 };

/** The first schedule choice that actually runs (SCHEDULE_OPTIONS starts with "only when I run it"). */
const FIRST_SCHEDULE = SCHEDULE_OPTIONS.find((o) => o.minutes > 0)?.minutes ?? 60;

/**
 * Local draft until Save: an action is several settings that only make sense
 * together, so nothing is written field by field.
 */
function ActionEditor({ initial, store, team, isNew, onSave, onCancel, onOpenTags, onOpenSearch }: {
  initial: Automation;
  store: Store;
  team: TeamRunCtx | null;
  isNew?: boolean;
  onSave: (a: Automation) => void;
  onCancel: () => void;
  onOpenTags: () => void;
  onOpenSearch: (search: SavedSearch) => void;
}) {
  const [draft, setDraft] = useState<Automation>(initial);
  const [betaOn] = useSyncedPref<boolean>(BETA_PREF, false);
  const [birthdaysOn] = useSyncedPref<boolean>(BIRTHDAYS_PREF, false);
  // Shown while the beta is on, and always on an action that already uses it.
  const showBirthday = (betaOn && birthdaysOn) || !!draft.onBirthday;
  const set = (patch: Partial<Automation>) => setDraft((d) => ({ ...d, ...patch }));
  const setMessage = (patch: Partial<AutomationMessage>) =>
    setDraft((d) => ({ ...d, message: { ...(d.message || blankMessage()), ...patch } }));

  // In the order the dropdown shows them, so a default pick is its first entry.
  const searches = useOrderedSavedSearches(store.savedSearches);
  const tagList = useMemo(() => Object.values(store.tags).sort((a, b) => a.name.localeCompare(b.name)), [store.tags]);
  const search = draft.kind === 'search' && draft.savedSearchId ? store.savedSearches[draft.savedSearchId] : undefined;
  const [showSearch, setShowSearch] = useState(false);
  const previewCtx: QueryContext = useMemo(
    () => ({ now: Date.now(), tags: store.tags, tagGroups: store.tagGroups, fieldDefs: store.fieldDefs, savedSearches: store.savedSearches }),
    [store.tags, store.tagGroups, store.fieldDefs, store.savedSearches],
  );

  const scheduled = draft.everyMinutes > 0;
  // On a saved-search schedule the filter is edited right under the search it narrows.
  const narrowsSearch = scheduled && draft.kind === 'search';
  const filterReady = filterIsComplete(draft.when, store);
  const searchProblem = search ? savedSearchProblem(search, store) : null;
  const setWhen = (when: QueryGroup | undefined) => setDraft((d) => {
    const { when: _w, ...rest } = d;
    return when ? { ...rest, when } : rest;
  });
  const alsoStartedOtherWays = !!draft.button || draft.tagTriggers.length > 0 || !!draft.onMessageSent || !!draft.onMessageRead || !!draft.onReplied || !!draft.onBirthday;
  // Once a month / year: which day. Narrowed once here so the controls below can use it.
  const cal = draft.calendar;
  const calWeek = cal && cal.every === 'week' ? cal : null;
  const calMonthly = cal && cal.every !== 'week' ? cal : null;
  const calDay = calMonthly && calMonthly.on.kind === 'day' ? calMonthly.on : null;
  const calWeekday = calMonthly && calMonthly.on.kind === 'weekday' ? calMonthly.on : null;
  const setCalendar = (patch: (c: CalendarRule) => CalendarRule) =>
    setDraft((d) => (d.calendar ? { ...d, calendar: patch(d.calendar) } : d));
  const setOn = (on: MonthDay) => setCalendar((c) => (c.every === 'week' ? c : { ...c, on }));
  const name = draft.name.trim() || draft.button?.label.trim() || '';
  const blocked = whyNotRunnable(draft, store) ?? repeatTooOften(draft);
  const preview = useMessagePreview(draft, store);
  const badSendAs = !!draft.message && sendAsInvalid({ sendAs: draft.message.sendAs, sendAsPageId: draft.message.sendAsPageId });
  const canSave = !!name && !blocked && !badSendAs;

  const setTagTrigger = (i: number, patch: Partial<TagTrigger>) =>
    set({ tagTriggers: draft.tagTriggers.map((t, k) => (k === i ? { ...t, ...patch } : t)) });

  return (
    <Card style={{ border: `1px solid ${color.accent.base}` }}>
      <form
        onSubmit={(e) => { e.preventDefault(); if (canSave) onSave({ ...draft, name }); }}
        onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); onCancel(); } }}
      >
        <Stack gap="md">
          <Text size="strong" weight="semibold">{isNew ? 'New action' : 'Edit action'}</Text>

          <FormField label="Name">
            {(fp) => (
              <Input {...fp} autoFocus value={draft.name} maxLength={80} placeholder="e.g. Qualified" onChange={(e) => set({ name: e.target.value })} style={{ maxWidth: 360 }} />
            )}
          </FormField>

          {/* 1. What it does */}
          <Section title="1. What it does to each contact">
            <StepListEditor
              steps={draft.steps}
              store={store}
              onChange={(steps) => set({ steps })}
              title="Steps, in this order — each with an optional “If…”"
              emptyText="No steps yet."
              // The message below is the way to send one. An old quick action
              // with a second "add to campaign" step keeps showing it.
              hideKinds={draft.steps.some((s) => s.kind === 'addToCampaign') ? [] : ['addToCampaign']}
              selfId={draft.id}
              conditionSaveMs={0}
            />
            <Button size="sm" variant="link" onClick={onOpenTags} style={{ alignSelf: 'flex-start' }}>Manage tags</Button>

            <Toggle
              labelFirst={false}
              label="Also send them a message"
              checked={!!draft.message}
              onChange={(e) => set({ message: e.target.checked ? (draft.message || blankMessage()) : undefined })}
            />
            {draft.message && (
              <Stack gap="sm" style={{ paddingLeft: space.md, borderLeft: `2px solid ${color.border.subtle}` }}>
                <LinkedTemplateSelect
                  store={store}
                  templateId={draft.message.templateId}
                  onChange={(t) => setDraft((d) => {
                    const { templateId: _t, ...rest } = d.message || blankMessage();
                    return { ...d, message: t ? { ...rest, templateId: t.id, template: t.body } : rest };
                  })}
                />
                {!draft.message.templateId && (
                  <>
                    <RecentCampaignPicker onPick={(template) => setMessage({ template })} />
                    <FormField label="Message" hint="Queued as a campaign, sent with your usual pacing. {{firstName}} and {{name}} are filled in; {option a|option b} picks one at random per person.">
                      {(fp) => (
                        <Textarea
                          {...fp}
                          rows={4}
                          value={draft.message!.template}
                          onChange={(e) => setMessage({ template: e.target.value })}
                          placeholder="Hi {{firstName}}, just checking in…"
                          style={{ maxWidth: 520 }}
                        />
                      )}
                    </FormField>
                  </>
                )}
                <Stack direction="row" gap="md" wrap align="center">
                  <Toggle
                    labelFirst={false}
                    label="Skip anyone who hasn’t read my last message"
                    checked={draft.message.skipIfUnread}
                    onChange={(e) => setMessage({ skipIfUnread: e.target.checked })}
                  />
                  <Toggle
                    labelFirst={false}
                    label="Dry run (type but don’t send)"
                    checked={draft.message.dryRun}
                    onChange={(e) => setMessage({ dryRun: e.target.checked })}
                  />
                </Stack>
                <SendAsPicker
                  value={{ sendAs: draft.message.sendAs === 'page' ? 'page' : 'profile', sendAsPageId: draft.message.sendAsPageId }}
                  onChange={(v) => setMessage({ sendAs: v.sendAs, sendAsPageId: v.sendAsPageId })}
                />
                <Text size="small" weight="semibold">When it runs by itself or from this page</Text>
                <Stack direction="row" gap="md" wrap align="center">
                  <FormField label="Who gets it each run">
                    {(fp) => (
                      <Select
                        {...fp}
                        value={draft.message!.oncePerContact ? 'new' : 'every'}
                        onChange={(e) => setMessage({ oncePerContact: e.target.value === 'new' })}
                        style={{ width: 320 }}
                      >
                        <option value="new">Only people this action hasn’t messaged yet</option>
                        <option value="every">Everyone who matches, every run</option>
                      </Select>
                    )}
                  </FormField>
                  <FormField label="At most, per run">
                    {(fp) => (
                      <Select {...fp} value={String(draft.message!.maxPerRun)} onChange={(e) => setMessage({ maxPerRun: Number(e.target.value) })} style={{ width: 160 }}>
                        {MESSAGE_CAP_OPTIONS.map((n) => <option key={n} value={n}>{n} contacts</option>)}
                      </Select>
                    )}
                  </FormField>
                </Stack>
                {draft.message.oncePerContact ? (
                  <Text size="small" tone="muted">People who start matching later get it on a later run, once.</Text>
                ) : (
                  <Text size="small" tone="muted">
                    The same people get it again on every run, so run it once a day or less often. When more match than
                    the limit, whoever this action messaged longest ago goes first.
                  </Text>
                )}
                {preview && <MessagePreviewLine preview={preview} cap={draft.message.maxPerRun} />}
                <Text size="small" tone="muted">
                  A button press messages exactly who it was pressed for, after a confirming second click. Runs from a
                  schedule, a tag, a webhook or this page follow the two limits above. Anyone already waiting in a
                  campaign, or without a saved chat link, is always skipped.
                </Text>
              </Stack>
            )}
          </Section>

          {/* 2. What starts it */}
          <Section title="2. What starts it — any combination">
            {/* Button */}
            <Toggle
              labelFirst={false}
              label="A button in Messenger and in the contacts screen’s selection pane"
              checked={!!draft.button}
              onChange={(e) => set({ button: e.target.checked ? (draft.button || { label: '' }) : undefined })}
            />
            {draft.button && (
              <Stack direction="row" gap="sm" wrap align="flex-start" style={{ paddingLeft: space.md, borderLeft: `2px solid ${color.border.subtle}` }}>
                <FormField label="Button text" hint="Keep it short. Empty = the action’s name.">
                  {(fp) => (
                    <Input {...fp} value={draft.button!.label} maxLength={40} placeholder={draft.name || 'Qualified'}
                      onChange={(e) => set({ button: { ...draft.button!, label: e.target.value } })} style={{ width: 200 }} />
                  )}
                </FormField>
                <FormField label="Colour">
                  {(fp) => (
                    <Stack direction="row" gap="xs" align="center">
                      <ColorInput
                        {...fp}
                        label="Button colour"
                        value={draft.button!.color || '#e4e6eb'}
                        onChange={(e) => set({ button: { ...draft.button!, color: (e.target as HTMLInputElement).value } })}
                      />
                      {draft.button!.color && (
                        <Button size="sm" variant="link" onClick={() => {
                          const { color: _c, ...rest } = draft.button!;
                          set({ button: rest });
                        }}>No colour</Button>
                      )}
                    </Stack>
                  )}
                </FormField>
                <FormField label="Tooltip (optional)">
                  {(fp) => (
                    <Input {...fp} value={draft.button!.description || ''} maxLength={160}
                      onChange={(e) => {
                        const { description: _d, ...rest } = draft.button!;
                        set({ button: e.target.value ? { ...rest, description: e.target.value } : rest });
                      }} style={{ width: 280 }} />
                  )}
                </FormField>
              </Stack>
            )}

            {/* Schedule */}
            <Toggle
              labelFirst={false}
              label="On a schedule"
              checked={scheduled}
              onChange={(e) => set(e.target.checked
                ? { everyMinutes: FIRST_SCHEDULE, enabled: true, ...(draft.kind === 'search' && !draft.savedSearchId && searches[0] ? { savedSearchId: searches[0].id } : {}) }
                : { everyMinutes: 0 })}
            />
            {scheduled && (
              <Stack gap="sm" style={{ paddingLeft: space.md, borderLeft: `2px solid ${color.border.subtle}` }}>
                {/* Top-aligned: the labels and controls line up, and hints hang below. */}
                <Stack direction="row" gap="md" wrap align="flex-start">
                  <FormField label="How often" style={SCHEDULE_FIELD} hint="Runs on the computer that sends your campaigns, while its browser is open.">
                    {(fp) => (
                      <Select
                        {...fp}
                        value={String(draft.everyMinutes)}
                        onChange={(e) => {
                          const everyMinutes = Number(e.target.value);
                          // A time of day only means something on a daily, monthly or yearly schedule.
                          // The day of a monthly or yearly one carries over between the two.
                          setDraft((d) => {
                            const { runAtHour: _h, calendar: _c, ...rest } = d;
                            const timed = everyMinutes === DAILY_MINUTES || isCalendarMinutes(everyMinutes);
                            const calendar = calendarFor(everyMinutes, d.calendar);
                            return {
                              ...(timed ? { ...rest, ...(d.runAtHour !== undefined ? { runAtHour: d.runAtHour } : {}) } : rest),
                              everyMinutes,
                              ...(calendar ? { calendar } : {}),
                            };
                          });
                        }}
                        style={{ width: 200 }}
                      >
                        {!SCHEDULE_OPTIONS.some((o) => o.minutes === draft.everyMinutes) && (
                          <option value={draft.everyMinutes}>{describeSchedule(draft.everyMinutes)}</option>
                        )}
                        {SCHEDULE_OPTIONS.filter((o) => o.minutes > 0).map((o) => <option key={o.minutes} value={o.minutes}>{o.label}</option>)}
                      </Select>
                    )}
                  </FormField>
                  {calWeek && (
                    <FormField label="On">
                      {(fp) => (
                        <Select {...fp} value={String(calWeek.weekday)} onChange={(e) => setCalendar(() => ({ every: 'week', weekday: Number(e.target.value) }))} style={{ width: 160 }}>
                          {[1, 2, 3, 4, 5, 6, 0].map((w) => <option key={w} value={w}>{WEEKDAY_NAMES[w]}</option>)}
                        </Select>
                      )}
                    </FormField>
                  )}
                  {calMonthly && (
                    <Stack direction="row" gap="md" wrap align="flex-start">
                      {calMonthly.every === 'year' && (
                        <FormField label="Month">
                          {(fp) => (
                            <Select
                              {...fp}
                              value={String(calMonthly.month)}
                              onChange={(e) => setCalendar((c) => (c.every === 'year' ? { ...c, month: Number(e.target.value) } : c))}
                              style={{ width: 160 }}
                            >
                              {MONTH_NAMES.map((m, i) => <option key={m} value={i}>{m}</option>)}
                            </Select>
                          )}
                        </FormField>
                      )}
                      <FormField label="Falls on">
                        {(fp) => (
                          <Select
                            {...fp}
                            value={calMonthly.on.kind}
                            onChange={(e) => setOn(e.target.value === 'weekday' ? { kind: 'weekday', nth: 1, weekday: 1 } : { kind: 'day', day: 1 })}
                            style={{ width: 240 }}
                          >
                            <option value="day">A date</option>
                            <option value="weekday">A weekday, e.g. the first Monday</option>
                          </Select>
                        )}
                      </FormField>
                      {calDay && (
                        <FormField label="Day" style={SCHEDULE_FIELD} hint="A date the month doesn't have (the 31st in April) runs on its last day.">
                          {(fp) => (
                            <Select {...fp} value={String(calDay.day)} onChange={(e) => setOn({ kind: 'day', day: Number(e.target.value) })} style={{ width: 160 }}>
                              {Array.from({ length: 31 }, (_, i) => i + 1).map((n) => <option key={n} value={n}>{ordinal(n)}</option>)}
                              <option value={-1}>Last day</option>
                            </Select>
                          )}
                        </FormField>
                      )}
                      {calWeekday && (
                        <>
                          <FormField label="Which">
                            {(fp) => (
                              <Select {...fp} value={String(calWeekday.nth)} onChange={(e) => setOn({ kind: 'weekday', nth: Number(e.target.value), weekday: calWeekday.weekday })} style={{ width: 120 }}>
                                <option value={1}>First</option>
                                <option value={2}>Second</option>
                                <option value={3}>Third</option>
                                <option value={4}>Fourth</option>
                                <option value={-1}>Last</option>
                              </Select>
                            )}
                          </FormField>
                          <FormField label="Weekday">
                            {(fp) => (
                              <Select {...fp} value={String(calWeekday.weekday)} onChange={(e) => setOn({ kind: 'weekday', nth: calWeekday.nth, weekday: Number(e.target.value) })} style={{ width: 160 }}>
                                {[1, 2, 3, 4, 5, 6, 0].map((w) => <option key={w} value={w}>{WEEKDAY_NAMES[w]}</option>)}
                              </Select>
                            )}
                          </FormField>
                        </>
                      )}
                    </Stack>
                  )}
                  {(draft.everyMinutes === DAILY_MINUTES || cal) && (
                    <FormField
                      label="At about"
                      style={SCHEDULE_FIELD}
                      hint="Approximate: it runs at the first check after this time (checks are every 5 minutes), and only while the sending computer is on with its browser open — if it isn't, it runs when it next is that day."
                    >
                      {(fp) => (
                        <Select
                          {...fp}
                          value={draft.runAtHour === undefined ? '' : String(draft.runAtHour)}
                          onChange={(e) => {
                            const v = e.target.value;
                            setDraft((d) => {
                              const { runAtHour: _h, ...rest } = d;
                              return v === '' ? rest : { ...rest, runAtHour: Number(v) };
                            });
                          }}
                          style={{ width: 160 }}
                        >
                          <option value="">Any time</option>
                          {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{formatHour(h)}</option>)}
                        </Select>
                      )}
                    </FormField>
                  )}
                  <FormField label="On">
                    {(fp) => (
                      <Select
                        {...fp}
                        value={draft.kind}
                        onChange={(e) => {
                          const kind = e.target.value as Automation['kind'];
                          set(kind === 'search' ? { kind, savedSearchId: draft.savedSearchId || searches[0]?.id } : { kind });
                        }}
                        style={{ width: 240 }}
                      >
                        <option value="search">Everyone in a saved search</option>
                        <option value="tagUnread">Unread conversations in Messenger</option>
                      </Select>
                    )}
                  </FormField>
                  {draft.kind === 'search' && (
                    <FormField label="Saved search" style={SCHEDULE_FIELD} hint="Re-run every time, so who it acts on changes as people start or stop matching.">
                      {(fp) => (
                        <SavedSearchSelect
                          {...fp}
                          className="crm-select"
                          savedSearches={store.savedSearches}
                          value={draft.savedSearchId || ''}
                          onChange={(e) => set({ savedSearchId: e.target.value || undefined })}
                          style={{ width: 240 }}
                          before={!search && <option value="">Choose a saved search…</option>}
                        />
                      )}
                    </FormField>
                  )}
                  {draft.kind === 'tagUnread' && (
                    <FormField label="Look through">
                      {(fp) => (
                        <Select {...fp} value={String(draft.depth)} onChange={(e) => set({ depth: Number(e.target.value) })} style={{ width: 240 }}>
                          {DEPTH_OPTIONS.map((n) => <option key={n} value={n}>The {n} most recent conversations</option>)}
                        </Select>
                      )}
                    </FormField>
                  )}
                </Stack>
                {draft.kind === 'search' && searches.length === 0 && (
                  <Banner tone="info">
                    You don’t have any saved searches yet. In Contacts, open Advanced search, build the search and
                    “Save current” — then pick it here.
                  </Banner>
                )}
                {draft.kind === 'search' && (search || draft.when) && (
                  <NarrowFilter
                    when={draft.when}
                    store={store}
                    onChange={setWhen}
                    hint={alsoStartedOtherWays ? 'It also applies to this action’s button and other triggers.' : undefined}
                  />
                )}
                {search && (
                  <Text size="small" tone="muted" role="status">
                    {searchProblem ? searchProblem : filterReady ? (
                      <>
                        <MatchCount search={search} when={draft.when} store={store} /> ·{' '}
                        <Button size="sm" variant="link" onClick={() => onOpenSearch(narrowedSearch(search, draft.when))}>show them</Button>
                      </>
                    ) : 'Finish every condition in the filter to see who passes it'}
                    {' · '}
                    <Button size="sm" variant="link" aria-expanded={showSearch} onClick={() => setShowSearch((v) => !v)}>
                      {showSearch ? 'hide search' : 'preview search'}
                    </Button>
                  </Text>
                )}
                {search && showSearch && <SavedSearchPreview search={search} ctx={previewCtx} />}
                {draft.kind === 'tagUnread' && (
                  <>
                    <FormField
                      label="Act on"
                      hint={draft.createContacts
                        ? 'Anyone with an unread conversation who isn’t a contact yet is added first, then gets the steps.'
                        : 'Unread conversations with people who aren’t contacts are left alone.'}
                    >
                      {(fp) => (
                        <Select {...fp} value={draft.createContacts ? 'create' : 'existing'} onChange={(e) => set({ createContacts: e.target.value === 'create' })} style={{ width: 340 }}>
                          <option value="existing">Only contacts already in the CRM</option>
                          <option value="create">Contacts in the CRM, and add anyone who isn’t</option>
                        </Select>
                      )}
                    </FormField>
                    <Text size="small" tone="muted">
                      Reads the conversation list in a background Facebook window and never opens a conversation, so
                      nothing gets marked as read.
                    </Text>
                  </>
                )}
                {team && (
                  <FormField
                    label="Schedule runs on"
                    hint="In a team workspace one member's computer runs the schedule for everyone; messages go out from their Facebook account."
                  >
                    {(fp) => (
                      <Select
                        {...fp}
                        value={draft.runOn || ''}
                        onChange={(e) => {
                          const v = e.target.value;
                          setDraft((d) => {
                            const { runOn: _old, ...rest } = d;
                            return v ? { ...rest, runOn: v } : rest;
                          });
                        }}
                        style={{ width: 320 }}
                      >
                        <option value="">{describeRunner(undefined, team).replace(/^./, (c) => c.toUpperCase())}</option>
                        {team.myEmail && team.myEmail !== team.ownerEmail && <option value={team.myEmail}>My computer ({team.myEmail})</option>}
                        {draft.runOn && draft.runOn !== team.myEmail && draft.runOn !== team.ownerEmail && (
                          <option value={draft.runOn}>{draft.runOn}'s computer</option>
                        )}
                      </Select>
                    )}
                  </FormField>
                )}
              </Stack>
            )}

            {/* Tag triggers */}
            <Toggle
              labelFirst={false}
              label="When a tag is added to or removed from a contact"
              checked={draft.tagTriggers.length > 0}
              disabled={!tagList.length}
              onChange={(e) => set({ tagTriggers: e.target.checked ? [{ tagId: tagList[0]?.id || '', on: 'added' }] : [], ...(e.target.checked ? { enabled: true } : {}) })}
            />
            {draft.tagTriggers.length > 0 && (
              <Stack gap="xs" style={{ paddingLeft: space.md, borderLeft: `2px solid ${color.border.subtle}` }}>
                {draft.tagTriggers.map((t, i) => (
                  <Stack key={i} direction="row" gap="xs" align="center" wrap>
                    <Text size="small">When</Text>
                    <TagPicker
                      mode="single"
                      label="Trigger tag"
                      placeholder="Choose a tag…"
                      tags={store.tags}
                      groups={store.tagGroups}
                      selected={store.tags[t.tagId] ? [t.tagId] : []}
                      onChange={([tagId]) => { if (tagId) setTagTrigger(i, { tagId }); }}
                      style={{ width: 200 }}
                    />
                    <Text size="small">is</Text>
                    <Select value={t.on} onChange={(e) => setTagTrigger(i, { on: e.target.value === 'removed' ? 'removed' : 'added' })} style={{ width: 180 }} aria-label="Added or removed">
                      <option value="added">added to a contact</option>
                      <option value="removed">removed from a contact</option>
                    </Select>
                    <Button size="sm" variant="ghost" title="Remove this trigger" onClick={() => set({ tagTriggers: draft.tagTriggers.filter((_, k) => k !== i) })}>✕</Button>
                  </Stack>
                ))}
                <Button
                  size="sm"
                  variant="link"
                  style={{ alignSelf: 'flex-start' }}
                  onClick={() => set({ tagTriggers: [...draft.tagTriggers, { tagId: tagList[0]?.id || '', on: 'added' }] })}
                >
                  + Another tag
                </Button>
                <Text size="small" tone="muted">
                  Runs on that one contact straight away, wherever the tag changed on this computer — Messenger, the
                  dashboard, a button, or another action (up to 3 actions deep, so they can’t loop forever).
                </Text>
              </Stack>
            )}

            {/* Message sent */}
            <Toggle
              labelFirst={false}
              label="When a message is sent to a contact"
              checked={!!draft.onMessageSent}
              onChange={(e) => {
                const { onMessageSent: _m, onMessageSentManualOnly: _o, ...rest } = draft;
                setDraft(e.target.checked ? { ...rest, onMessageSent: true, enabled: true } : rest);
              }}
            />
            {draft.onMessageSent && (
              <Stack gap="xs" style={{ paddingLeft: space.md, borderLeft: `2px solid ${color.border.subtle}` }}>
                <Toggle
                  labelFirst={false}
                  label="For manual messages only"
                  checked={!!draft.onMessageSentManualOnly}
                  onChange={(e) => {
                    const { onMessageSentManualOnly: _o, ...rest } = draft;
                    setDraft(e.target.checked ? { ...rest, onMessageSentManualOnly: true } : rest);
                  }}
                />
                <Text size="small" tone="muted">
                  {draft.onMessageSentManualOnly
                    ? <>Runs on that contact each time you type and send a message to them in Messenger yourself.
                      Messages the send queue delivers — campaigns, actions’ messages, button presses — don’t count.
                      Fires on the computer you sent it from.</>
                    : <>Runs on that contact each time a message goes to them: one you type and send in Messenger yourself, or
                      one the send queue confirms (any campaign, any action’s message, a button press). Dry runs don’t count,
                      and neither does this action’s own message. Fires on the computer that sent it.</>}
                </Text>
              </Stack>
            )}

            {/* Message read */}
            <Toggle
              labelFirst={false}
              label="When a contact reads your last message"
              checked={!!draft.onMessageRead}
              onChange={(e) => {
                const { onMessageRead: _r, ...rest } = draft;
                setDraft(e.target.checked ? { ...rest, onMessageRead: true, enabled: true } : rest);
              }}
            />
            {draft.onMessageRead && (
              <Text size="small" tone="muted" style={{ paddingLeft: space.md, borderLeft: `2px solid ${color.border.subtle}` }}>
                Runs when the CRM sees your last message change from unread to read — which happens when that
                conversation is on screen in Messenger (Facebook only shows read receipts inside an open chat). A thread
                already read the first time it’s seen doesn’t count, since there’s no telling when they read it.
              </Text>
            )}

            {/* Replied */}
            <Toggle
              labelFirst={false}
              label="When a contact replies"
              checked={!!draft.onReplied}
              onChange={(e) => {
                const { onReplied: _y, ...rest } = draft;
                setDraft(e.target.checked ? { ...rest, onReplied: true, enabled: true } : rest);
              }}
            />
            {draft.onReplied && (
              <Text size="small" tone="muted" style={{ paddingLeft: space.md, borderLeft: `2px solid ${color.border.subtle}` }}>
                Runs when the CRM sees a reply from someone it knew was waiting on them (your last message to them was
                unread or read) — in an open chat, or as an unread conversation in Messenger’s list, which needs nothing
                opened. Uses the same reply detection as “Check for replies”. A conversation first seen with a reply
                already in it doesn’t count.
              </Text>
            )}

            {/* Birthday (beta) */}
            {showBirthday && (
              <Toggle
                labelFirst={false}
                label="On a contact’s birthday (beta)"
                checked={!!draft.onBirthday}
                onChange={(e) => {
                  const { onBirthday: _b, birthdayHour: _bh, ...rest } = draft;
                  setDraft(e.target.checked ? { ...rest, onBirthday: true, enabled: true } : rest);
                }}
              />
            )}
            {draft.onBirthday && (
              <Stack gap="xs" style={{ paddingLeft: space.md, borderLeft: `2px solid ${color.border.subtle}` }}>
                <Select
                  aria-label="Birthday trigger time"
                  value={String(draft.birthdayHour ?? DEFAULT_BIRTHDAY_HOUR)}
                  onChange={(e) => set({ birthdayHour: Number(e.target.value) })}
                  style={{ width: 160 }}
                >
                  {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{formatHour(h)}</option>)}
                </Select>
                <Text size="small" tone="muted">
                  Runs once a year on each contact whose Birthday field is today, at the first check after this time,
                  on the computer that sends. Birthdays come from the Birthdays scan (Beta → Birthdays) or are typed in.
                  “Once per contact” on the message means once a year here. Feb 29 birthdays run on Feb 28 in other years.
                  {!store.fieldDefs[BIRTHDAY_FIELD_ID] && ' This workspace has no Birthday field yet — turn Birthdays on under Beta → Birthdays.'}
                </Text>
              </Stack>
            )}

            <Text size="small" tone="muted">
              Every action can also be run from this page (“Run on…”), by an incoming webhook (Settings → Incoming
              webhooks), and by another action’s “Run another action” step.
            </Text>
          </Section>

          {/* 3. Conditions */}
          <Section title="3. Only run if… (optional)">
            {narrowsSearch ? (
              <Text size="small" tone="muted">
                Set with “Further narrow these results”, under the saved search in section 2.
              </Text>
            ) : draft.when ? (
              <StepCondition
                key={draft.when.id}
                when={draft.when}
                store={store}
                title="Only contacts where"
                hint="checked whatever starts it, against the contact as they are when it runs. Everyone else is skipped, message included."
                saveDelayMs={0}
                onChange={setWhen}
                onRemove={() => setWhen(undefined)}
              />
            ) : (
              <Stack direction="row" gap="sm" align="center" wrap>
                <Button size="sm" variant="secondary" onClick={() => set({ when: { ...emptyQuery(), children: [newCondition()] } })}>
                  Add a condition
                </Button>
                <Text size="small" tone="muted">
                  e.g. only contacts tagged Lead, or not contacted in 7 days. Each action above can also have its own “If…”.
                </Text>
              </Stack>
            )}
          </Section>

          <Stack direction="row" gap="sm" align="center">
            <Button type="submit" variant="primary" disabled={!canSave}>{isNew ? 'Save action' : 'Save changes'}</Button>
            <Button variant="ghost" onClick={onCancel}>Cancel</Button>
            {!canSave && <Text size="small" tone="muted">{!name ? 'Give it a name.' : blocked || 'Choose which Page to send as.'}</Text>}
          </Stack>
        </Stack>
      </form>
    </Card>
  );
}

/**
 * Who a run of the action as it stands in the editor would message right now,
 * worked out by the background exactly as a run would. Saved-search actions
 * with a message only.
 */
function useMessagePreview(draft: Automation, store: Store): ActionMessagePreview | null {
  const [preview, setPreview] = useState<ActionMessagePreview | null>(null);
  // No numbers on a half-built filter: they would count the people it is meant to leave out.
  const source = draft.kind === 'search' && draft.savedSearchId ? store.savedSearches[draft.savedSearchId] : undefined;
  const applies = !!draft.message && !!source && !savedSearchProblem(source, store) && !actionFilterProblem(draft, store);
  const key = applies ? JSON.stringify([draft.id, draft.savedSearchId, draft.when, draft.message!.oncePerContact, draft.message!.maxPerRun]) : '';
  useEffect(() => {
    if (!key) { setPreview(null); return; }
    let live = true;
    const timer = setTimeout(() => {
      void sendBg<ActionMessagePreview | null>({ type: 'PREVIEW_ACTION_MESSAGE', payload: { automation: draft, workspace: store.workspace || 'personal' } })
        .then((res) => { if (live) setPreview(res && typeof res.messaged === 'number' ? res : null); });
    }, 300);
    return () => { live = false; clearTimeout(timer); };
  }, [key, store]); // eslint-disable-line react-hooks/exhaustive-deps
  return preview;
}

function MessagePreviewLine({ preview: p, cap }: { preview: ActionMessagePreview; cap: number }) {
  const skipped = [
    p.alreadyMessaged ? `${p.alreadyMessaged} already messaged` : '',
    p.alreadyQueued ? `${p.alreadyQueued} already waiting to be sent` : '',
    p.noChatLink ? `${p.noChatLink} without a chat link` : '',
  ].filter(Boolean);
  return (
    <Text size="small" role="status">
      <strong>{p.matching}</strong> match now · a run now would message <strong>{p.messaged}</strong>
      {p.overCap > 0 && <> · {p.overCap} more wait for later runs (limit {cap})</>}
      {skipped.length > 0 && <> · skipped: {skipped.join(', ')}</>}
    </Text>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: space.sm, paddingTop: space.sm, borderTop: `1px solid ${color.border.subtle}` }}>
      <Text as="div" size="small" weight="semibold">{title}</Text>
      {children}
    </div>
  );
}
