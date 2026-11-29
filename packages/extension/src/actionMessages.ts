// What an action's past messages say about its next run: who it has already
// messaged and when, and when it last ran on ANY computer.
//
// Run records (AutomationRun) live on one machine. When sending moves to
// another computer, an interval action there looks never-run and fires at once
// — with "everyone who matches, every run", that messages everybody twice. The
// campaigns an action queued sync between machines, so they are the shared
// evidence used here.
//
// Pure module: no chrome, no DOM.

import { campaignWorkspace, type Campaign } from './campaigns';
import { DAILY_MINUTES, type Automation } from './automations';

/** When this action last queued a message in this workspace, from the synced campaigns. */
export function lastQueuedAt(campaigns: Campaign[], workspace: string, automationId: string): number | undefined {
  let last: number | undefined;
  for (const c of campaigns) {
    if (c.automationId !== automationId || campaignWorkspace(c) !== workspace) continue;
    if (last === undefined || c.createdAt > last) last = c.createdAt;
  }
  return last;
}

/** The later of this machine's record of the last run and the newest campaign the action queued anywhere. */
export function lastRunAnywhere(localStartedAt: number | undefined, campaigns: Campaign[], workspace: string, automationId: string): number | undefined {
  const queued = lastQueuedAt(campaigns, workspace, automationId);
  if (localStartedAt === undefined) return queued;
  if (queued === undefined) return localStartedAt;
  return Math.max(localStartedAt, queued);
}

export interface MessageHistory {
  /** Messaged before (sent or still waiting): who "only people it hasn't messaged yet" skips. */
  before: Set<string>;
  /** When each contact was last messaged (or queued) by this action. */
  lastMessaged: Map<string, number>;
}

/**
 * Who this action has messaged. `before` is this machine's record plus every
 * recipient of the action's campaigns on any machine, minus anyone whose send
 * ended in an error (failed, or skipped as unread), who is fair game next run.
 */
export function messageHistory(automationId: string, campaigns: Campaign[], localRecord: string[] = [], workspace?: string): MessageHistory {
  const before = new Set<string>(localRecord);
  const errored = new Set<string>();
  const lastMessaged = new Map<string, number>();
  for (const c of campaigns) {
    if (c.automationId !== automationId) continue;
    const sameWs = workspace === undefined || campaignWorkspace(c) === workspace;
    for (const r of c.recipients) {
      if (r.status === 'error') { errored.add(r.threadId); continue; }
      before.add(r.threadId);
      if (!sameWs) continue;
      const at = r.sentAt ?? c.createdAt;
      if (at > (lastMessaged.get(r.threadId) ?? -Infinity)) lastMessaged.set(r.threadId, at);
    }
  }
  for (const c of campaigns) {
    if (c.automationId !== automationId) continue;
    for (const r of c.recipients) if (r.status !== 'error') errored.delete(r.threadId);
  }
  for (const id of errored) before.delete(id);
  return { before, lastMessaged };
}

/**
 * The order a run considers contacts in. With "everyone who matches, every
 * run", whoever this action messaged longest ago (or never) goes first — the
 * per-run limit otherwise picks the same first matches every time and the rest
 * never hear from it. Otherwise the order is left alone.
 */
export function fairOrder(message: Pick<NonNullable<Automation['message']>, 'oncePerContact'>, ids: string[], lastMessaged: Map<string, number>): string[] {
  if (message.oncePerContact) return ids;
  const rank = (id: string) => lastMessaged.get(id) ?? -Infinity;
  // Stable: ties keep the search's own order.
  return ids.map((id, i) => ({ id, i })).sort((a, b) => rank(a.id) - rank(b.id) || a.i - b.i).map((x) => x.id);
}

/** The action editor's "next run would message N" line (background PREVIEW_ACTION_MESSAGE). */
export interface ActionMessagePreview {
  /** Contacts the saved search and "only run if" match now. */
  matching: number;
  /** Would be messaged by a run now. */
  messaged: number;
  alreadyMessaged: number;
  alreadyQueued: number;
  noChatLink: number;
  /** Past the per-run limit: they wait for later runs. */
  overCap: number;
}

/**
 * Messaging the same people again more often than daily reads as spam, so the
 * editor refuses it. Not a reason to stop an action that already runs that
 * way — whyNotRunnable doesn't use this — only to save one.
 */
export function repeatTooOften(a: Pick<Automation, 'everyMinutes' | 'message'>): string | null {
  const m = a.message;
  if (!m || m.oncePerContact || a.everyMinutes <= 0 || a.everyMinutes >= DAILY_MINUTES) return null;
  if (!m.template.trim() && !m.templateId) return null;
  return 'To message everyone who matches on every run, run it once a day or less often.';
}
