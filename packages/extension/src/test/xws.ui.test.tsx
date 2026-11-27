// Phase 6: what the dashboard SHOWS when a campaign belongs to a workspace
// other than the open one (F13). The open store is Personal; the campaign is
// team "acme"'s. F#/N# ids: docs/TEAM_CROSS_WORKSPACE_REVIEW.md.

import React from 'react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { ScheduledCampaignCard, CampaignHistoryCard, ActiveCampaignsView } from '../dashboard/Campaigns';
import { createCampaign, defaultQueueState, type Campaign } from '../campaigns';
import { storeOf, conv, bug } from './bgHarness';

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

/** Open a collapsed card (its header row toggles it). */
function expand(el: HTMLElement) {
  // The ▸ marker sits inside the clickable header; a click on it bubbles up.
  const marker = [...el.querySelectorAll<HTMLElement>('span')].find((n) => n.textContent === '▸');
  act(() => { marker!.click(); });
}

function render(el: React.ReactElement) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => { root!.render(el); });
  return container;
}

afterEach(() => {
  act(() => { root?.unmount(); });
  container?.remove();
  root = null;
  container = null;
  vi.unstubAllGlobals();
});

// Personal (open) has three people tagged "client"; acme has one.
const personal = { ...storeOf([conv('p1', { tags: ['client'] }), conv('p2', { tags: ['client'] }), conv('p3', { tags: ['client'] }), conv('x', { tags: ['client'], profileUrl: 'https://www.facebook.com/personal.copy' })]), workspace: 'personal' };

function acmeCampaign(over: Partial<Campaign> = {}): Campaign {
  const c = createCampaign({
    template: 'Hi', workspace: 'acme', workspaceName: 'acme', name: 'Follow-up',
    recipients: [{ threadId: 'x', participantName: 'Xavier', chatUrl: 'https://www.facebook.com/messages/t/x/' }],
  });
  return { ...c, ...over } as Campaign;
}

describe('F13 — campaigns from another workspace', () => {
  it('a campaign card says which workspace it belongs to', () => {
    const el = render(
      <ActiveCampaignsView
        campaigns={[acmeCampaign()]} queue={defaultQueueState()} machines={null}
        onChanged={() => {}} onViewHistory={() => {}} onCompose={() => {}} store={personal as any}
      />,
    );
    expect(el.textContent).toMatch(/acme/i);
  });

  it('a scheduled acme campaign does not preview its audience from the open Personal store', () => {
    const c = createCampaign({
      template: 'Hi', workspace: 'acme', recipients: [],
      startAt: Date.now() + 3_600_000, audience: { kind: 'tags', tagIds: ['client'], match: 'any' },
    });
    const el = render(<ScheduledCampaignCard campaign={c} store={personal as any} onChanged={() => {}} />);
    // Personal has 4 "client" contacts; acme's real audience is unknown here.
    // Showing "4 match right now" describes the wrong workspace.
    expect(el.textContent).not.toMatch(/4\s*match right now/);
  });

  it('a past acme send does not offer to edit the Personal contact\'s profile link', () => {
    const c = acmeCampaign();
    c.recipients[0] = { ...c.recipients[0], status: 'error', error: 'boom' } as any;
    const onEdit = vi.fn(async () => null);
    const el = render(
      <CampaignHistoryCard campaign={c} store={personal as any} onChanged={() => {}} onViewProfile={() => {}} onEditProfileUrl={onEdit} />,
    );
    expand(el);
    // Today the row looks the contact up in the OPEN store and shows the
    // Personal copy's profile link (and edits that copy).
    expect(el.innerHTML).not.toContain('personal.copy');
  });

  it('control: a Personal campaign card renders its recipients from the open store', () => {
    const c = createCampaign({
      template: 'Hi', workspace: 'personal',
      recipients: [{ threadId: 'p1', participantName: 'Pat', chatUrl: 'https://www.facebook.com/messages/t/p1/' }],
    });
    const el = render(
      <CampaignHistoryCard campaign={c} store={personal as any} onChanged={() => {}} onViewProfile={() => {}} onEditProfileUrl={async () => null} />,
    );
    expand(el);
    expect(el.textContent).toContain('Pat');
  });
});
