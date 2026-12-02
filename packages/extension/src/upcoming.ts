// "What will go out, and when?" — the actions half of Campaigns → Upcoming.
//
// An action that sends a message on a schedule is a rule: it has no campaign
// until it runs. This works out when that will next be and to whom, so the
// rule can be listed beside the campaigns waiting for their start time.
// Read-only: nothing here runs or changes an action.
//
// Pure module: no chrome, no DOM.

import type { Store } from './storage';
import type { Campaign } from './campaigns';
import { describeQuery } from './search';
import { lastQueuedAt, lastRunAnywhere } from './actionMessages';
import {
  DAILY_MINUTES, calendarDate, latestOccurrence, describeSchedule, matchSavedSearch, contactsPassingCondition,
  hasRunnableSource, whyNotRunnable, readActions, filterIsComplete, actionFilterProblem, savedSearchProblem,
  type Automation, type AutomationRuns, type CalendarRule,
} from './automations';

/** The first date a calendar schedule lands on after `now`. */
function nextOccurrence(rule: CalendarRule, hour: number, now: number): number {
  const today = new Date(now);
  if (rule.every === 'week') {
    const d = new Date(latestOccurrence(rule, hour, now));
    d.setDate(d.getDate() + 7);
    return d.getTime();
  }
  const dates = [0, 1, 2].map((ahead) => {
    // `month` may run past December; the Date constructor carries it.
    const first = rule.every === 'month'
      ? new Date(today.getFullYear(), today.getMonth() + ahead, 1)
      : new Date(today.getFullYear() + ahead, rule.month, 1);
    const y = first.getFullYear();
    const m = first.getMonth();
    return new Date(y, m, calendarDate(rule.on, y, m), hour, 0, 0, 0).getTime();
  });
  return dates.find((t) => t > now) ?? dates[dates.length - 1];
}

/**
 * When a scheduled action will next be due: `now` = due at the next check,
 * null = never (paused, or no schedule). Must agree with isDue — a test holds
 * the two together.
 */
export function nextRunAt(automation: Automation, lastRunAt: number | undefined, now: number): number | null {
  if (!automation.enabled || automation.everyMinutes <= 0) return null;
  if (automation.calendar) {
    const hour = automation.runAtHour ?? 0;
    const latest = latestOccurrence(automation.calendar, hour, now);
    if ((lastRunAt ?? automation.createdAt ?? 0) < latest) return now;
    return nextOccurrence(automation.calendar, hour, now);
  }
  if (automation.everyMinutes === DAILY_MINUTES && automation.runAtHour !== undefined) {
    const at = new Date(now);
    at.setHours(automation.runAtHour, 0, 0, 0);
    if (now < at.getTime()) return at.getTime();
    if (!lastRunAt || lastRunAt < at.getTime()) return now;
    at.setDate(at.getDate() + 1);
    return at.getTime();
  }
  if (!lastRunAt) return now;
  const every = automation.everyMinutes * 60_000;
  // isDue allows a minute early, for a check that fires just ahead of time.
  return now - lastRunAt >= every - 60_000 ? now : lastRunAt + every;
}

export interface UpcomingAction {
  workspace: string;
  /** For the row's label; absent in Personal. */
  workspaceName?: string;
  id: string;
  name: string;
  paused: boolean;
  schedule: string;
  /** Absent = no time to show: paused, blocked, or only another computer knows. */
  nextAt?: number;
  /** Due now: it runs at the next check. */
  due: boolean;
  /** Another computer runs it, so the time is worked out, not read from its run record. */
  estimated: boolean;
  /** Who runs it, in words. */
  runner: string;
  audience: string;
  /** Contacts the source matches right now (saved-search actions only). */
  matching?: number;
  repeat: string;
  /** Why it will not run as it stands. */
  blocker?: string;
}

export interface UpcomingView {
  actions: UpcomingAction[];
  /** Actions that also send when something happens to a contact: no set time. */
  eventSenders: number;
}

