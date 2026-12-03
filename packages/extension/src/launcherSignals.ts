// What the CRM button in Messenger says about the open conversation while the
// panel is closed.
//
// The panel is usually kept shut, so what it knows — an open to-do ("wait,
// they're on vacation"), where the person is in a funnel — was invisible at the
// moment it mattered: while typing to them. These signals put the essentials ON
// the button itself, so they're seen without a click.
//
// Built as a list of signal definitions so a new kind of information is one
// more entry here: the settings card (dashboard) and the button (content.ts)
// both read LAUNCHER_SIGNALS, and each signal's on/off is a synced UI
// preference (uiPrefs.ts) named launcherPrefName(id).
//
// Plain module, no React or DOM: content.ts is built without the React plugin.

import { isInScope } from './archiveScope';
import type { Conversation, Tag, TagGroup } from './storage';
import { openTasksOf, isOverdue, sortTasks, formatDue, type FollowUpTask } from './tasks';
import { funnelsFor, isFunnelHiddenFor } from './funnel';

export type LauncherTone = 'danger' | 'attention' | 'info';

/** One piece of information shown on the button. */
export interface LauncherSignal {
  id: string;
  /** Short — it shares a button with "CRM". */
  text: string;
  tone: LauncherTone;
}

export interface LauncherContext {
  /** The stored contact for the open conversation; null when not saved. */
  conv: Conversation | null;
  now: number;
  tags: Record<string, Tag>;
  tagGroups: Record<string, TagGroup>;
}

export interface LauncherSignalDef {
  id: string;
  /** Settings toggle label. */
  label: string;
  /** Settings help line. */
  description: string;
  defaultOn: boolean;
  compute(ctx: LauncherContext): LauncherSignal | null;
}

/** Longest a free-text signal (a task title, a stage name) gets on the button. */
export const LAUNCHER_TEXT_MAX = 28;

export function clip(s: string, max = LAUNCHER_TEXT_MAX): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1).trimEnd() + '…' : t;
}

function openTasks(ctx: LauncherContext): FollowUpTask[] {
  return ctx.conv && isInScope(ctx.conv) ? sortTasks(openTasksOf(ctx.conv)) : [];
}

export const LAUNCHER_SIGNALS: LauncherSignalDef[] = [
  {
    id: 'overdueTasks',
    label: 'Overdue to-dos',
    description: 'A red count when a to-do for this person is past due.',
    defaultOn: true,
    compute(ctx) {
      const n = openTasks(ctx).filter((t) => isOverdue(t, ctx.now)).length;
      return n ? { id: 'overdueTasks', text: `${n} overdue`, tone: 'danger' } : null;
    },
  },
  {
    id: 'openTasks',
    label: 'Pending to-dos',
    description: 'A count of open to-dos for this person that are not yet overdue.',
    defaultOn: true,
    compute(ctx) {
      const n = openTasks(ctx).filter((t) => !isOverdue(t, ctx.now)).length;
      return n ? { id: 'openTasks', text: `${n} to-do`, tone: 'attention' } : null;
    },
  },
  {
    id: 'nextTask',
    label: 'Next to-do’s title',
    description: 'The title of the most pressing open to-do, shortened to fit.',
    defaultOn: false,
    compute(ctx) {
      const next = openTasks(ctx)[0];
      return next ? { id: 'nextTask', text: clip(next.title), tone: 'info' } : null;
    },
  },
  {
    id: 'funnelStage',
    label: 'Funnel stage',
    description: 'Where this person is in your first funnel shown on their card.',
    defaultOn: false,
    compute(ctx) {
      if (!ctx.conv) return null;
      const conv = ctx.conv;
      const view = funnelsFor(conv, ctx.tags, ctx.tagGroups)
        .find((v) => v.currentIndex >= 0 && !isFunnelHiddenFor(conv, v.group));
      return view ? { id: 'funnelStage', text: clip(view.stages[view.currentIndex].name), tone: 'info' } : null;
    },
  },
];

export const launcherPrefName = (id: string) => `launcher.${id}`;

/** The signals to show, in definition order. `enabled` returns the saved choice or undefined. */
export function launcherSignals(
  ctx: LauncherContext,
  enabled: (id: string) => boolean | undefined,
): LauncherSignal[] {
  const out: LauncherSignal[] = [];
  for (const def of LAUNCHER_SIGNALS) {
    if (!(enabled(def.id) ?? def.defaultOn)) continue;
    const s = def.compute(ctx);
    if (s) out.push(s);
  }
  return out;
}

/**
 * Hover text: every open to-do with its due date, and funnel positions —
 * whatever the toggles say, since hovering is asking for the detail.
 */
export function launcherTooltip(ctx: LauncherContext, productName: string): string {
  const lines = [productName];
  if (!ctx.conv) return lines.join('\n');
  const tasks = openTasks(ctx);
  if (tasks.length) {
    lines.push('', 'To-dos:');
    for (const t of tasks) lines.push(`• ${t.title} — ${formatDue(t, ctx.now)}`);
  }
  const conv = ctx.conv;
  const stages = funnelsFor(conv, ctx.tags, ctx.tagGroups)
    .filter((v) => v.currentIndex >= 0 && !isFunnelHiddenFor(conv, v.group));
  if (stages.length) {
    lines.push('', 'Funnels:');
    for (const v of stages) lines.push(`• ${v.group.name}: ${v.stages[v.currentIndex].name}`);
  }
  return lines.join('\n');
}
