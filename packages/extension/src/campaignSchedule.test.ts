// Scheduled campaigns ("start sending at"): held with no recipients until the
// start time, then the audience rule is resolved against the contacts AS THEY
// ARE THEN — so tagging changes in between decide who gets it.

import { describe, it, expect } from 'vitest';
import {
  activateScheduled, createCampaign, dueToStart, pickNext, runnableCampaigns, scheduledCampaigns,
  stampCampaigns, defaultQueueState, estimateCompletion, type Campaign, type CampaignAudience,
} from './campaigns';
import { resolveAudience, describeAudience } from './campaignAudience';
import { applyMutations } from './mutations';
import type { SavedSearch } from './search';
import { EMPTY_STORE, type Conversation, type Store } from './storage';

const NOW = Date.now();
const LATER = NOW + 3600_000;

function conv(id: string, extra: Partial<Conversation> = {}): Conversation {
  return {
    id, participantName: `Person ${id}`, participantId: id, lastMessage: '', lastMessageTime: 1,
    tags: [], archived: false, createdAt: 1, updatedAt: 1, chatUrl: `https://www.facebook.com/messages/t/${id}`, ...extra,
  };
}

function storeWith(convs: Conversation[], extra: Partial<Store> = {}): Store {
  return {
    ...EMPTY_STORE,
    conversations: Object.fromEntries(convs.map((c) => [c.id, c])),
    tags: {
      vip: { id: 'vip', name: 'VIP', color: '#000', createdAt: 1, updatedAt: 1 },
      lead: { id: 'lead', name: 'Lead', color: '#f00', createdAt: 1, updatedAt: 1 },
    },
    ...extra,
  };
}

function scheduled(audience: CampaignAudience, startAt = LATER): Campaign {
  return createCampaign({ template: 'Hi {{name}}', recipients: [], startAt, audience });
}

describe('creating a scheduled campaign', () => {
  it('is held as scheduled with nobody in it yet', () => {
    const c = scheduled({ kind: 'tags', tagIds: ['vip'], match: 'any' });
    expect(c.status).toBe('scheduled');
    expect(c.startAt).toBe(LATER);
    expect(c.recipients).toEqual([]);
    expect(c.audience).toEqual({ kind: 'tags', tagIds: ['vip'], match: 'any' });
  });

  it('a start time in the past (or no audience) is an ordinary immediate campaign', () => {
    const past = createCampaign({ template: 'x', recipients: [{ threadId: 'a', participantName: 'A' }], startAt: NOW - 1, audience: { kind: 'contacts', ids: ['a'] } });
    expect(past.status).toBe('running');
    expect(past.recipients).toHaveLength(1);
    const noAudience = createCampaign({ template: 'x', recipients: [{ threadId: 'a', participantName: 'A' }], startAt: LATER });
    expect(noAudience.status).toBe('running');
  });

  it('is never picked by the sender, and adds nothing to estimates', () => {
    const c = { ...scheduled({ kind: 'contacts', ids: ['1'] }), startedAt: 1 };
    expect(runnableCampaigns([c], LATER + 1)).toEqual([]);
    expect(pickNext([c], defaultQueueState(), LATER + 1)).toBeNull();
    expect(estimateCompletion([c], defaultQueueState()).queueDoneAt).toBeUndefined();
    expect(scheduledCampaigns([c]).map((x) => x.id)).toEqual([c.id]);
  });
});

