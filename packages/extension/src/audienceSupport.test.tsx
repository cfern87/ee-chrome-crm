// @vitest-environment jsdom
// A scheduled campaign is flagged when another computer is too old to send it.

import React from 'react';
import { describe, it, expect, afterEach } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { audienceSupport } from './audienceSupport';
import { ScheduledCampaignCard } from './dashboard/Campaigns';
import { createCampaign, type CampaignAudience } from './campaigns';
import { newGroup } from './search';
import { EMPTY_STORE } from './storage';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const filtered: CampaignAudience = { kind: 'filtered', filter: newGroup('and', []) };
const device = (id: string, version?: string) => ({ id, name: `PC ${id}`, version, lastSeenAt: Date.now() });
const machines = (devices: ReturnType<typeof device>[], senderId = 'me') =>
  ({ syncEnabled: true, selfId: 'me', senderId, devices });

describe('audienceSupport', () => {
  it('names the other computers that are too old', () => {
    const m = machines([device('me', '1.4.100'), device('a', '1.4.185'), device('b', '1.4.186'), device('c', '1.5.0'), device('d')]);
    expect(audienceSupport(filtered, m)!.outdated.map((d) => d.id)).toEqual(['a', 'd']);
    expect(audienceSupport(filtered, m)!.sender).toBeUndefined();
    expect(audienceSupport(filtered, { ...m, senderId: 'a' })!.sender?.id).toBe('a');
  });

  it('says nothing when it does not apply', () => {
    const old = machines([device('a', '1.4.1')]);
    expect(audienceSupport({ kind: 'savedSearch', savedSearchId: 's' }, old)).toBeNull();
    expect(audienceSupport(filtered, { ...old, syncEnabled: false })).toBeNull();
    expect(audienceSupport(filtered, machines([device('b', '1.4.200')]))).toBeNull();
    expect(audienceSupport(filtered, null)).toBeNull();
  });
});

describe('scheduled card', () => {
  let root: Root | null = null;
  let el: HTMLDivElement;
  afterEach(() => { act(() => { root?.unmount(); }); el.remove(); });
  const render = (m: ReturnType<typeof machines>) => {
    const campaign = createCampaign({ template: 'Hi', recipients: [], startAt: Date.now() + 3600_000, audience: filtered });
    el = document.createElement('div');
    document.body.appendChild(el);
    root = createRoot(el);
    act(() => { root!.render(<ScheduledCampaignCard campaign={campaign} store={EMPTY_STORE} machines={m as any} onChanged={() => {}} />); });
    return el.querySelector('[role="alert"]')?.textContent || '';
  };

  it('warns when an older computer could take over', () => {
    expect(render(machines([device('a', '1.4.180')]))).toContain('PC a (v1.4.180) is too old');
  });

  it('says it will not send when the sending computer is the old one', () => {
    expect(render(machines([device('a', '1.4.180')], 'a'))).toContain('won’t send as things are');
  });
});
