// Compose → "Repeating": a message set to go out on a schedule is a RULE, so
// Compose saves it as an ordinary action (automations.ts) rather than as a
// campaign. Every repeat then runs on the one action scheduler, and Campaigns
// → Upcoming lists it with the rest.
//
// Pure module: no chrome, no DOM.

import {
  newAction, calendarFor, isCalendarMinutes, DAILY_MINUTES, WEEKLY_MINUTES, DEFAULT_MESSAGE_CAP,
  type Automation, type CalendarRule,
} from './automations';
import type { SendAsMode } from './campaigns';
import { newSavedSearch, type QueryGroup, type SavedSearch } from './search';
import type { Store } from './storage';

/** The composer's repeat settings (part of ComposerDraft). */
export interface RepeatDraft {
  everyMinutes: number;
  calendar?: CalendarRule;
  /** Daily, weekly, monthly and yearly schedules: roughly when, 0–23. */
  runAtHour?: number;
  /** Automation.message.oncePerContact. */
  oncePerContact: boolean;
  maxPerRun: number;
}

/** Starts as the commonest ask: once a week, on today's weekday, around 9 AM, new people only. */
export function defaultRepeat(now = Date.now()): RepeatDraft {
  return {
    everyMinutes: WEEKLY_MINUTES,
    calendar: { every: 'week', weekday: new Date(now).getDay() },
    runAtHour: 9,
    oncePerContact: true,
    maxPerRun: DEFAULT_MESSAGE_CAP,
  };
}

/** Change how often, keeping the day and hour where they still mean something. */
export function withFrequency(r: RepeatDraft, everyMinutes: number): RepeatDraft {
  const timed = everyMinutes === DAILY_MINUTES || isCalendarMinutes(everyMinutes);
  const calendar = calendarFor(everyMinutes, r.calendar);
  const { calendar: _c, runAtHour: _h, ...rest } = r;
  return {
    ...rest,
    everyMinutes,
    ...(calendar ? { calendar } : {}),
    ...(timed && r.runAtHour !== undefined ? { runAtHour: r.runAtHour } : {}),
  };
}

export interface RepeatActionInput {
  name: string;
  savedSearchId: string;
  /** Extra conditions on top of the saved search (Automation.when). */
  when?: QueryGroup;
  repeat: RepeatDraft;
  template: string;
  templateId?: string;
  skipIfUnread: boolean;
  dryRun: boolean;
  sendAs: SendAsMode;
  sendAsPageId?: string;
  /** Team workspaces: whose computer runs it. Set to the person saving. */
  runOn?: string;
  order: number;
  now?: number;
}

/** The action Compose saves for a repeating message. */
export function repeatAction(input: RepeatActionInput): Automation {
  const now = input.now ?? Date.now();
  const r = input.repeat;
  return {
    ...newAction(input.order, now),
    name: input.name,
    kind: 'search',
    savedSearchId: input.savedSearchId,
    ...(input.when ? { when: input.when } : {}),
    enabled: true,
    everyMinutes: r.everyMinutes,
    ...(r.calendar ? { calendar: r.calendar } : {}),
    ...(r.runAtHour !== undefined ? { runAtHour: r.runAtHour } : {}),
    message: {
      template: input.template,
      ...(input.templateId ? { templateId: input.templateId } : {}),
      skipIfUnread: input.skipIfUnread,
      dryRun: input.dryRun,
      oncePerContact: r.oncePerContact,
      maxPerRun: r.maxPerRun,
      sendAs: input.sendAs,
      ...(input.sendAs === 'page' && input.sendAsPageId ? { sendAsPageId: input.sendAsPageId } : {}),
    },
    ...(input.runOn ? { runOn: input.runOn } : {}),
  };
}

/**
 * A tag audience as a saved search, so it can repeat: an action's schedule
 * runs on a saved search. Archived contacts are left out, as the tag audience
 * left them out.
 */
export function tagsAsSearch(tagIds: string[], match: 'any' | 'all', store: Pick<Store, 'tags' | 'savedSearches'>, now = Date.now()): SavedSearch {
  const names = tagIds.map((id) => store.tags[id]?.name || '(deleted tag)');
  const query: QueryGroup = {
    type: 'group', id: `g_${now.toString(36)}`, combinator: 'and',
    children: [{ type: 'condition', id: `c_${now.toString(36)}`, field: 'tags', op: match === 'all' ? 'hasAll' : 'hasAny', values: tagIds }],
  } as QueryGroup;
  const name = `Tagged ${names.join(match === 'all' ? ' and ' : ' or ')}`;
  const taken = new Set(Object.values(store.savedSearches || {}).map((s) => s.name));
  let unique = name;
  for (let n = 2; taken.has(unique); n++) unique = `${name} (${n})`;
  return { ...newSavedSearch(unique, query, Object.keys(store.savedSearches || {}).length), archiveScope: 'active' };
}
