// Static guard (blind spot B1): every bare loadStore() / mutateStore() /
// saveStore() / dispatchWebhook() in the background worker silently means
// "whichever workspace is open right now". Each one is listed here under the
// function (or message case) that makes it. A NEW one fails this test: decide
// whose workspace it is (pass it explicitly — loadStoreIn / mutateStoreIn —
// or add it here with a reason). A REMOVED one also fails, so the list is
// kept exact and only shrinks.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const CALL = /\b(loadStore\(\)|mutateStore\(|saveStore\(|dispatchWebhook\()/g;

export function bareCalls(src: string): Record<string, number> {
  const out: Record<string, number> = {};
  const lines = src.split(String.fromCharCode(10));
  let where = '(top level)';
  let offset = 0;
  for (const line of lines) {
    const fn = line.match(/^(?:export )?(?:async )?function\s+(\w+)/) || line.match(/^const (\w+)\s*(?::[^=]+)?=\s*(?:async\s*)?\(/) || line.match(/^const (\w+)\s*:\s*\w+\s*=\s*\{/);
    if (fn) where = fn[1];
    const msg = line.match(/^\s+case '([A-Z_]+)':/);
    if (msg) where = `case ${msg[1]}`;
    const comment = /^\s*(\/\/|\*)/.test(line);
    if (!comment && !/^(?:async )?function (mutateStore|dispatchWebhook)\(/.test(line)) {
      for (const m of line.matchAll(CALL)) {
        // A webhook dispatch that names its workspace (the campaign's) isn't bare.
        if (m[1] === 'dispatchWebhook(' && /campaignWorkspace\(/.test(callText(src, offset + (m.index ?? 0)))) continue;
        const key = `${where} → ${m[1].replace('(', '').replace(')', '')}`;
        out[key] = (out[key] || 0) + 1;
      }
    }
    offset += line.length + 1;
  }
  return out;
}

/** The full text of the call starting at `at` (up to its matching paren). */
function callText(src: string, at: number): string {
  const open = src.indexOf('(', at);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '(') depth++;
    else if (src[i] === ')' && --depth === 0) return src.slice(at, i + 1);
  }
  return src.slice(at);
}

// Reasons: "open" = deliberately the open workspace (UI asked about what's on
// screen); a finding id = a known wrong-workspace bug still standing.
// Fixed 2026-11-27 and gone from this list: F1 (campaign webhooks), F2 (move),
// F3 (automation runs), F4 (inbound message.send), F15 (mutateStoreIn); then
// F5 (message-sent triggers), F6 (send path), F11/N5 (schedules, daily report),
// F12 (writes into other workspaces), N10 (page/popup writes).
const ALLOWED: Record<string, [number, string]> = {
  'dispatchWebhook → loadStore': [1, 'open: when no workspace is given (contact edits); campaign events pass theirs'],
  'sendPresetWebhook → loadStore': [1, 'open: a button on the open workspace; automation runs pass theirs'],
  'sendPresetWebhook → mutateStore': [2, 'open: a button on the open workspace; automation runs pass theirs'],
  'fireContactWebhooks → dispatchWebhook': [1, 'open: fired by an edit to the open workspace'],
  'resolveChatUrl → loadStore': [1, 'open: only with no workspace given; campaign sends pass theirs (F6 fixed)'],
  'resolveProfileUrl → loadStore': [1, 'open: only with no workspace given; campaign sends pass theirs (F6 fixed)'],
  'recordResolvedThread → mutateStore': [1, 'open: only with no workspace given; campaign sends pass theirs (F6 fixed)'],
  'recordChatUrl → mutateStore': [1, 'open: only with no workspace given; campaign sends pass theirs (F6 fixed)'],
  'applyScanReport → mutateStore': [1, 'open: a reply check of a selection in the open workspace (F9 scan pinning not in scope)'],
  'startReadScan → loadStore': [1, 'open: a reply check of a selection in the open workspace (F9 scan pinning not in scope)'],
  'inboundDeps → loadStore': [1, 'F4 fixed: read once per command, which then runs pinned to it'],
  'case GET_CONVERSATIONS → loadStore': [1, 'open: a page asking what is on screen'],
  'case GET_STORE → loadStore': [1, 'open: a page asking what is on screen'],
  'case SET_STORE → loadStore': [2, 'guarded: the store carries its load stamp and saveStore refuses a copy from another workspace; refused saves fire nothing (N2)'],
  'case SET_STORE → saveStore': [1, 'guarded: the store carries its load stamp and saveStore refuses a copy from another workspace; refused saves fire nothing (N2)'],
  'case GET_NOTIFICATIONS → loadStore': [1, 'open: a page asking what is on screen'],
  'case TEST_WEBHOOK → loadStore': [1, 'open: a Settings button on the open workspace'],
  'case TEST_DAILY_REPORT → loadStore': [1, 'open: a Settings button on the open workspace'],
};

describe('bare store calls in background.ts', () => {
  it('match the reviewed list exactly', () => {
    const src = readFileSync(resolve(__dirname, '../background.ts'), 'utf8');
    const found = bareCalls(src);
    const expected = Object.fromEntries(Object.entries(ALLOWED).map(([k, [n]]) => [k, n]));
    expect(found).toEqual(expected);
  });
});
