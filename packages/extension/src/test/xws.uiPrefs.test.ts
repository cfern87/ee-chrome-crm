// UI preferences follow the person: written to Personal whichever workspace is
// open, newest choice wins every merge, and choices made before they synced are
// handed over without outranking a real one.

import { describe, it, expect, afterEach, vi } from 'vitest';
import { bootBackground, storeOf, conv, type Harness } from './bgHarness';
import { mergeSettings, mergeSettingsWithBase, type SettingsBag } from '../settingsMerge';
import { IGNORED_DUPLICATE_COLLECTION, applyUiMutation, readUiPref, type UiMutation } from '../uiPrefs';

const sort = (value: string, at: number) => ({ 'ui:savedSearchSort': { value, at } });
const ignoredIn = (settings: SettingsBag) => IGNORED_DUPLICATE_COLLECTION.readAll(settings).map((r) => r.id).sort();
const ignore = (key: string, at: number, ignored = true): UiMutation => ({ op: 'setDuplicateIgnored', key, ignored, at });
const apply = (settings: SettingsBag, ...mutations: UiMutation[]) => mutations.reduce(applyUiMutation, settings);

afterEach(() => { vi.unstubAllGlobals(); });

const send = (h: Harness, ...mutations: UiMutation[]) => h.send({
  type: 'MUTATE_STORE', payload: { mutations, workspace: 'personal', here: true },
});
const choose = (h: Harness, value: string, at: number) => send(h, { op: 'setUiPref', name: 'savedSearchSort', value, at });

describe('UI preferences', () => {
  it('chosen with a team open, are saved to Personal and not the team', async () => {
    const h = await bootBackground({ personal: storeOf([conv('1')]), teams: { acme: storeOf([conv('2')]) }, active: 'acme' });
    const res: any = await send(h, { op: 'setUiPref', name: 'railCollapsed', value: true, at: 500 }, ignore('name:1|2', 500));
    expect(res.success).toBe(true);
    expect(readUiPref(h.personal().settings, 'railCollapsed')).toEqual({ value: true, at: 500 });
    expect(ignoredIn(h.personal().settings)).toEqual(['name:1|2']);
    expect(h.team().settings['ui:railCollapsed']).toBeUndefined();
    expect(ignoredIn(h.team().settings)).toEqual([]);
  });

  it('are not undone by an older choice, or a whole-store save read before them', async () => {
    const h = await bootBackground({ personal: storeOf([conv('1')]) });
    const stale = h.personal();
    await choose(h, 'az', 500);
    await send(h, ignore('name:1|2', 500));
    await choose(h, 'manual', 400);
    expect(h.personal().settings).toMatchObject(sort('az', 500));

    await h.send({ type: 'SET_STORE', payload: stale });
    await h.send({ type: 'SET_STORE', payload: { ...stale, settings: sort('manual', 100) } });
    expect(h.personal().settings).toMatchObject(sort('az', 500));
    expect(ignoredIn(h.personal().settings)).toEqual(['name:1|2']);
  });

  it('merge to the newest choice whichever computer holds it', () => {
    const older = sort('manual', 100);
    const newer = sort('az', 200);
    expect(mergeSettings(newer, older)).toMatchObject(newer);
    expect(mergeSettings(older, newer)).toMatchObject(newer);
    expect(mergeSettings(newer, {})).toMatchObject(newer);
    // Legacy sync: this computer "changed" the key, but to an older choice.
    expect(mergeSettingsWithBase({}, older, newer)).toMatchObject(newer);
  });

  it('keep ignored suggestions from both computers, and a restore on either', () => {
    const laptop = apply({}, ignore('a', 100), ignore('shared', 100));
    const desktop = apply({}, ignore('b', 200), ignore('shared', 100));
    const both = mergeSettings(laptop, desktop);
    expect(ignoredIn(both)).toEqual(['a', 'b', 'shared']);

    const restored = apply(both, ignore('shared', 300, false));
    expect(ignoredIn(mergeSettings(restored, desktop))).toEqual(['a', 'b']);
    expect(ignoredIn(mergeSettings(desktop, restored))).toEqual(['a', 'b']);
    // Ignored again later, it stays ignored.
    expect(ignoredIn(mergeSettings(apply(restored, ignore('shared', 400)), restored))).toContain('shared');
  });

  it('take a choice handed over from one computer only where nothing newer is known', () => {
    const seed = 1.7;
    const chosen = apply(sort('az', 200), ignore('x', 100), ignore('x', 300, false));
    const after = apply(chosen, { op: 'setUiPref', name: 'savedSearchSort', value: 'manual', at: seed }, ignore('x', seed), ignore('y', seed));
    expect(readUiPref(after, 'savedSearchSort')?.value).toBe('az');
    expect(ignoredIn(after)).toEqual(['y']);
  });

  it('drop the oldest ignored suggestion when the list is full', () => {
    const { max } = IGNORED_DUPLICATE_COLLECTION;
    let settings: SettingsBag = {};
    for (let i = 0; i < max; i++) settings = apply(settings, ignore(`k${i}`, 100 + i));
    settings = apply(settings, ignore('newest', 5000));
    expect(ignoredIn(settings)).toHaveLength(max);
    expect(ignoredIn(settings)).toContain('newest');
    expect(ignoredIn(settings)).not.toContain('k0');
    // Something older than all of them is not worth losing one for.
    expect(apply(settings, ignore('ancient', 1))).toBe(settings);
  });
});
