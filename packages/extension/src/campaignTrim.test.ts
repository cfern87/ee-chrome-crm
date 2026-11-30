// The history cap (MAX_CAMPAIGNS) only ever ages out FINISHED campaigns. A
// scheduled, running or paused one still has messages to send, however many
// newer campaigns there are.

import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  CAMPAIGNS_KEY, MAX_CAMPAIGNS, MAX_RUNS_PER_ACTION, createCampaign, loadCampaigns, mergeCampaignLists,
  replaceCampaigns, saveCampaigns, type Campaign, type CampaignStatus,
} from './campaigns';

const LIVE: CampaignStatus[] = ['scheduled', 'running', 'paused'];

function camp(id: string, createdAt: number, status: CampaignStatus, completedAt?: number): Campaign {
  const c = createCampaign({ template: 'hi', recipients: [{ threadId: `t-${id}`, participantName: id }] });
  const done = status === 'completed' || status === 'cancelled';
  return { ...c, id, createdAt, status, ...(done ? { completedAt: completedAt ?? createdAt } : {}) };
}

/** `n` finished campaigns, f0 the oldest, all created from `from` on. */
function finished(n: number, from = 1000): Campaign[] {
  return Array.from({ length: n }, (_, i) => camp(`f${i}`, from + i, i % 2 ? 'cancelled' : 'completed'));
}

const ids = (list: Campaign[]) => list.map((c) => c.id);

let local: Record<string, unknown>;

beforeEach(() => {
  local = {};
  vi.stubGlobal('chrome', {
    runtime: {},
    storage: {
      local: {
        get: (key: string, cb: (res: Record<string, unknown>) => void) => cb({ [key]: local[key] }),
        set: (items: Record<string, unknown>, cb: () => void) => { Object.assign(local, structuredClone(items)); cb(); },
      },
    },
  });
});

const writers: Array<[string, (list: Campaign[]) => Promise<Campaign[]>]> = [
  ['saveCampaigns', async (list) => { await saveCampaigns(list); return loadCampaigns(); }],
  ['replaceCampaigns', async (list) => { await replaceCampaigns(list); return local[CAMPAIGNS_KEY] as Campaign[]; }],
  ['mergeCampaignLists', async (list) => mergeCampaignLists(list, [])],
];

describe.each(writers)('%s history cap', (_name, write) => {
  it('keeps unfinished campaigns older than the cap', async () => {
    const old = LIVE.map((status, i) => camp(status, i + 1, status));
    const kept = ids(await write([...old, ...finished(MAX_CAMPAIGNS + 5)]));
    for (const c of old) expect(kept).toContain(c.id);
  });

  it('keeps every unfinished campaign even when there are more than the cap', async () => {
    const live = Array.from({ length: MAX_CAMPAIGNS + 10 }, (_, i) => camp(`l${i}`, i + 1, 'scheduled'));
    expect(await write(live)).toHaveLength(MAX_CAMPAIGNS + 10);
  });

  it('still trims finished campaigns to the cap, oldest first, newest-created order', async () => {
    const live = camp('live', 1, 'running');
    const kept = ids(await write([live, ...finished(MAX_CAMPAIGNS + 3)]));
    const expected = ids(finished(MAX_CAMPAIGNS + 3)).slice(3).reverse();
    expect(kept).toEqual([...expected, 'live']);
  });

  // The trimmed list is what goes to Drive. If ending an old campaign dropped it
  // on the spot, Drive's still-live copy would bring it back and it would send.
  it('keeps a long-waiting campaign that has only just finished', async () => {
    const late = camp('late', 1, 'cancelled', 999_999);
    const kept = ids(await write([late, ...finished(MAX_CAMPAIGNS)]));
    expect(kept).toContain('late');
    expect(kept).not.toContain('f0');
    expect(kept).toHaveLength(MAX_CAMPAIGNS);
  });
});

describe('merging across machines', () => {
  it('gives the same list whichever side comes first, including on timestamp ties', () => {
    const tied = Array.from({ length: MAX_CAMPAIGNS + 4 }, (_, i) => camp(`c${String(i).padStart(2, '0')}`, 500, 'completed'));
    const a = [...tied.slice(0, 30), camp('waiting', 1, 'scheduled')];
    const b = [...tied.slice(30)].reverse();
    expect(ids(mergeCampaignLists(a, b))).toEqual(ids(mergeCampaignLists(b, a)));
    expect(ids(mergeCampaignLists(a, b))).toContain('waiting');
  });

  it('a cancellation reaches the machine that still has the old campaign scheduled', () => {
    const stale = { ...camp('old', 1, 'scheduled'), updatedAt: 10 };
    const cancelled = { ...camp('old', 1, 'cancelled', 999_999), updatedAt: 20 };
    const here = mergeCampaignLists([cancelled], finished(MAX_CAMPAIGNS));
    const merged = mergeCampaignLists([stale], here);
    expect(merged.find((c) => c.id === 'old')?.status).toBe('cancelled');
  });
});

// Past sends counts an action's runs as one entry, holding its newest runs.
const run = (id: string, action: string, at: number, workspace = 'personal'): Campaign => ({ ...camp(id, at, 'completed'), automationId: action, workspace });

describe.each(writers)('%s history cap, by entry', (_name, write) => {
  it('keeps an action’s newest runs only, and counts the action once', async () => {
    const runs = Array.from({ length: MAX_RUNS_PER_ACTION + 5 }, (_, i) => run(`r${i}`, 'a1', 5000 + i));
    const kept = ids(await write([...runs, ...finished(MAX_CAMPAIGNS - 1)]));
    expect(kept.filter((id) => id.startsWith('r')).sort()).toEqual(runs.slice(5).map((c) => c.id).sort());
    expect(kept.filter((id) => id.startsWith('f'))).toHaveLength(MAX_CAMPAIGNS - 1);
  });

  it('drops an action whole once 50 newer entries exist, as recent as its latest run', async () => {
    // a1 last ran before every one-off; a2 last ran after them.
    const a1 = [run('x1', 'a1', 100), run('x2', 'a1', 200)];
    const a2 = [run('y1', 'a2', 100), run('y2', 'a2', 99_000)];
    const kept = ids(await write([...a1, ...a2, ...finished(MAX_CAMPAIGNS - 1)]));
    expect(kept).not.toContain('x1');
    expect(kept).not.toContain('x2');
    expect(kept).toContain('y1');
    expect(kept).toContain('y2');
  });

  it('keeps the same action in two workspaces as two entries', async () => {
    const runs = [...Array.from({ length: MAX_RUNS_PER_ACTION }, (_, i) => run(`p${i}`, 'a1', 5000 + i)),
      ...Array.from({ length: MAX_RUNS_PER_ACTION }, (_, i) => run(`q${i}`, 'a1', 5000 + i, 'acme'))];
    expect(await write(runs)).toHaveLength(2 * MAX_RUNS_PER_ACTION);
  });
});
