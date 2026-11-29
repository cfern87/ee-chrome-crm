// The saved-search sort choice follows the person: it is written to Personal
// whichever workspace is open, and the newest choice wins every merge.

import { describe, it, expect, afterEach, vi } from 'vitest';
import { bootBackground, storeOf, conv, type Harness } from './bgHarness';
import { mergeSettings, mergeSettingsWithBase } from '../settingsMerge';

const sort = (mode: 'manual' | 'az', at: number) => ({ savedSearchSort: { mode, at } });

afterEach(() => { vi.unstubAllGlobals(); });

const choose = (h: Harness, mode: 'manual' | 'az', at: number) => h.send({
  type: 'MUTATE_STORE',
  payload: { mutations: [{ op: 'setSavedSearchSort', mode, at }], workspace: 'personal', here: true },
});

describe('saved search sort', () => {
  it('chosen with a team open, is saved to Personal and not the team', async () => {
    const h = await bootBackground({ personal: storeOf([conv('1')]), teams: { acme: storeOf([conv('2')]) }, active: 'acme' });
    const res: any = await choose(h, 'az', 500);
    expect(res.success).toBe(true);
    expect(h.personal().settings).toMatchObject(sort('az', 500));
    expect(h.team().settings.savedSearchSort).toBeUndefined();
  });

  it('is not undone by an older choice, or a whole-store save read before it', async () => {
    const h = await bootBackground({ personal: storeOf([conv('1')]) });
    const stale = h.personal();
    await choose(h, 'az', 500);
    await choose(h, 'manual', 400);
    expect(h.personal().settings).toMatchObject(sort('az', 500));

    await h.send({ type: 'SET_STORE', payload: stale });
    await h.send({ type: 'SET_STORE', payload: { ...stale, settings: sort('manual', 100) } });
    expect(h.personal().settings).toMatchObject(sort('az', 500));
  });

  it('merges to the newest choice whichever computer holds it', () => {
    const older = sort('manual', 100);
    const newer = sort('az', 200);
    expect(mergeSettings(newer, older)).toMatchObject(newer);
    expect(mergeSettings(older, newer)).toMatchObject(newer);
    expect(mergeSettings(newer, {})).toMatchObject(newer);
    // Legacy sync: this computer "changed" the key, but to an older choice.
    expect(mergeSettingsWithBase({}, older, newer)).toMatchObject(newer);
  });
});
