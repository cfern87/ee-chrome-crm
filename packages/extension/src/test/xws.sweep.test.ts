// Phase 5: the generic switch sweep. Every background write that a page makes
// while team "acme" is open is run once per storage step, with a switch to
// Personal injected at that step (the n-th chrome.storage read). Whatever
// happens to acme, Personal must come out byte-for-byte unchanged: an edit
// meant for one workspace must never land in the other.
//
// It's a ratchet. KNOWN lists the (action @ step) combinations that leak
// today, each tied to its finding. A NEW leak fails the test; a FIXED one also
// fails, with a message to delete it from KNOWN, so the list only shrinks.

import { describe, it, expect, afterEach, vi } from 'vitest';
import { bootBackground, conv, storeOf, actionSettings, PERSONAL_KEY, type Harness } from './bgHarness';

vi.setConfig({ testTimeout: 240_000 });
afterEach(() => { vi.unstubAllGlobals(); });

const STEPS = 10;

interface Action { name: string; prepare?: (h: Harness) => Promise<unknown>; run: (h: Harness, prep: any) => Promise<unknown> }

const automation = { id: 'auto1', name: 'Tag', kind: 'search', steps: [{ kind: 'addTag', tagId: 'client2' }] };

const ACTIONS: Action[] = [
  { name: 'MUTATE_STORE addTags', run: (h) => h.send({ type: 'MUTATE_STORE', payload: { workspace: 'acme', mutations: [{ op: 'addTags', conversationId: 'x', tagIds: ['client2'] }] } }) },
  { name: 'MUTATE_STORE here', run: (h) => h.send({ type: 'MUTATE_STORE', payload: { workspace: 'acme', here: true, mutations: [{ op: 'setNote', conversationId: 'x', text: 'acme note' }] } }) },
  { name: 'MUTATE_STORE create', run: (h) => h.send({ type: 'MUTATE_STORE', payload: { workspace: 'acme', mutations: [{ op: 'upsertContact', threadId: 'newbie', allowCreate: true, name: 'N' }] } }) },
  {
    name: 'SET_STORE',
    prepare: (h) => h.send({ type: 'GET_STORE' }),
    run: (h, loaded) => h.send({ type: 'SET_STORE', payload: { ...loaded, conversations: { ...loaded.conversations, x: { ...loaded.conversations.x, tags: ['client', 'client2'], updatedAt: Date.now() } } } }),
  },
  { name: 'ADD_TAG (popup)', run: (h) => h.send({ type: 'ADD_TAG', workspace: 'acme', payload: { id: 'client3', name: 'c3', color: '#000', createdAt: 1 } }) },
  { name: 'UPDATE_CONVERSATION (popup)', run: (h) => h.send({ type: 'UPDATE_CONVERSATION', workspace: 'acme', payload: { id: 'x', updates: { participantName: 'Renamed' } } }) },
  { name: 'DELETE_TAG (popup)', run: (h) => h.send({ type: 'DELETE_TAG', workspace: 'acme', payload: { tagId: 'client' } }) },
  { name: 'LOG_CAMPAIGN_SEND acme', run: (h) => h.send({ type: 'LOG_CAMPAIGN_SEND', payload: { workspace: 'acme', threadId: 'x', message: 'hi', dryRun: false } }) },
  {
    name: 'START_CAMPAIGN',
    prepare: async (h) => h.set('facebook_crm_send_queue', { ...h.get('facebook_crm_send_queue'), paused: true }),
    run: (h) => h.send({ type: 'START_CAMPAIGN', payload: { workspace: 'acme', template: 'Hi', recipients: [{ threadId: 'x', participantName: 'x', chatUrl: 'https://www.facebook.com/messages/t/x/' }] } }),
  },
  {
    name: 'RUN_AUTOMATION',
    run: async (h) => {
      await h.send({ type: 'RUN_AUTOMATION', payload: { automationId: 'auto1', ids: ['x'] } });
      for (let i = 0; i < 60; i++) { const r = h.get('facebook_crm_automation_runs')?.auto1; if (r && !r.running) break; await h.settle(50); }
    },
  },
];

// action @ step → the finding that explains it. Empty since 2026-11-27: the
// first run found 16 leaks (N10 page/popup writes, F14 campaign start, F15
// queued history, F3 automation runs), all fixed. Clients now say which
// workspace they were showing; a write with no stamp (an older page) still
// falls back to the workspace open as the message arrives.
const KNOWN: Record<string, string> = {};

/** Personal's content: an empty history bag added by a no-op save is not a change. */
function content(raw: any): string {
  if (!raw) return 'none';
  const { history, ...rest } = raw;
  return JSON.stringify({ ...rest, history: history && Object.keys(history).length ? history : undefined });
}

async function boot() {
  const personal = storeOf([conv('x', { tags: ['lead'] })]);
  const acme = storeOf([conv('x', { tags: ['client'] })], { settings: await actionSettings({}, [automation]) as any, tags: { client2: { id: 'client2', name: 'c2', color: '#000', createdAt: 1, updatedAt: 1 } } as any });
  return bootBackground({ personal, teams: { acme }, active: 'acme' });
}

describe('switch sweep: an acme write never changes Personal', () => {
  it('holds for every write path at every storage step (ratchet)', async () => {
    const leaks: string[] = [];
    for (const a of ACTIONS) {
      for (let n = 1; n <= STEPS; n++) {
        const h = await boot();
        const prep = await a.prepare?.(h);
        const before = content(h.get(PERSONAL_KEY));
        h.onRead('*', () => h.switchTo('personal'), n);
        await a.run(h, prep);
        await h.bg.idle();
        await h.settle(80);
        if (content(h.get(PERSONAL_KEY)) !== before) leaks.push(`${a.name} @ ${n}`);
        vi.unstubAllGlobals();
      }
    }
    const known = Object.keys(KNOWN);
    const fresh = leaks.filter((l) => !known.includes(l));
    const fixed = known.filter((k) => !leaks.includes(k));
    expect({ newLeaks: fresh, fixedRemoveFromKnown: fixed }).toEqual({ newLeaks: [], fixedRemoveFromKnown: [] });
  });
});
