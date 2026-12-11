// "Enroll in conversation flow" run by the background, not a pressed button:
// each person is queued one of the split test's messages, recorded with that
// same one, and a second run messages nobody.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { bootBackground, conv, storeOf, actionSettings, campaigns } from './test/bgHarness';
import { newGroup } from './search';
import { writeTrackers } from './tracker';
import { writeTemplates } from './templates';

vi.setConfig({ testTimeout: 30_000 });
afterEach(() => { vi.unstubAllGlobals(); });

describe('an enroll action in the background', () => {
  it('queues the first message once per person and puts them in the flow', async () => {
    const ids = Array.from({ length: 12 }, (_, i) => `1000${i}`);
    let settings: any = await actionSettings({}, [{ id: 'auto1', name: 'Start flow', kind: 'search', savedSearchId: 's1', steps: [{ kind: 'trackerEnroll', trackerId: 'f1' }] }]);
    settings = writeTrackers(settings, [{
      id: 'f1', name: 'Sales', startNodeId: 'o', order: 0, createdAt: 1, responses: [],
      nodes: [{ id: 'o', kind: 'message', title: 'Opener', variants: [{ id: 'a', name: 'Message A', templateId: 'ta' }, { id: 'b', name: 'Message B', templateId: 'tb' }] }],
    }], 1);
    settings = writeTemplates(settings, [
      { id: 'ta', name: 'A', body: '{Hey|Hi}, a project?', order: 0, createdAt: 1 },
      { id: 'tb', name: 'B', body: '{Hey|Hi}, a book?', order: 1, createdAt: 1 },
    ], 1);
    const h = await bootBackground({
      personal: storeOf(ids.map((id) => conv(id)), {
        savedSearches: { s1: { id: 's1', name: 'All', order: 0, createdAt: 1, updatedAt: 1, query: newGroup('and', []) } },
        settings,
      }),
    });
    h.set('facebook_crm_send_queue', { ...h.get('facebook_crm_send_queue'), paused: true });
    const run = async () => {
      const before = h.get('facebook_crm_automation_runs')?.auto1?.finishedAt || 0;
      await h.send({ type: 'RUN_AUTOMATION', payload: { automationId: 'auto1' } });
      for (let i = 0; i < 80; i++) {
        await h.settle(50);
        const r = h.get('facebook_crm_automation_runs')?.auto1;
        if (r?.finishedAt && r.finishedAt > before && !r.running) return r;
      }
      throw new Error('run never finished');
    };

    const first = await run();
    expect(first.error).toBeUndefined();
    expect(first.messaged).toBe(12);
    const queued = campaigns(h).flatMap((c) => c.recipients.map((r) => ({ id: r.threadId, text: r.renderedMessage })));
    expect(queued.map((q) => q.id).sort()).toEqual([...ids].sort());
    expect(campaigns(h).map((c) => c.name).sort()).toEqual(['Start flow — Sales · Opener (Message A)', 'Start flow — Sales · Opener (Message B)']);
    for (const q of queued) {
      expect(q.text).toMatch(/^(Hey|Hi), a (project|book)\?$/);
      const tx = h.personal().conversations[q.id].trackers!.f1.log.find((e) => e.k === 'tx') as { a?: string };
      expect(tx.a || 'a').toBe(q.text!.includes('book') ? 'b' : 'a');
    }

    await run();
    expect(campaigns(h).flatMap((c) => c.recipients)).toHaveLength(12);
  });
});