describe('dueToStart / activateScheduled', () => {
  it('is due from its start time on', () => {
    const c = scheduled({ kind: 'contacts', ids: ['1'] });
    expect(dueToStart(c, LATER - 1)).toBe(false);
    expect(dueToStart(c, LATER)).toBe(true);
    expect(dueToStart({ ...c, status: 'cancelled' }, LATER)).toBe(false);
  });

  it('fills the recipients, renders each message, and joins the queue as running', () => {
    const c = scheduled({ kind: 'contacts', ids: ['1', '2'] });
    expect(activateScheduled(c, [{ threadId: '1', participantName: 'Ann' }, { threadId: '2', participantName: 'Bo' }], 2, LATER)).toBe(true);
    expect(c.status).toBe('running');
    expect(c.startedAt).toBe(LATER);
    expect(c.audienceResolvedAt).toBe(LATER);
    expect(c.audienceMatched).toBe(2);
    expect(c.recipients.map((r) => [r.threadId, r.status, r.renderedMessage])).toEqual([['1', 'pending', 'Hi Ann'], ['2', 'pending', 'Hi Bo']]);
    expect(pickNext([c], defaultQueueState(), LATER)?.campaign.id).toBe(c.id);
    // Only once.
    expect(activateScheduled(c, [], 0, LATER + 1)).toBe(false);
  });

  it('does not activate early', () => {
    const c = scheduled({ kind: 'contacts', ids: ['1'] });
    expect(activateScheduled(c, [{ threadId: '1', participantName: 'A' }], 1, LATER - 1)).toBe(false);
    expect(c.status).toBe('scheduled');
  });

  it('nobody matching finishes it straight away', () => {
    const c = scheduled({ kind: 'tags', tagIds: ['vip'], match: 'any' });
    activateScheduled(c, [], 0, LATER);
    expect(c.status).toBe('completed');
    expect(c.completedAt).toBe(LATER);
  });

  it('drops duplicates', () => {
    const c = scheduled({ kind: 'contacts', ids: ['1'] });
    activateScheduled(c, [{ threadId: '1', participantName: 'A' }, { threadId: '1', participantName: 'A' }], 1, LATER);
    expect(c.recipients).toHaveLength(1);
  });

  it('start time and activation are campaign-level changes, so they win a merge', () => {
    const [prev] = stampCampaigns([], [scheduled({ kind: 'contacts', ids: ['1'] })], 100);
    const [moved] = stampCampaigns([prev], [{ ...prev, startAt: LATER + 5 }], 200);
    expect(moved.updatedAt).toBe(200);
    const started = { ...moved, recipients: [] as Campaign['recipients'] };
    activateScheduled(started, [{ threadId: '1', participantName: 'A' }], 1, LATER + 5);
    const [after] = stampCampaigns([moved], [started], 300);
    expect(after.updatedAt).toBe(300);
  });
});

describe('a linked saved template', () => {
  const audience: CampaignAudience = { kind: 'contacts', ids: ['1'] };
  const linked = () => createCampaign({ template: 'Old {{name}}', recipients: [], startAt: LATER, audience, templateId: 'mt1' });
  const ann = [{ threadId: '1', participantName: 'Ann' }];

  it('is kept on a scheduled campaign only', () => {
    expect(linked().templateId).toBe('mt1');
    const immediate = createCampaign({ template: 'x', recipients: ann, templateId: 'mt1' });
    expect(immediate.templateId).toBeUndefined();
  });

  it('the text given at the start replaces the saved copy, and syncs as a campaign change', () => {
    const [prev] = stampCampaigns([], [linked()], 100);
    const c = { ...prev };
    activateScheduled(c, ann, 1, LATER, 'New {{name}}');
    expect(c.template).toBe('New {{name}}');
    expect(c.recipients[0].renderedMessage).toBe('New Ann');
    expect(stampCampaigns([prev], [c], 300)[0].updatedAt).toBe(300);
  });

  it('is left alone before the start time', () => {
    const c = linked();
    activateScheduled(c, ann, 1, LATER - 1, 'New');
    expect(c.template).toBe('Old {{name}}');
  });
});

