// Per-computer approval for WEBHOOKS a teammate added or pointed elsewhere.
//
// In a team workspace every member can edit everything. Before this, a
// teammate could add an outgoing webhook (or a "Send to webhook" step) aimed at
// their own server, and every other member's computer would start posting its
// contact data there. Security review A1 / C1 / C7.
//
// Deliberately narrow: only where data is POSTED is held — outgoing webhooks,
// the webhook URLs an action can reach, and the incoming-webhook switches.
// Message text, templates, schedules and "runs on" are ordinary team editing
// and are never held.
//
// The rule: a webhook target that ARRIVES BY A TEAM PULL (new, or a changed
// URL) is held on this computer until someone here approves it. Edits made on this computer never arrive by a pull, so they're never
// held; and editing a held item here counts as looking at it, because its
// fingerprint no longer matches the held one.
//
// State is per computer (chrome.storage.local, never synced), keyed by
// workspace. Pure apart from the small storage wrappers at the bottom.

import type { Store } from './storage';
import { readWebhooks, type WebhookConfig } from './webhooks';
import { readActions, type Automation } from './automations';
import { readInboundSettings, INBOUND_SETTINGS_KEY } from './inbound';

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
    // Only where it posts: a teammate renaming it, changing its token or its
    // events is ordinary editing.
    fp: hash(stableJson({ url: h.url.trim() })),
  };
}

/**
 * Every webhook URL an action can post to: its own "Send to webhook" steps,
 * plus those of any action it runs (followed through chains, each once).
 */
function webhookUrlsOf(a: Automation, byId: Map<string, Automation>, seen = new Set<string>()): string[] {
  if (seen.has(a.id)) return [];
  seen.add(a.id);
  const out: string[] = [];
  for (const s of a.steps) {
    if (s.kind === 'sendWebhook' && s.url.trim()) out.push(s.url.trim());
    if (s.kind === 'runAction') { const next = byId.get(s.actionId); if (next) out.push(...webhookUrlsOf(next, byId, seen)); }
  }
  return out;
}

/**
 * Only WHERE an action posts contact data needs approval: the webhook URLs it
 * can reach. Message text, templates, schedules and "runs on" are ordinary team
 * editing and never held. Null when the action posts nowhere.
 */
function actionItem(a: Automation, byId: Map<string, Automation>): TrustItem | null {
  const urls = Array.from(new Set(webhookUrlsOf(a, byId))).sort();
  if (!urls.length) return null;
  const hosts = Array.from(new Set(urls.map((u) => { try { return new URL(u).host; } catch { return u; } })));
  return {
    kind: 'action', id: a.id, label: a.name || 'Untitled',
    detail: `Posts contacts to ${hosts.join(', ')}`,
    fp: hash(stableJson(urls)),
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
  const actions = readActions(store);
  const byId = new Map(actions.map((a) => [a.id, a]));
  for (const a of actions) { const it = actionItem(a, byId); if (it) out.set(`${it.kind}:${it.id}`, it); }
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
