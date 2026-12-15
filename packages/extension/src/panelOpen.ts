// "Open the CRM panel" action step (presets.ts openPanel).
//
// The dashboard can't reach into a Messenger tab, so a press goes through
// the background: it opens each contact's chat in a new tab (OPEN_CRM_PANEL)
// and remembers those tab ids for a short while. Once the content script in
// one of them has started, it asks whether it was opened for this
// (CLAIM_PANEL_OPEN) and opens the panel if so. The content script asks
// rather than being told because the background can't know when the
// script is ready. A pending entry is used once, so reloading that tab later
// doesn't open the panel again.
//
// Pure, so it is unit-tested without chrome.

/** Tab id (as a string key) → when its pending "open the panel" expires (epoch ms). */
export type PendingPanelOpens = Record<string, number>;

export const PANEL_PENDING_KEY = 'crmPanelPending';

/** How long a freshly opened tab has to load and claim its panel. */
export const PANEL_PENDING_TTL_MS = 2 * 60_000;

const CHAT_HOSTS = ['www.facebook.com', 'facebook.com', 'web.facebook.com', 'www.messenger.com', 'messenger.com'];

/** Only a Facebook / Messenger https page may be opened. The URL comes from the store, which syncs. */
export function isOpenableChatUrl(url: unknown): url is string {
  if (typeof url !== 'string' || !url) return false;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && CHAT_HOSTS.includes(u.hostname);
  } catch {
    return false;
  }
}

/** `pending` with `tabIds` added and anything expired dropped. */
export function addPendingOpens(pending: PendingPanelOpens | undefined, tabIds: number[], now: number): PendingPanelOpens {
  const out = prunePending(pending, now);
  for (const id of tabIds) out[String(id)] = now + PANEL_PENDING_TTL_MS;
  return out;
}

/** Whether `tabId` has an unexpired pending open, and the map without it (and without expired entries). */
export function claimPendingOpen(
  pending: PendingPanelOpens | undefined, tabId: number | undefined, now: number,
): { open: boolean; pending: PendingPanelOpens } {
  const out = prunePending(pending, now);
  if (tabId === undefined || !(String(tabId) in out)) return { open: false, pending: out };
  delete out[String(tabId)];
  return { open: true, pending: out };
}

function prunePending(pending: PendingPanelOpens | undefined, now: number): PendingPanelOpens {
  const out: PendingPanelOpens = {};
  for (const [k, exp] of Object.entries(pending || {})) {
    if (typeof exp === 'number' && exp > now) out[k] = exp;
  }
  return out;
}
