// A campaign aged out of history on one machine must stay gone. Another machine
// that went offline holding it unfinished must not merge it back in and send it
// to people who have already had the message.
//
// Runs the real syncQueueNow between two machines that share one fake Drive.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const drive = vi.hoisted(() => ({ doc: null as unknown }));

vi.mock('./drive', () => ({
  CAMPAIGNS_FILE_NAME: 'crm-campaigns.json',
  readJsonDoc: async () => (drive.doc ? { data: structuredClone(drive.doc) } : null),
  writeJsonDoc: async (_name: string, data: unknown) => { drive.doc = structuredClone(data); },
}));
vi.mock('./storage', async (original) => ({
  ...(await original<typeof import('./storage')>()),
  isDriveEnabled: async () => true,
}));
vi.mock('./devices', async (original) => ({
  ...(await original<typeof import('./devices')>()),
  getDeviceId: async () => 'device',
  getCachedPresence: async () => ({}),
  heartbeat: async () => ({}),
}));

import {
  CAMPAIGNS_TRIMMED_KEY, MAX_CAMPAIGNS, MAX_TRIMMED, createCampaign, loadCampaigns, loadQueue, loadTrimmed,
  mergeCampaigns, mergeTrimmed, pickNext, saveCampaigns, type Campaign, type CampaignStatus,
} from './campaigns';
import { syncQueueNow, type CampaignDoc } from './queueSync';

type Machine = Record<string, unknown>;

let local: Machine;
const on = (machine: Machine) => { local = machine; };

beforeEach(() => {
  drive.doc = null;
  // Edits are ordered by their millisecond stamps, and a tie goes to Drive's
  // copy. Real edits have a network round trip between them; here several fit in
  // one millisecond, so a finish could lose to the copy it replaced. Every
  // reading of the clock is later than the last.
  let clock = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => ++clock);
  vi.stubGlobal('chrome', {
    runtime: {},
    storage: {
      local: {
        get: (key: string, cb: (res: Machine) => void) => cb({ [key]: structuredClone(local[key]) }),
        set: (items: Machine, cb: () => void) => { Object.assign(local, structuredClone(items)); cb(); },
      },
    },
  });
});

afterEach(() => { vi.restoreAllMocks(); });

function camp(id: string, createdAt: number, status: CampaignStatus): Campaign {
  const c = createCampaign({ template: 'hi', recipients: [{ threadId: `t-${id}`, participantName: id }] });
  return { ...c, id, createdAt, status };
}

function finish(c: Campaign, completedAt: number): Campaign {
  return {
    ...c,
    status: 'completed',
    completedAt,
    cursor: c.recipients.length,
    recipients: c.recipients.map((r) => ({ ...r, status: 'sent', sentAt: completedAt })),
  };
}

const find = (list: Campaign[]) => list.find((c) => c.id === 'old');
const driveCampaigns = () => (drive.doc as CampaignDoc).campaigns;

describe.each<CampaignStatus>(['running', 'paused', 'scheduled'])(
  'a machine returning with a %s campaign that has since been trimmed',
  (status) => {
    async function scenario() {
      const a: Machine = {};
      const b: Machine = {};

      on(a);
      await saveCampaigns([camp('old', 1, status)]);
      await syncQueueNow();
      on(b);
      await syncQueueNow();
      expect(find(await loadCampaigns())?.status).toBe(status);

      // B is offline from here. A finishes the campaign...
      on(a);
      await saveCampaigns([finish(find(await loadCampaigns())!, 100)]);
      await syncQueueNow();
      // ...and then enough newer ones to age it out.
      const newer = Array.from({ length: MAX_CAMPAIGNS }, (_, i) => finish(camp(`f${i}`, 200 + i, 'running'), 300 + i));
      await saveCampaigns([...(await loadCampaigns()), ...newer]);
      await syncQueueNow();
      expect(find(driveCampaigns())).toBeUndefined();

      return { a, b };
    }

    it('drops its stale copy instead of keeping it to send', async () => {
      const { b } = await scenario();
      on(b);
      await syncQueueNow();
      expect(find(await loadCampaigns())).toBeUndefined();
      expect(pickNext(await loadCampaigns(), await loadQueue())).toBeNull();
    });

    it('does not hand it back to Drive or to the machine that trimmed it', async () => {
      const { a, b } = await scenario();
      on(b);
      await syncQueueNow();
      expect(find(driveCampaigns())).toBeUndefined();
      on(a);
      await syncQueueNow();
      expect(find(await loadCampaigns())).toBeUndefined();
    });
  },
);

describe('the record of trimmed campaigns', () => {
  const record = (n: number, from: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`c${from + i}`, from + i]));

  it('merges the same either way round, keeping the most recently ended', () => {
    const a = { ...record(MAX_TRIMMED, 0), same: 5 };
    const b = { ...record(10, MAX_TRIMMED), same: 9_999 };
    const merged = mergeTrimmed(a, b);
    expect(JSON.stringify(merged)).toBe(JSON.stringify(mergeTrimmed(b, a)));
    expect(Object.keys(merged)).toHaveLength(MAX_TRIMMED);
    expect(merged.same).toBe(9_999);
    expect(merged).toHaveProperty(`c${MAX_TRIMMED + 9}`);
    expect(merged).not.toHaveProperty('c0');
  });

  it('drops a listed campaign from either side, however recently that copy changed', () => {
    const stale = { ...camp('old', 1, 'paused'), updatedAt: Number.MAX_SAFE_INTEGER };
    expect(mergeCampaigns([stale], [], { old: 1 }).campaigns).toEqual([]);
    expect(mergeCampaigns([], [stale], { old: 1 }).campaigns).toEqual([]);
  });

  it('refuses a list loaded before the sync that dropped the campaign', async () => {
    on({ [CAMPAIGNS_TRIMMED_KEY]: { old: 1 } });
    await saveCampaigns([camp('old', 1, 'running')]);
    expect(await loadCampaigns()).toEqual([]);
  });

  // A build without the record rewrites the document and leaves the field out.
  it('is put back on Drive after an older build writes without it', async () => {
    on({});
    await saveCampaigns(Array.from({ length: MAX_CAMPAIGNS + 1 }, (_, i) => finish(camp(`f${i}`, i, 'running'), 100 + i)));
    await syncQueueNow();
    expect((drive.doc as CampaignDoc).trimmed).toEqual({ f0: 100 });

    delete (drive.doc as Partial<CampaignDoc>).trimmed;
    await syncQueueNow();
    expect((drive.doc as CampaignDoc).trimmed).toEqual({ f0: 100 });
    expect(await loadTrimmed()).toEqual({ f0: 100 });
  });
});
