// Contact protection's wiring in background.ts and content.ts, which have no
// unit harness. The rules themselves are tested in contactPolicy.test.ts; these
// pin the few lines that connect them, so a refactor can't quietly unhook them.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

const read = (f: string) => readFileSync(resolve(__dirname, f), 'utf8').replace(/\r\n/g, '\n');
const background = read('background.ts');
const content = read('content.ts');

function fn(src: string, start: string): string {
  const at = src.indexOf(start);
  expect(at, `${start} not found`).toBeGreaterThan(-1);
  return src.slice(at, at + 40_000);
}

describe('content script: the check before typing', () => {
  const send = fn(content, 'async function typeSendAndConfirm');

  it('looks at whose turn it is before the unread gate, and before typing', () => {
    const turn = send.indexOf('if (opts.holdIfTheirTurn)');
    expect(turn).toBeGreaterThan(-1);
    expect(turn).toBeLessThan(send.indexOf('if (opts.skipIfUnread)'));
  });

  it('refuses only on their message last ("unknown" sends)', () => {
    const block = send.slice(send.indexOf('if (opts.holdIfTheirTurn)'), send.indexOf('if (opts.skipIfUnread)'));
    expect(block).toContain("if (turn === 'responded')");
    expect(block).toContain("failureKind: 'their-turn'");
    expect(block).toContain("noteReadState(opts.observeAs, 'responded')");
  });

  it('both send routes receive the flag', () => {
    expect(content.match(/skipIfUnread, holdIfTheirTurn, requireSender/g)?.length).toBe(2);
  });
});

describe('background: the send loop', () => {
  const tick = fn(background, 'async function processTick');

  it('places holds before picking, and before the finished sweep', () => {
    const holds = tick.indexOf('applyHolds(');
    expect(holds).toBeGreaterThan(-1);
    expect(holds).toBeLessThan(tick.indexOf('sweepFinished(all)'));
    expect(holds).toBeLessThan(tick.indexOf('pickNext(all, q)'));
  });

  it('asks for the turn check and passes it to the send', () => {
    expect(tick).toMatch(/wantTurnCheck\(/);
    expect(tick).toMatch(/sendToRecipient\(r, camp\.dryRun, \{[^}]*holdIfTheirTurn/);
  });

  it('a their-turn result goes back to pending with a hold, not to error', () => {
    const block = tick.slice(tick.indexOf("result.failureKind === 'their-turn'"), tick.indexOf('} else if (result.ok)'));
    expect(block).toContain("rr.status = 'pending'");
    expect(block).toContain('rr.attempts = Math.max(0, rr.attempts - 1)');
    expect(block).toContain('rr.hold = chatTurnHold(');
    expect(block).toContain('heldNow = true');
  });

  it('a held send takes a short gap and no step toward the batch pause', () => {
    const delay = tick.slice(tick.indexOf('if (heldNow) {'), tick.indexOf('} else if (q.sentSinceBatchPause >= q.currentBatchTarget)'));
    expect(delay).toContain('randMs(20_000, 40_000)');
  });

  it('re-derives the cursor without skipping held people', () => {
    expect(tick).toContain('after.cursor = cursorAfter(after, after.recipients.indexOf(rr))');
  });

  it('wakes for held people instead of stopping when nothing can send', () => {
    expect(tick).toContain('nextHoldWake(all, Date.now())');
  });

  it('a their-turn refusal is never "recovered" through the profile drawer', () => {
    const rec = fn(background, 'function shouldRecover');
    expect(rec.slice(0, 900)).toContain("a.failureKind !== 'their-turn'");
  });

  it('both send payloads carry the flag to the content script', () => {
    expect(background.match(/holdIfTheirTurn: opts\.holdIfTheirTurn/g)?.length).toBe(2);
  });

  it('webhook messages bypass holds unless the caller opts in', () => {
    const hook = fn(background, 'async function sendInboundMessage');
    expect(hook.slice(0, 3000)).toContain('input.respectContactPolicy ? {} : { bypassContactPolicy: true }');
  });

  it('Send anyway / Drop are handled', () => {
    expect(background).toContain("case 'SEND_HELD_ANYWAY':");
    expect(background).toContain("case 'DROP_HELD_RECIPIENT':");
  });
});

describe('daily report', () => {
  it('adds the day\'s contact protection counts from the report\'s own workspace', () => {
    const rep = fn(background, 'async function sendDailyReport');
    expect(rep.slice(0, 2500)).toContain('metrics.protection = protectionSummary(mine, now - 24 * 60 * 60 * 1000, now)');
    expect(rep.slice(0, 2500)).toContain('campaignWorkspace(c) === ws');
  });
});
