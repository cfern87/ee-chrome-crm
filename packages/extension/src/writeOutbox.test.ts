// The durable page-edit outbox: an edit queued by a tab is applied by the
// worker exactly once, in order, even after the tab is gone, and a late tag
// edit never overrides a newer change.
import { describe, it, expect } from 'vitest';
import {
  APPLIED_KEY, WRITE_TTL_MS, WRITE_MAX_ATTEMPTS, newWriteId, writeIdAt, sortWriteIds, pruneApplied,
  dropSupersededTagOps, createOutboxApplier, type OutboxArea, type WriteEntry,
} from './writeOutbox';
import { appendHistory } from './history';
import { EMPTY_STORE, type Conversation, type Store } from './storage';
import type { Mutation } from './mutations';

function memArea(): OutboxArea & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    keys: async () => [...data.keys()],
    get: async (keys) => Object.fromEntries(keys.filter((k) => data.has(k)).map((k) => [k, structuredClone(data.get(k))])),
    set: async (items) => { for (const [k, v] of Object.entries(items)) data.set(k, structuredClone(v)); },
    remove: async (k) => { data.delete(k); },
  };
}

const tagOp = (op: 'addTags' | 'removeTags', tag: string): Mutation => ({ op, conversationId: 'a', tagIds: [tag] });

function entry(at: number, mutations: Mutation[], rand = 0.5): WriteEntry {
  return { id: newWriteId(at, rand), at, mutations };
}

function queue(area: ReturnType<typeof memArea>, e: WriteEntry) { area.data.set(e.id, structuredClone(e)); }

describe('write ids', () => {
  it('carry the edit time and sort by it', () => {
    const a = newWriteId(1_700_000_000_000, 0.9);
    const b = newWriteId(1_700_000_000_500, 0.1);
    const c = newWriteId(1_800_000_000_000, 0.5);
    expect(writeIdAt(a)).toBe(1_700_000_000_000);
    expect(sortWriteIds([c, 'storeRev', b, a])).toEqual([a, b, c]);
    expect(writeIdAt('storeRev')).toBe(0);
  });

  it('applied records expire with the TTL', () => {
    expect(pruneApplied({ old: 1, fresh: WRITE_TTL_MS + 5 }, WRITE_TTL_MS + 10)).toEqual({ fresh: WRITE_TTL_MS + 5 });
  });
});

