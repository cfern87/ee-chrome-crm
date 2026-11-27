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
// F3 (automation runs), F4 (inbound message.send), F15 (mutateStoreIn).
const ALLOWED: Record<string, [number, string]> = {
  'mutateStore → loadStore': [1, 'the open-workspace primitive itself'],
  'mutateStore → saveStore': [1, 'the open-workspace primitive itself'],
  'mutateFromPage → mutateStore': [3, 'N10: page edit, no expected workspace'],
  'mutateFromPage → loadStore': [1, 'N10: page edit, no expected workspace'],
  'fireMessageSentTriggers → loadStore': [1, 'F5'],
  'dispatchWebhook → loadStore': [1, 'open: when no workspace is given (contact edits); campaign events pass theirs'],
  'sendPresetWebhook → loadStore': [1, 'open: a button on the open workspace; automation runs pass theirs'],
  'sendPresetWebhook → mutateStore': [2, 'open: a button on the open workspace; automation runs pass theirs'],
  'fireContactWebhooks → dispatchWebhook': [1, 'open: fired by an edit to the open workspace'],
  'resolveChatUrl → loadStore': [1, 'F6: send-path contact lookups'],
  'resolveProfileUrl → loadStore': [1, 'F6: send-path contact lookups'],
  'recordResolvedThread → mutateStore': [1, 'F6: send-path contact lookups'],
  'recordChatUrl → mutateStore': [1, 'F6: send-path contact lookups'],
  'applyScanReport → mutateStore': [1, 'F9 (B3 part): scan results go to the open workspace'],
  'startReadScan → loadStore': [1, 'F9 (B3 part): scan results go to the open workspace'],
  'runDueAutomations → loadStore': [1, 'F3 / known limit: automations run against the open workspace'],
  'inboundDeps → loadStore': [1, 'F4 fixed: read once per command, which then runs pinned to it'],
  'sendDailyReport → loadStore': [2, 'F11 / N5'],
  'sendDailyReport → saveStore': [1, 'F11 / N5'],
  'runDailyReportIfDue → loadStore': [1, 'F11 / N5'],
  'case GET_CONVERSATIONS → loadStore': [1, 'open: a page asking what is on screen'],
  'case ADD_CONVERSATION → loadStore': [1, 'N10: popup/page write, no expected workspace'],
  'case ADD_CONVERSATION → saveStore': [1, 'N10: popup/page write, no expected workspace'],
  'case UPDATE_CONVERSATION → loadStore': [1, 'N10: popup/page write, no expected workspace'],
  'case UPDATE_CONVERSATION → saveStore': [1, 'N10: popup/page write, no expected workspace'],
  'case ADD_TAG → loadStore': [1, 'N10: popup/page write, no expected workspace'],
  'case ADD_TAG → saveStore': [1, 'N10: popup/page write, no expected workspace'],
  'case DELETE_TAG → loadStore': [1, 'N10: popup/page write, no expected workspace'],
  'case DELETE_TAG → saveStore': [1, 'N10: popup/page write, no expected workspace'],
  'case GET_STORE → loadStore': [1, 'open: a page asking what is on screen'],
  'case MUTATE_STORE → mutateStore': [1, 'N10: popup/page write, no expected workspace'],
  'case ADVANCE_FUNNEL → loadStore': [1, 'N10: popup/page write, no expected workspace'],
  'case ADVANCE_FUNNEL → mutateStore': [1, 'N10: popup/page write, no expected workspace'],
  'case SET_STORE → loadStore': [2, 'N10: popup/page write, no expected workspace'],
  'case SET_STORE → saveStore': [1, 'N10: popup/page write, no expected workspace'],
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
