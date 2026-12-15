// The contact activity log as plain text, for the Messenger panel.
//
// The dashboard details pane renders history with React (ContactDetail.tsx);
// the panel is built from HTML strings in the content script, so it needs the
// same wording without React. Kept pure — no DOM, no chrome — so it is tested
// directly. See history.ts for what each op means and how it is stored.
//
// "Last CRM change" is the question the panel answers at a glance: when did
// anyone (you, a teammate, an automation) last change this contact's CRM
// record. Messages are left out of it on purpose — "Last contacted" already
// says when one went out, and the point of this line is the record itself.

import {
  displayHistory, groupHistory, messageFromArg, actorEmail,
  type AutomationRunInfo, type HistoryEvent, type HistoryItem,
} from './history';
import type { Conversation, Store } from './storage';

/** Ops that are a change to the contact's CRM record (not a message, not a webhook call). */
const EDIT_OPS = new Set<HistoryEvent['op']>(['c', '+', '-', 'f', 'n', 'r', 'u', 'k', 't', 'a']);

type Names = Pick<Store, 'tags' | 'fieldDefs' | 'settings'>;

/** The newest change to the contact's record, or null when nothing is known. */
export function lastCrmChange(conv: Conversation, encoded: string | undefined): HistoryEvent | null {
  for (const e of displayHistory(conv, encoded)) if (EDIT_OPS.has(e.op)) return e;
  return null;
}

/** One line for one event, in the details pane's words. Names are resolved now, so a rename shows. */
export function describeHistoryText(e: HistoryEvent, store: Names): string {
  switch (e.op) {
    case 'c': return 'Added to CRM';
    case '+':
    case '-': {
      const tag = e.arg ? store.tags[e.arg] : undefined;
      return `${e.op === '+' ? 'Tag added' : 'Tag removed'}: ${tag ? tag.name : 'a deleted tag'}`;
    }
    case 'f': return `Field changed: ${(e.arg && store.fieldDefs[e.arg]?.name) || 'a deleted field'}`;
    case 'n': return 'Name changed';
    case 'r': return 'Archived';
    case 'u': return 'Unarchived';
    case 'k':
    case 't': {
      const title = decoded(e.arg);
      return `${e.op === 'k' ? 'Follow-up added' : 'Follow-up done'}${title ? `: ${title}` : ''}`;
    }
    case 'm':
    case 'q': {
      const msg = messageFromArg(e.arg);
      const verb = e.op === 'q' ? 'Message queued' : 'Message sent';
      if (!msg) return verb;
      return `${verb}${msg.dryRun ? ' (dry run — not sent)' : ''}: “${preview(msg.text)}”`;
    }
    case 'w': return `Sent to webhook${e.arg ? ` (HTTP ${e.arg})` : ''}`;
    case 'x': return `Webhook failed${e.arg ? `: ${e.arg}` : ''}`;
    case 'a': return 'An automation ran';
    default: return '';
  }
}

/** "Automation “Follow up” ran (tag change)". */
export function describeRunText(run: AutomationRunInfo, automationNames: Map<string, string>): string {
  const name = automationNames.get(run.automationId);
  const how = run.trigger === 'webhook'
    ? `incoming webhook${run.source ? `: ${run.source}` : ''}`
    : run.trigger === 'tag' ? (run.source ? `tag ${run.source}` : 'tag change')
    : run.trigger === 'message' ? 'message sent'
    : run.trigger === 'read' ? 'message read'
    : run.trigger === 'replied' ? 'they replied'
    : run.trigger === 'action' ? (run.source ? `run by ${run.source}` : 'run by another action')
    : run.trigger === 'schedule' ? 'on its schedule'
    : run.trigger === 'manual' ? 'run by hand'
    : 'triggered';
  return `${name ? `Automation “${name}”` : 'A deleted automation'} ran (${how})${run.failed ? ' — stopped with an error' : ''}`;
}

/** " · by sam@acme.com" for an event a team member made, else ''. */
export function byText(e: HistoryEvent, store: Names): string {
  if (!e.by) return '';
  return ` · by ${actorEmail(store.settings as Record<string, unknown>, e.by) || 'a team member'}`;
}

/** The single-line summary for any event, runs included. */
export function summarizeEvent(e: HistoryEvent, store: Names, automationNames: Map<string, string>, run?: AutomationRunInfo | null): string {
  return (run ? describeRunText(run, automationNames) : describeHistoryText(e, store)) + byText(e, store);
}

/** The panel's log: what the details pane lists (runs grouped with their changes), newest first. */
export function panelHistoryItems(conv: Conversation, encoded: string | undefined): HistoryItem[] {
  return groupHistory(displayHistory(conv, encoded));
}

/**
 * A stamp that stays true however long the panel sits open: "Today 3:42 PM",
 * "Yesterday 9:05 AM", "Dec 3, 3:42 PM", or with the year when it isn't this one.
 * A relative "5m ago" drawn once is wrong an hour later if nothing redraws it.
 */
export function formatStamp(at: number, now = Date.now()): string {
  const d = new Date(at);
  const time = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const today = new Date(now);
  const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  if (sameDay(d, today)) return `Today ${time}`;
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (sameDay(d, yesterday)) return `Yesterday ${time}`;
  const date = d.toLocaleDateString(undefined, d.getFullYear() === today.getFullYear()
    ? { month: 'short', day: 'numeric' }
    : { month: 'short', day: 'numeric', year: 'numeric' });
  return `${date}, ${time}`;
}

function decoded(arg: string | undefined): string {
  if (!arg) return '';
  try { return decodeURIComponent(arg); } catch { return arg; }
}

function preview(text: string, max = 80): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}
