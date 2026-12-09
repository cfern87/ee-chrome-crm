// Failure-streak safeguard for campaigns.
//
// A run of failed sends one after another is the clearest sign something is
// wrong on Facebook's side — the account is being throttled, chats won't load,
// the composer is gone. Ploughing on through the list in that state only adds
// to the pattern Facebook flags, so after FAILURE_STREAK_LIMIT failures in a
// row the campaign pauses itself with a note saying why.
//
// Resuming soon afterwards is allowed but warned against (RESUME_RISK_WINDOW_MS):
// the dashboard shows a prominent account-suspension warning, and the
// background refuses a resume inside that window unless the user has
// acknowledged it. The user can instead pick a date for it to resume on its own
// (Campaign.resumeAt) — never set automatically.
//
// The streak is worked out from the recipients themselves (their sentAt /
// failedAt stamps), not kept as a counter: recipients are merged across
// machines, a counter would not be, and a send outcome written by any machine
// then counts the same everywhere.

import type { Campaign, CampaignRecipient } from './campaigns';

/** Failed sends in a row that pause a campaign. */
export const FAILURE_STREAK_LIMIT = 5;

/** Resuming within this long of an automatic pause carries the warning. */
export const RESUME_RISK_WINDOW_MS = 24 * 60 * 60_000;

export const RESUME_RISK_WARNING =
  'This campaign was paused automatically less than 24 hours ago after repeated failed sends. ' +
  'Turning it back on this soon may risk having your Facebook account suspended.';

type StreakFields = Pick<Campaign, 'recipients' | 'failureStreakFrom'>;

/**
 * Outcomes that say nothing about whether sending works: 'unread' is a skip
 * the user asked for, and 'wrong-sender' already pauses every campaign on its
 * own (and nothing was typed).
 */
function counts(r: CampaignRecipient): boolean {
  return r.errorKind !== 'unread' && r.errorKind !== 'wrong-sender';
}

/**
 * Failed sends since the last successful one, newest backwards. Only outcomes
 * after `failureStreakFrom` count, so resuming starts the count again.
 */
export function consecutiveFailures(c: StreakFields): number {
  const from = c.failureStreakFrom ?? 0;
  const events: { at: number; failed: boolean }[] = [];
  for (const r of c.recipients) {
    if (r.status === 'sent' && typeof r.sentAt === 'number' && r.sentAt > from) events.push({ at: r.sentAt, failed: false });
    else if (r.status === 'error' && typeof r.failedAt === 'number' && r.failedAt > from && counts(r)) events.push({ at: r.failedAt, failed: true });
  }
  events.sort((a, b) => b.at - a.at);
  let n = 0;
  for (const e of events) {
    if (!e.failed) break;
    n++;
  }
  return n;
}

/** Whether a running campaign has failed enough in a row to be paused. */
export function shouldAutoPause(c: StreakFields & Pick<Campaign, 'status'>, limit = FAILURE_STREAK_LIMIT): boolean {
  return c.status === 'running' && consecutiveFailures(c) >= limit;
}

export function autoPauseNote(failures: number, at: number): string {
  const when = new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  return `Paused automatically on ${when} after ${failures} failed sends in a row. Check the failed sends before resuming.`;
}

/**
 * Pause `c` for its failure streak, in place. Returns whether it did. The
 * caller saves.
 */
export function applyAutoPause(c: Campaign, now = Date.now(), limit = FAILURE_STREAK_LIMIT): boolean {
  if (!shouldAutoPause(c, limit)) return false;
  const failures = consecutiveFailures(c);
  c.status = 'paused';
  c.pausedReason = 'failure-streak';
  c.autoPausedAt = now;
  c.autoPauseNote = autoPauseNote(failures, now);
  c.nextSendAt = undefined;
  c.pausedForBatchUntil = undefined;
  // Never set here: auto-resume is the user's choice only.
  c.resumeAt = undefined;
  return true;
}

/** Whether turning `c` on at `now` falls inside the risk window. */
export function resumeIsRisky(c: Pick<Campaign, 'autoPausedAt'>, now = Date.now()): boolean {
  return typeof c.autoPausedAt === 'number' && now - c.autoPausedAt < RESUME_RISK_WINDOW_MS;
}

/** A campaign running again inside the risk window — keeps the warning up. */
export function runningInRiskWindow(c: Pick<Campaign, 'status' | 'autoPausedAt'>, now = Date.now()): boolean {
  return c.status === 'running' && resumeIsRisky(c, now);
}

/**
 * Clear the pause state for a resume, in place. The streak restarts from now,
 * so the failures that caused the pause don't trip it again on the next one.
 * `autoPausedAt` stays: it is what keeps the warning up for the rest of the
 * window.
 */
export function clearAutoPause(c: Campaign, now = Date.now()): void {
  if (c.pausedReason === 'failure-streak') c.pausedReason = undefined;
  c.autoPauseNote = undefined;
  c.resumeAt = undefined;
  c.failureStreakFrom = now;
}

/** Paused campaigns whose chosen auto-resume time has come. */
export function dueToResume(c: Pick<Campaign, 'status' | 'resumeAt'>, now = Date.now()): boolean {
  return c.status === 'paused' && typeof c.resumeAt === 'number' && now >= c.resumeAt;
}
