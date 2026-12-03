// Per-computer approval for team behaviour a teammate changed.
//
// In a team workspace every member can edit everything, including things that
// ACT from your computer: outgoing webhooks (they post your contact changes),
// automations and presets that message people from your Facebook account or
// post to a URL, and the incoming-webhook switches. Before this, a teammate
// could add a webhook to their own server, or an automation that "runs on" the
// owner's computer and messages every contact from the owner's account, and
// every other member's machine would just do it. Security review A1 / C1 / C7.
//
// The rule: anything of that kind that ARRIVES BY A TEAM PULL (new, or changed
// in a way that matters) is held on this computer until someone here approves
// it. Edits made on this computer never arrive by a pull, so they're never
// held; and editing a held item here counts as looking at it, because its
// fingerprint no longer matches the held one.
//
// State is per computer (chrome.storage.local, never synced), keyed by
// workspace. Pure apart from the small storage wrappers at the bottom.

import type { Store } from './storage';
import { readWebhooks, type WebhookConfig } from './webhooks';
import { readActions, type Automation } from './automations';
import { readInboundSettings, INBOUND_SETTINGS_KEY } from './inbound';
import { resolveMessage } from './templates';

export type TrustKind = 'webhook' | 'action' | 'inbound';

export interface TrustItem {
  kind: TrustKind;
  id: string;
  label: string;
  /** What the item does that needs trust, in a few words. */
  detail: string;
  fp: string;
}

export interface PendingTrust extends TrustItem {
  workspace: string;
  at: number;
}

export interface TrustState {
  /** `${workspace}|${kind}:${id}` → the held version. */
  pending: Record<string, PendingTrust>;
}

export const TRUST_KEY = 'crm_team_trust';
export const EMPTY_TRUST: TrustState = { pending: {} };

// ---------------------------------------------------------------------------
// Fingerprints
// ---------------------------------------------------------------------------

/** JSON with sorted keys, so equal content always gives equal text. */
export function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

/** FNV-1a, 53 bits: short, stable, not a security boundary (compared locally). */
export function hash(s: string): string {
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
    h2 = Math.imul(h2 ^ c, 2246822519) >>> 0;
  }
  return (h2 & 0x1fffff).toString(36) + h1.toString(36);
}

const keyOf = (ws: string, kind: TrustKind, id: string) => `${ws}|${kind}:${id}`;

function webhookItem(h: WebhookConfig): TrustItem {
  let host = h.url;
  try { host = new URL(h.url).host; } catch { /* as typed */ }
  return {
    kind: 'webhook', id: h.id, label: h.name || host,
    detail: `Posts contact changes to ${host}`,
    fp: hash(stableJson({ url: h.url.trim(), events: [...h.events].sort(), secret: h.secret || '' })),
  };
}

/**
 * The parts of an automation (or preset) that make it act outside the CRM:
 * messages it sends, webhooks it calls, actions it chains to, and where and
 * when it runs. Null when it does none of that — a pure tagging automation
 * needs no approval.
 */
function actionItem(a: Automation, store: Store): TrustItem | null {
  const outbound = a.steps.filter((s) => s.kind === 'addToCampaign' || s.kind === 'sendWebhook' || s.kind === 'runAction');
  const message = a.message && (a.message.template.trim() || a.message.templateId)
    ? resolveMessage(store, a.message.templateId, a.message.template)
    : '';
  if (!outbound.length && !message) return null;
  const steps = outbound.map((s) => (s.kind === 'addToCampaign'
    ? { kind: s.kind, text: resolveMessage(store, s.templateId, s.template), dryRun: !!s.dryRun, sendAs: s.sendAs || '', page: s.sendAsPageId || '' }
    : s.kind === 'sendWebhook' ? { kind: s.kind, url: s.url.trim(), batch: !!s.batch } : { kind: s.kind, actionId: s.actionId }));
  const what: string[] = [];
  if (message || steps.some((s) => s.kind === 'addToCampaign')) what.push('sends messages');
  if (steps.some((s) => s.kind === 'sendWebhook')) what.push('posts to a webhook');
  if (steps.some((s) => s.kind === 'runAction')) what.push('runs another action');
  return {
    kind: 'action', id: a.id, label: a.name || 'Untitled',
    detail: what.join(', ').replace(/^./, (c) => c.toUpperCase()),
    fp: hash(stableJson({
      enabled: a.enabled, kind: a.kind, everyMinutes: a.everyMinutes, runAtHour: a.runAtHour, calendar: a.calendar,
      runOn: a.runOn || '', savedSearchId: a.savedSearchId || '', when: a.when, tagIds: a.tagIds,
      triggers: [a.tagTriggers, !!a.onMessageSent, !!a.onMessageRead, !!a.onReplied],
      message: message ? { text: message, dryRun: !!a.message?.dryRun } : null,
      steps,
    })),
  };
}

