// Who may ask the background worker to do what.
//
// The background's message router used to ignore the sender, so the content
// script — which runs on facebook.com and reads attacker-influenced page DOM —
// could reach every action: replace the whole store, delete a team, mint
// incoming-webhook tokens, sign out. It only ever needs a handful. This module
// is the one place that says which. Security review B3.
//
// Pure, so it is unit-tested without chrome.

import type { Store } from './storage';
import { readActions } from './automations';
import { isHeld, type TrustState } from './teamTrust';

/** The actions the Messenger content script legitimately sends. */
export const CONTENT_ALLOWED: ReadonlySet<string> = new Set([
  'GET_STORE',
  'GET_SIGNED_IN',
  'MUTATE_STORE',
  'MOVE_CONTACT',
  'CONTACT_ELSEWHERE',
  'LOG_CAMPAIGN_SEND',
  'START_CAMPAIGN',
  'SEND_PRESET_WEBHOOK',
  // Asks whether this tab was opened by an "Open the CRM panel" step. Only
  // ever reveals that about the sender's own tab (panelOpen.ts).
  'CLAIM_PANEL_OPEN',
  'TEAM_SWITCH',
  'AUTOMATION_PROGRESS',
  'READ_SCAN_PROGRESS',
  // Opens the website sign-in and records that a handoff is expected.
  'ACCOUNT_SIGN_IN_WEB',
]);

/** Pages the content script runs on (manifest content_scripts.matches). */
const CONTENT_ORIGINS = ['https://www.facebook.com/', 'https://www.messenger.com/'];

export type CallerKind = 'extension' | 'content' | 'unknown';

export interface SenderLike {
  id?: string;
  url?: string;
  origin?: string;
  tab?: unknown;
}

/**
 * `extension`: one of our own pages (dashboard, popup, options) — `sender.url`
 * under our chrome-extension:// origin. `content`: our content script in a
 * Facebook/Messenger tab. Anything else is `unknown` and gets nothing.
 */
export function classifySender(sender: SenderLike | undefined, selfId: string, selfOrigin: string): CallerKind {
  if (!sender || sender.id !== selfId) return 'unknown';
  const url = typeof sender.url === 'string' ? sender.url : '';
  if (url.startsWith(selfOrigin)) return 'extension';
  if (sender.tab && CONTENT_ORIGINS.some((o) => url.startsWith(o))) return 'content';
  return 'unknown';
}

/** Null when `kind` may send `type`; otherwise the refusal to send back. */
export function refuseMessage(kind: CallerKind, type: unknown): string | null {
  if (kind === 'extension') return null;
  if (kind === 'content' && typeof type === 'string' && CONTENT_ALLOWED.has(type)) return null;
  return `Not allowed from this context: ${String(type)}`;
}

/**
 * A preset "Send to webhook" may only POST to a URL that a stored preset in
 * that workspace actually names. The URL used to come straight from the
 * message, so anything able to message the background could post any contact
 * to any address. Security review B4.
 */
export function presetWebhookUrlAllowed(store: Store, url: string, trust?: TrustState, ws?: string): boolean {
  const want = url.trim();
  if (!want) return false;
  // Every action (old presets are converted by readActions), minus any a
  // teammate changed that hasn't been approved on this computer (teamTrust.ts).
  return readActions(store).some((a) =>
    a.steps.some((s) => s.kind === 'sendWebhook' && s.url.trim() === want) &&
    !(trust && ws && isHeld(trust, ws, store, 'action', a.id)));
}

/** Origins that may hand a signed-in session to the extension. Mirrors manifest externally_connectable. */
export const SIGN_IN_ORIGINS: readonly string[] = ['https://notanothersocialcrm.com', 'https://www.notanothersocialcrm.com'];

/** Whether an external sender is the website's sign-in page (by `origin`, else by `url`). */
export function isSignInSender(sender: SenderLike | undefined): boolean {
  let origin = typeof sender?.origin === 'string' ? sender.origin : '';
  if (!origin && typeof sender?.url === 'string') {
    try { origin = new URL(sender.url).origin; } catch { origin = ''; }
  }
  return SIGN_IN_ORIGINS.includes(origin);
}