describe('the worker applying the outbox', () => {
  const now = () => 2_000_000_000_000;

  it('replays an edit whose tab is gone, then forgets it', async () => {
    const area = memArea();
    const seen: string[] = [];
    const ob = createOutboxApplier(area, async (e) => { seen.push(e.id); return {}; }, now);
    const e = entry(now() - 60_000, [tagOp('removeTags', 'hot')]);
    queue(area, e);
    expect(await ob.replay()).toBe(1);
    expect(seen).toEqual([e.id]);
    expect(area.data.has(e.id)).toBe(false);
    expect(area.data.get(APPLIED_KEY)).toHaveProperty(e.id);
  });

  it('applies an edit once when the page retry and the replay both deliver it', async () => {
    const area = memArea();
    let runs = 0;
    const ob = createOutboxApplier(area, async () => { runs++; return {}; }, now);
    const e = entry(now() - 1_000, [tagOp('addTags', 'hot')]);
    queue(area, e);
    await ob.applyLive(e);
    expect(await ob.applyLive(e)).toBeNull();
    // The tab's slow storage write landing after the worker applied it.
    queue(area, e);
    await ob.replay();
    expect(runs).toBe(1);
    expect(area.data.has(e.id)).toBe(false);
  });

  it('applies older pending edits before a live one, so remove-then-re-add stays that way', async () => {
    const area = memArea();
    const order: string[] = [];
    const ob = createOutboxApplier(area, async (e) => { order.push(e.mutations[0].op); return {}; }, now);
    const removed = entry(now() - 30_000, [tagOp('removeTags', 'hot')]);
    const readded = entry(now() - 1_000, [tagOp('addTags', 'hot')]);
    queue(area, removed);
    queue(area, readded);
    await ob.applyLive(readded);
    expect(order).toEqual(['removeTags', 'addTags']);
    expect(await ob.replay()).toBe(0);
  });

  it('keeps everything while signed out', async () => {
    const area = memArea();
    const ob = createOutboxApplier(area, async () => ({ signedOut: true }), now);
    const e = entry(now() - 1_000, [tagOp('addTags', 'hot')]);
    queue(area, e);
    expect(await ob.replay()).toBe(0);
    expect(area.data.has(e.id)).toBe(true);
  });

  it('a throw keeps the edit, counts the try, and holds later ones back', async () => {
    const area = memArea();
    const ob = createOutboxApplier(area, async (e) => { if (e.mutations[0].op === 'removeTags') throw new Error('busy'); return {}; }, now);
    const first = entry(now() - 2_000, [tagOp('removeTags', 'hot')]);
    const second = entry(now() - 1_000, [tagOp('addTags', 'hot')]);
    queue(area, first);
    queue(area, second);
    await expect(ob.replay()).rejects.toThrow('busy');
    expect((area.data.get(first.id) as WriteEntry).attempts).toBe(1);
    expect(area.data.has(second.id)).toBe(true);
  });

  it('drops edits past the TTL or the attempt cap without applying them', async () => {
    const area = memArea();
    let runs = 0;
    const ob = createOutboxApplier(area, async () => { runs++; return {}; }, now);
    const stale = entry(now() - WRITE_TTL_MS - 1, [tagOp('addTags', 'x')]);
    const stuck = { ...entry(now() - 1_000, [tagOp('addTags', 'y')]), attempts: WRITE_MAX_ATTEMPTS };
    queue(area, stale);
    queue(area, stuck);
    await ob.replay();
    expect(runs).toBe(0);
    expect(area.data.size).toBe(0);
  });

  it('ignores storage keys that are not outbox entries', async () => {
    const area = memArea();
    area.data.set('storeRev', 7);
    const ob = createOutboxApplier(area, async () => ({}), now);
    expect(await ob.replay()).toBe(0);
    expect(area.data.get('storeRev')).toBe(7);
  });
});

describe('a late tag edit never beats a newer change', () => {
  const T = 1_700_000_000_000;
  function store(c: Partial<Conversation>, history?: string): Store {
    const conv: Conversation = {
      id: 'a', participantName: 'Pat', participantId: 'p', lastMessage: '', lastMessageTime: 0,
      tags: [], archived: false, createdAt: 1, updatedAt: 1, ...c,
    };
    return { ...EMPTY_STORE, conversations: { a: conv }, ...(history ? { history: { a: history } } : {}) };
  }

  it('drops a late remove when the tag was added again afterwards', () => {
    const s = store({ tags: ['hot'], tagAddedAt: { hot: T + 60_000 } });
    expect(dropSupersededTagOps(s, [tagOp('removeTags', 'hot')], T)).toEqual([]);
  });

  it('keeps a remove when the tag was added before it', () => {
    const s = store({ tags: ['hot'], tagAddedAt: { hot: T - 60_000 } });
    expect(dropSupersededTagOps(s, [tagOp('removeTags', 'hot')], T)).toEqual([tagOp('removeTags', 'hot')]);
  });

  it('drops a late add when the tag was removed afterwards, keeping the other tags', () => {
    const s = store({}, appendHistory(undefined, [{ at: T + 60_000, op: '-', arg: 'hot' }]));
    const out = dropSupersededTagOps(s, [{ op: 'addTags', conversationId: 'a', tagIds: ['hot', 'warm'] }], T);
    expect(out).toEqual([{ op: 'addTags', conversationId: 'a', tagIds: ['warm'] }]);
  });

  it('passes other edits through untouched', () => {
    const m: Mutation = { op: 'markContacted', conversationId: 'a', at: T };
    expect(dropSupersededTagOps(store({}), [m], T)).toEqual([m]);
  });
});