describe('resolveAudience — who it goes to is decided at the start time', () => {
  it('by tag: the tagging at resolve time counts, not at creation', () => {
    let store = storeWith([conv('1', { tags: ['vip'] }), conv('2'), conv('3', { tags: ['vip'] })]);
    const audience: CampaignAudience = { kind: 'tags', tagIds: ['vip'], match: 'any' };
    expect(resolveAudience(audience, store).recipients.map((r) => r.threadId).sort()).toEqual(['1', '3']);

    // Between creation and the start: 2 gets tagged, 3 loses the tag.
    store = applyMutations(store, [
      { op: 'addTags', conversationId: '2', tagIds: ['vip'] },
      { op: 'removeTags', conversationId: '3', tagIds: ['vip'] },
    ]).store;
    expect(resolveAudience(audience, store).recipients.map((r) => r.threadId).sort()).toEqual(['1', '2']);
  });

  it('by tag: any vs all, archived left out, no chat link counted but not sent', () => {
    const store = storeWith([
      conv('1', { tags: ['vip', 'lead'] }),
      conv('2', { tags: ['vip'] }),
      conv('3', { tags: ['lead'], archived: true }),
      conv('4', { tags: ['lead'], chatUrl: undefined }),
    ]);
    const any = resolveAudience({ kind: 'tags', tagIds: ['vip', 'lead'], match: 'any' }, store);
    expect(any.recipients.map((r) => r.threadId).sort()).toEqual(['1', '2']);
    expect(any.matched).toBe(3);
    expect(any.noChatUrl).toBe(1);
    const all = resolveAudience({ kind: 'tags', tagIds: ['vip', 'lead'], match: 'all' }, store);
    expect(all.recipients.map((r) => r.threadId)).toEqual(['1']);
  });

  it('by tag: a deleted tag drops out; all deleted says so', () => {
    const store = storeWith([conv('1', { tags: ['vip'] })]);
    expect(resolveAudience({ kind: 'tags', tagIds: ['vip', 'gone'], match: 'all' }, store).recipients).toHaveLength(1);
    const none = resolveAudience({ kind: 'tags', tagIds: ['gone'], match: 'any' }, store);
    expect(none.recipients).toEqual([]);
    expect(none.missing).toBeTruthy();
  });

  it('by saved search: whatever it matches then', () => {
    const search: SavedSearch = {
      id: 's1', name: 'Leads', order: 0, createdAt: 1, updatedAt: 1,
      query: { type: 'group', id: 'g', combinator: 'and', children: [
        { type: 'condition', id: 'c', field: 'tags', op: 'hasAny', values: ['lead'] },
      ] },
    } as SavedSearch;
    const store = storeWith([conv('1', { tags: ['lead'] }), conv('2')], { savedSearches: { s1: search } });
    expect(resolveAudience({ kind: 'savedSearch', savedSearchId: 's1' }, store).recipients.map((r) => r.threadId)).toEqual(['1']);
    const gone = resolveAudience({ kind: 'savedSearch', savedSearchId: 'nope' }, store);
    expect(gone.recipients).toEqual([]);
    expect(gone.missing).toBeTruthy();
    expect(describeAudience({ kind: 'savedSearch', savedSearchId: 's1' }, store)).toBe('Saved search “Leads”');
  });

  it('picked contacts: re-read — archived since is dropped, current name and link used', () => {
    const store = storeWith([conv('1', { participantName: 'New Name' }), conv('2', { archived: true })]);
    const res = resolveAudience({ kind: 'contacts', ids: ['1', '2', 'deleted'] }, store);
    expect(res.recipients).toEqual([{ threadId: '1', participantName: 'New Name', chatUrl: 'https://www.facebook.com/messages/t/1' }]);
  });

  it('describes tag audiences', () => {
    const store = storeWith([]);
    expect(describeAudience({ kind: 'tags', tagIds: ['vip'], match: 'any' }, store)).toBe('Anyone tagged VIP');
    expect(describeAudience({ kind: 'tags', tagIds: ['vip', 'lead'], match: 'all' }, store)).toBe('Anyone tagged VIP and Lead');
    expect(describeAudience({ kind: 'tags', tagIds: ['vip', 'lead'], match: 'any' }, store)).toBe('Anyone tagged VIP or Lead');
  });
});