export interface UpcomingWorkspace {
  workspace: string;
  workspaceName?: string;
  store: Store;
  /** This person's computers run this action (not another team member's). */
  isMine: (automation: Automation) => boolean;
}

export interface UpcomingInput {
  workspaces: UpcomingWorkspace[];
  /** This computer's run records. */
  runs: AutomationRuns;
  /** This computer is the one that sends, so its schedules run here. */
  isSender: boolean;
  campaigns: Campaign[];
  now: number;
}

const sendsMessage = (a: Automation) => !!a.message && (!!a.message.template.trim() || !!a.message.templateId);

const sendsOnEvents = (a: Automation) =>
  a.tagTriggers.length > 0 || !!a.onMessageSent || !!a.onMessageRead || !!a.onReplied;

function row(a: Automation, ws: UpcomingWorkspace, input: UpcomingInput): UpcomingAction {
  const { store } = ws;
  const { now } = input;
  const mine = ws.isMine(a);
  const here = mine && input.isSender;
  const paused = !a.enabled;

  const search = a.kind === 'search' && a.savedSearchId ? store.savedSearches?.[a.savedSearchId] : undefined;
  const blocker = a.kind === 'search' && a.savedSearchId && !hasRunnableSource(a, store)
    ? 'Its saved search was deleted.'
    : whyNotRunnable(a, store) ?? undefined;

  let nextAt: number | null = null;
  if (!paused && !blocker) {
    // Where it runs, read what the scheduler reads. Elsewhere the newest
    // campaign it queued is the only evidence, and only for my own.
    const last = here ? lastRunAnywhere(input.runs[a.id]?.startedAt, input.campaigns, ws.workspace, a.id) : mine ? lastQueuedAt(input.campaigns, ws.workspace, a.id) : undefined;
    if (here || last !== undefined) nextAt = nextRunAt(a, last, now);
    else if (a.calendar || (a.everyMinutes === DAILY_MINUTES && a.runAtHour !== undefined)) {
      // A date or hour is the same on every computer, so show the next one.
      nextAt = nextRunAt(a, now, now);
    }
  }

  return {
    workspace: ws.workspace,
    ...(ws.workspaceName ? { workspaceName: ws.workspaceName } : {}),
    id: a.id,
    name: a.name || a.button?.label || 'Untitled action',
    paused,
    schedule: describeSchedule(a.everyMinutes, a.runAtHour, a.calendar),
    ...(nextAt !== null ? { nextAt } : {}),
    due: nextAt !== null && nextAt <= now,
    estimated: !here,
    runner: here ? 'this computer' : mine ? 'your sending computer' : a.runOn ? `${a.runOn}’s computer` : 'the team owner’s computer',
    audience: a.kind === 'tagUnread'
      ? 'Unread conversations in Messenger'
      : search
        ? `Saved search “${search.name}”${!a.when ? '' : filterIsComplete(a.when, store) ? `, only if ${describeQuery(a.when, { ...store, now })}` : ', with a filter'}`
        : 'No saved search',
    ...(search && !savedSearchProblem(search, store) && !actionFilterProblem(a, store) ? { matching: contactsPassingCondition(a, matchSavedSearch(search, store, now).map((c) => c.id), store, now).length } : {}),
    repeat: `${a.message!.oncePerContact ? 'Only people it hasn’t messaged yet' : 'Everyone who matches, every run'} · up to ${a.message!.maxPerRun} per run`,
    ...(blocker ? { blocker } : {}),
  };
}

export function upcomingActions(input: UpcomingInput): UpcomingView {
  const actions: UpcomingAction[] = [];
  let eventSenders = 0;
  for (const ws of input.workspaces) {
    for (const a of readActions(ws.store)) {
      if (!sendsMessage(a)) continue;
      if (a.enabled && sendsOnEvents(a)) eventSenders++;
      if (a.everyMinutes > 0) actions.push(row(a, ws, input));
    }
  }
  return { actions, eventSenders };
}
