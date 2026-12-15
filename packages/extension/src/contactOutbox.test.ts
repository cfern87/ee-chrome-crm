// The last-contacted outbox: a manual send survives a stalled worker and is
// replayed later at its own send time, without double-counting.
import { describe, it, expect } from 'vitest';
import {
  OUTBOX_KEY, OUTBOX_TTL_MS, OUTBOX_MAX_MISSES, readOutbox, enqueueContact, settleContact, deferContact,
  dueContacts, backoffMs, type OutboxStorage,
} from './contactOutbox';
import { applyMutations } from './mutations';
import { parseHistory } from './history';
import { EMPTY_STORE, type Conversation, type Store } from './storage';

function mem(): OutboxStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => { data.set(k, v); },
    removeItem: (k) => { data.delete(k); },
  };
}

function storeWith(c: Partial<Conversation>): Store {
  const conv: Conversation = {
    id: 'a', participantName: 'Pat', participantId: 'p', lastMessage: '', lastMessageTime: 0,
    tags: [], archived: false, createdAt: 1, updatedAt: 1, ...c,
  };
  return { ...EMPTY_STORE, conversations: { [conv.id]: conv } };
}

describe('contact outbox', () => {
  it('keeps a send until it is settled', () => {
    const st = mem();
    const e = enqueueContact(st, '123', 1_000, true);
    expect(readOutbox(st, 2_000)).toEqual([e]);
    settleContact(st, { threadId: '123', at: 1_000 });
    expect(readOutbox(st, 2_000)).toEqual([]);
    expect(st.data.has(OUTBOX_KEY)).toBe(false);
  });

  it('does not queue the same send twice', () => {
    const st = mem();
    enqueueContact(st, 'ABC', 1_000, true);
    enqueueContact(st, 'abc', 1_000, true);
    enqueueContact(st, 'abc', 2_000, true);
    expect(readOutbox(st, 3_000).map((e) => e.at)).toEqual([1_000, 2_000]);
  });

  it('backs a failed try off, and Retry now ignores the backoff', () => {
    const st = mem();
    const e = enqueueContact(st, '1', 1_000, true);
    const d = deferContact(st, e, 5_000)!;
    expect(d.attempts).toBe(1);
    expect(d.nextAt).toBe(5_000 + backoffMs(1));
    expect(dueContacts(st, 6_000)).toEqual([]);
    expect(dueContacts(st, 6_000, true)).toHaveLength(1);
    expect(dueContacts(st, d.nextAt)).toHaveLength(1);
  });

  it('backoff grows and is capped', () => {
    expect(backoffMs(1)).toBe(10_000);
    expect(backoffMs(2)).toBe(20_000);
    expect(backoffMs(20)).toBe(5 * 60_000);
  });

  it('drops a send to someone not in the CRM after a few misses', () => {
    const st = mem();
    let e = enqueueContact(st, '1', 1_000, true);
    for (let i = 1; i < OUTBOX_MAX_MISSES; i++) e = deferContact(st, e, 2_000, true)!;
    expect(readOutbox(st, 3_000)).toHaveLength(1);
    expect(deferContact(st, e, 3_000, true)).toBeNull();
    expect(readOutbox(st, 3_000)).toEqual([]);
  });

  it('forgets sends past the TTL and survives junk in storage', () => {
    const st = mem();
    enqueueContact(st, '1', 1_000, true);
    expect(readOutbox(st, 1_000 + OUTBOX_TTL_MS)).toEqual([]);
    st.setItem(OUTBOX_KEY, '{not json');
    expect(readOutbox(st)).toEqual([]);
    st.setItem(OUTBOX_KEY, JSON.stringify([{ threadId: 5 }, null, { threadId: 'x', at: 10 }]));
    expect(readOutbox(st, 20).map((e) => e.threadId)).toEqual(['x']);
  });
});

describe('markContacted with a send time', () => {
  it('stamps the send time, not the replay time', () => {
    const now = Date.now();
    const sentAt = now - 60_000;
    const out = applyMutations(storeWith({ lastContactedAt: sentAt - 86_400_000 }), [{ op: 'markContacted', conversationId: 'a', manual: true, at: sentAt }]);
    expect(out.changed).toBe(true);
    expect(out.store.conversations.a.lastContactedAt).toBe(sentAt);
    expect(Math.floor(parseHistory(out.store.history?.a)[0].at / 1000)).toBe(Math.floor(sentAt / 1000));
  });

  it('a replay that is already on record changes nothing', () => {
    const sentAt = Date.now() - 60_000;
    const once = applyMutations(storeWith({}), [{ op: 'markContacted', conversationId: 'a', at: sentAt }]);
    const twice = applyMutations(once.store, [{ op: 'markContacted', conversationId: 'a', at: sentAt }]);
    expect(twice.changed).toBe(false);
    expect(parseHistory(twice.store.history?.a)).toHaveLength(1);
  });

  it('an older replay never moves last contacted backwards', () => {
    const later = Date.now() - 10_000;
    const out = applyMutations(storeWith({ lastContactedAt: later }), [{ op: 'markContacted', conversationId: 'a', at: later - 50_000 }]);
    expect(out.changed).toBe(false);
    expect(out.store.conversations.a.lastContactedAt).toBe(later);
  });

  it('a send time in the future is clamped to now', () => {
    const before = Date.now();
    const out = applyMutations(storeWith({}), [{ op: 'markContacted', conversationId: 'a', at: before + 3_600_000 }]);
    expect(out.store.conversations.a.lastContactedAt).toBeLessThanOrEqual(Date.now());
    expect(out.store.conversations.a.lastContactedAt).toBeGreaterThanOrEqual(before);
  });
});
