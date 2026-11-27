// Phase 4 (pure part): campaigns travel between a person's computers through
// the queue sync, and the workspace they belong to must travel with them —
// it is what every history write and pace read on the SENDING computer keys
// off (the original 28b322c bug's real shape: created on one computer, sent
// from another with a different workspace open).

import { describe, it, expect } from 'vitest';
import { bug } from './bgHarness';
import { createCampaign, mergeCampaignLists, campaignWorkspace, type Campaign } from '../campaigns';

const base = () => createCampaign({
  template: 'Hi', workspace: 'acme',
  recipients: [{ threadId: 'x', participantName: 'X', chatUrl: 'https://www.facebook.com/messages/t/x/' }],
});

describe('campaign workspace across computers', () => {
  it('survives a merge with an identical copy', () => {
    const c = base();
    const [m] = mergeCampaignLists([c], [JSON.parse(JSON.stringify(c))]);
    expect(campaignWorkspace(m)).toBe('acme');
  });

  bug('N11: survives a newer copy from an older build that never wrote `workspace`', () => {
    const c = base();
    const older: Campaign = { ...JSON.parse(JSON.stringify(c)), updatedAt: (c.updatedAt || 0) + 10_000 };
    delete (older as any).workspace;
    const [m] = mergeCampaignLists([c], [older]);
    // Losing it would silently re-home a team campaign to Personal.
    expect(campaignWorkspace(m)).toBe('acme');
  });

  it('a sent recipient stays sent whichever copy is newer (the no-duplicate rule)', () => {
    const c = base();
    const sent: Campaign = JSON.parse(JSON.stringify(c));
    sent.recipients[0].status = 'sent';
    sent.recipients[0].sentAt = 1;
    const newerPending: Campaign = { ...JSON.parse(JSON.stringify(c)), updatedAt: (c.updatedAt || 0) + 10_000 };
    const [m] = mergeCampaignLists([sent], [newerPending]);
    expect(m.recipients[0].status).toBe('sent');
  });
});