function inboundItem(store: Store): TrustItem | null {
  if ((store.settings as Record<string, unknown> | undefined)?.[INBOUND_SETTINGS_KEY] === undefined) return null;
  const s = readInboundSettings(store);
  return {
    kind: 'inbound', id: 'settings', label: 'Incoming webhooks',
    detail: s.allowMessages ? 'Lets outside systems run actions and send messages' : 'Lets outside systems run actions',
    fp: hash(stableJson({ ...s, automationIds: [...s.automationIds].sort() })),
  };
}

/** Every item in `store` that needs trust, by `${kind}:${id}`. */
export function trustItems(store: Store): Map<string, TrustItem> {
  const out = new Map<string, TrustItem>();
  for (const h of readWebhooks(store)) { const it = webhookItem(h); out.set(`${it.kind}:${it.id}`, it); }
  for (const a of readActions(store)) { const it = actionItem(a, store); if (it) out.set(`${it.kind}:${it.id}`, it); }
  const inb = inboundItem(store);
  if (inb) out.set(`${inb.kind}:${inb.id}`, inb);
  return out;
}

// ---------------------------------------------------------------------------
// State transitions
// ---------------------------------------------------------------------------

/**
 * A team pull replaced `before` with `after` in workspace `ws`. Hold every
 * trust item that is new or whose fingerprint changed; forget held items
 * that are gone. `before` null = first copy on this computer: hold it all.
 */
export function applyPull(state: TrustState, ws: string, before: Store | null, after: Store, now = Date.now()): TrustState {
  const prev = before ? trustItems(before) : new Map<string, TrustItem>();
  const next = trustItems(after);
  const pending = { ...state.pending };
  for (const [k, item] of next) {
    if (prev.get(k)?.fp === item.fp) continue;
    pending[`${ws}|${k}`] = { ...item, workspace: ws, at: now };
  }
  for (const key of Object.keys(pending)) {
    if (pending[key].workspace === ws && !next.has(key.slice(ws.length + 1))) delete pending[key];
  }
  return { pending };
}

/** True when this item is held: a pulled version, unchanged since, not approved here. */
export function isHeld(state: TrustState, ws: string, store: Store, kind: TrustKind, id: string): boolean {
  const p = state.pending[keyOf(ws, kind, id)];
  if (!p) return false;
  const now = trustItems(store).get(`${kind}:${id}`);
  return !!now && now.fp === p.fp;
}

/** Held items for one workspace, still matching what's stored. */
export function heldIn(state: TrustState, ws: string, store: Store): PendingTrust[] {
  const items = trustItems(store);
  return Object.values(state.pending)
    .filter((p) => p.workspace === ws && items.get(`${p.kind}:${p.id}`)?.fp === p.fp)
    .sort((a, b) => a.at - b.at);
}

export function approve(state: TrustState, ws: string, kind: TrustKind, id: string): TrustState {
  const pending = { ...state.pending };
  delete pending[keyOf(ws, kind, id)];
  return { pending };
}

export function approveAll(state: TrustState, ws: string): TrustState {
  return { pending: Object.fromEntries(Object.entries(state.pending).filter(([, p]) => p.workspace !== ws)) };
}

/** Webhooks of `store` minus held ones. */
export function trustedWebhooks(state: TrustState, ws: string, store: Store, hooks: WebhookConfig[]): WebhookConfig[] {
  return hooks.filter((h) => !isHeld(state, ws, store, 'webhook', h.id));
}

export const HELD_MESSAGE = 'A teammate changed this. Approve it on this computer first (Settings → Team → Waiting for approval).';

// ---------------------------------------------------------------------------
// Storage (chrome.storage.local, this computer only)
// ---------------------------------------------------------------------------

export function readTrustState(): Promise<TrustState> {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get(TRUST_KEY, (res) => {
        const v = res?.[TRUST_KEY] as TrustState | undefined;
        resolve(v && typeof v === 'object' && v.pending && typeof v.pending === 'object' ? v : { pending: {} });
      });
    } catch { resolve({ pending: {} }); }
  });
}

export function writeTrustState(s: TrustState): Promise<void> {
  return new Promise((resolve) => {
    try { chrome.storage.local.set({ [TRUST_KEY]: s }, () => resolve()); } catch { resolve(); }
  });
}
