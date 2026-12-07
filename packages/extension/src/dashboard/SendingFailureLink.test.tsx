// The Sending tab's campaign card links its failures to the send log in Past
// sends. Before this, a campaign showing "❌ 3 errors" while it sent gave no
// route to why: you switched tabs and hunted for the campaign by hand.

import React from 'react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { ActiveCampaignsView } from './Campaigns';
import { createCampaign, defaultQueueState, type Campaign } from '../campaigns';

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => { root?.unmount(); });
  container?.remove();
  root = null;
  container = null;
});

function running(statuses: Array<'sent' | 'error' | 'pending'>): Campaign {
  const c = createCampaign({
    template: 'Hi', name: 'Spring promo',
    recipients: statuses.map((_, i) => ({ threadId: `t${i}`, participantName: `Person ${i}`, chatUrl: `https://www.facebook.com/messages/t/t${i}/` })),
  });
  return {
    ...c,
    status: 'running',
    recipients: c.recipients.map((r, i) => ({ ...r, status: statuses[i], ...(statuses[i] === 'error' ? { error: 'boom' } : {}) })),
  } as Campaign;
}

function render(c: Campaign, onOpenFailure?: (f: { campaignId: string; threadId: string }) => void) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <ActiveCampaignsView
        campaigns={[c]} queue={defaultQueueState()} machines={null}
        onChanged={() => {}} onViewHistory={() => {}} onCompose={() => {}} onOpenFailure={onOpenFailure}
      />,
    );
  });
  return container;
}

const logLink = (el: HTMLElement) => [...el.querySelectorAll('button')].find((b) => /view log/i.test(b.textContent || ''));

describe('Sending tab: failed sends link to the log', () => {
  it('opens Past sends at the first failed recipient', () => {
    const c = running(['sent', 'error', 'error', 'pending']);
    const open = vi.fn();
    const el = render(c, open);
    const link = logLink(el);
    expect(link?.textContent).toMatch(/2 errors/);
    act(() => { link!.click(); });
    expect(open).toHaveBeenCalledWith({ campaignId: c.id, threadId: 't1' });
  });

  it('shows no link when nothing has failed', () => {
    const el = render(running(['sent', 'pending']), vi.fn());
    expect(logLink(el)).toBeUndefined();
    expect(el.textContent).toMatch(/0 errors/);
  });
});
