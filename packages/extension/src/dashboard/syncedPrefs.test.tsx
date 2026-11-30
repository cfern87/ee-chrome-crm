// @vitest-environment jsdom
// The dashboard's preference hooks against a fake extension: first paint, sync
// from elsewhere, saving, and the one-time hand-over of per-computer choices.
import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EMPTY_STORE, STORAGE_KEY } from '../storage';
import { resetSyncedPrefs, useIgnoredDuplicates, useSyncedPref } from '../ui/prefs';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLDivElement;
let local: Record<string, any>;
let sent: any[];
let changeListeners: Array<(changes: any, area: string) => void>;

const mutationsSent = () => sent.flatMap((m) => m.payload.mutations);
/** Personal rewritten on this computer, as a sync from another one does. */
const arrive = (settings: object) => act(async () => {
  local[STORAGE_KEY] = { ...EMPTY_STORE, settings };
  changeListeners.forEach((l) => l({ [STORAGE_KEY]: { newValue: local[STORAGE_KEY] } }, 'local'));
});
const settle = () => act(() => new Promise<void>((r) => setTimeout(r, 30)));

beforeEach(() => {
  resetSyncedPrefs();
  window.localStorage.clear();
  local = {};
  sent = [];
  changeListeners = [];
  (globalThis as any).chrome = {
    runtime: { id: 'test', lastError: undefined, sendMessage: (m: any, cb: (r: unknown) => void) => { sent.push(m); cb({ success: true }); } },
    storage: {
      local: {
        get: (k: string, cb: (r: unknown) => void) => cb(k in local ? { [k]: local[k] } : {}),
        set: (v: object, cb?: () => void) => { Object.assign(local, v); cb?.(); },
      },
      sync: { get: (_k: unknown, cb: (r: unknown) => void) => cb({}), set: (_v: unknown, cb?: () => void) => cb?.() },
      onChanged: {
        addListener: (l: (changes: any, area: string) => void) => changeListeners.push(l),
        removeListener: (l: unknown) => { changeListeners = changeListeners.filter((x) => x !== l); },
      },
    },
  };
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

let api: {
  width: number; setWidth: (n: number) => void;
  tab: string; setTab: (t: string) => void;
  dups: ReturnType<typeof useIgnoredDuplicates>;
};
function Probe() {
  const [width, setWidth] = useSyncedPref<number>('contactListWidth', 340);
  const [tab, setTab] = useSyncedPref<string>('settingsView', 'account', { follow: false });
  const dups = useIgnoredDuplicates();
  api = { width, setWidth, tab, setTab, dups };
  return null;
}
const mount = async () => { await act(async () => { root.render(<Probe />); }); await settle(); };

describe('synced preferences', () => {
  it('paint from the copy on this computer, then show the synced value', async () => {
    window.localStorage.setItem('crm.ui.contactListWidth', '400');
    local[STORAGE_KEY] = { ...EMPTY_STORE, settings: { 'ui:contactListWidth': { value: 500, at: Date.now() } } };
    await mount();
    expect(api.width).toBe(500);
    expect(window.localStorage.getItem('crm.ui.contactListWidth')).toBe('500');
    expect(sent).toEqual([]);
  });

  it('follow another computer, except for which tab the user is on', async () => {
    local[STORAGE_KEY] = { ...EMPTY_STORE };
    await mount();
    await arrive({ 'ui:contactListWidth': { value: 420, at: 100 }, 'ui:settingsView': { value: 'data', at: 100 } });
    expect(api.width).toBe(420);
    expect(api.tab).toBe('account');
  });

  it('save a change to Personal once, and ignore a value of the wrong type', async () => {
    local[STORAGE_KEY] = { ...EMPTY_STORE, settings: { 'ui:contactListWidth': { value: 'wide', at: 100 } } };
    await mount();
    expect(api.width).toBe(340);
    await act(async () => { api.setWidth(460); });
    await act(async () => { api.setWidth(460); });
    expect(api.width).toBe(460);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: 'MUTATE_STORE', payload: { workspace: 'personal', here: true } });
    expect(mutationsSent()).toEqual([{ op: 'setUiPref', name: 'contactListWidth', value: 460, at: expect.any(Number) }]);
  });

  it('hand over this computer’s old choices where none is saved yet', async () => {
    window.localStorage.setItem('crm.ui.contactListWidth', '400');
    window.localStorage.setItem('crm.ui.railCollapsed', 'true');
    window.localStorage.setItem('crm.ui.ignoredDuplicates', '["name:1|2"]');
    local[STORAGE_KEY] = { ...EMPTY_STORE, settings: { 'ui:railCollapsed': { value: false, at: 100 } } };
    await mount();
    expect(mutationsSent()).toEqual([
      { op: 'setUiPref', name: 'contactListWidth', value: 400, at: expect.any(Number) },
      { op: 'setDuplicateIgnored', key: 'name:1|2', ignored: true, at: expect.any(Number) },
    ]);
    // Stamped far below any real choice's time.
    for (const m of mutationsSent()) expect(m.at).toBeLessThan(1e7);
    expect(api.dups.ignored.has('name:1|2')).toBe(true);
    expect(window.localStorage.getItem('crm.ui.ignoredDuplicates')).toBeNull();
    expect(window.localStorage.getItem('crm.ui.railCollapsed')).toBe('false');
  });

  it('show an ignore and a restore at once', async () => {
    local[STORAGE_KEY] = { ...EMPTY_STORE };
    await mount();
    await act(async () => { api.dups.setIgnored('name:3|4', true); });
    expect(api.dups.ignored.has('name:3|4')).toBe(true);
    // A read from before the save landed doesn't take it off the screen.
    await arrive({});
    expect(api.dups.ignored.has('name:3|4')).toBe(true);
    await new Promise((r) => setTimeout(r, 2));
    await act(async () => { api.dups.setIgnored('name:3|4', false); });
    expect(api.dups.ignored.has('name:3|4')).toBe(false);
  });
});
