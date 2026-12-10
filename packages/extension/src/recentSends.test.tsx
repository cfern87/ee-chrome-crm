// Each campaign card previews its last few sends — outcome, who, and when —
// so how a campaign is going shows without opening Past sends.

import React from 'react';
import { describe, it, expect, afterEach } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { ActiveCampaignsView, RecentSends } from './dashboard/Campaigns';
import { createCampaign, defaultQueueState, recentSends, type Campaign, type CampaignRecipient } from './campaigns';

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
  root = null; container = null;
});

const T0 = Date.now() - 60 * 60 * 1000;

function campaign(rows: Array<Partial<CampaignRecipient>>): Campaign {
  const c = createCampaign({
    template: 'Hi', name: 'Spring promo',
    recipients: rows.map((_, i) => ({ threadId: `t${i}`, participantName: `Person ${i}` })),
  });
  return { ...c, status: 'running', recipients: c.recipients.map((r, i) => ({ ...r, ...rows[i] })) } as Campaign;
}

function render(node: React.ReactElement) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => { root!.render(node); });
  return container;
}

describe('recentSends', () => {
  it('lists finished sends newest first, sent and failed alike, capped at the limit', () => {
    const c = campaign([
      { status: 'sent', sentAt: T0 + 1000 },
      { status: 'error', failedAt: T0 + 5000, error: 'boom' },
      { status: 'pending' },
      { status: 'sent', sentAt: T0 + 3000 },
      { status: 'sent', sentAt: T0 + 4000 },
      { status: 'sent', sentAt: T0 + 2000 },
      { status: 'sent', sentAt: T0 + 6000 },
      { status: 'sending' },
    ]);
    expect(recentSends(c).map((x) => x.recipient.threadId)).toEqual(['t6', 't1', 't4', 't3', 't5']);
    expect(recentSends(c, 3)).toHaveLength(3);
  });

  it('skips sends with no time to place them by', () => {
    const c = campaign([{ status: 'error', error: 'old' }, { status: 'sent' }]);
    expect(recentSends(c)).toEqual([]);
  });
});

describe('RecentSends on the campaign card', () => {
  it('shows the last sends with status, name and time on the Sending tab card', () => {
    const c = campaign([
      { status: 'sent', sentAt: T0 },
      { status: 'error', failedAt: T0 + 60_000, error: 'Not delivered' },
      { status: 'pending' },
    ]);
    const el = render(
      <ActiveCampaignsView campaigns={[c]} queue={defaultQueueState()} machines={null}
        onChanged={() => {}} onViewHistory={() => {}} onCompose={() => {}} />,
    );
    const rows = [...el.querySelectorAll('[data-testid="recent-send"]')].map((r) => r.textContent || '');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatch(/^Failed.*Person 1.*Not delivered/);
    expect(rows[0]).toMatch(/ago/);
    expect(rows[1]).toMatch(/^Sent.*Person 0/);
  });

  it('renders nothing before anything has been sent', () => {
    const el = render(<RecentSends campaign={campaign([{ status: 'pending' }])} />);
    expect(el.querySelector('[data-testid="recent-sends"]')).toBeNull();
  });
});
