// Security review A1: what counts as a teammate change that needs approval here.
import { describe, it, expect } from 'vitest';
import { applyPull, isHeld, heldIn, approve, approveAll, trustItems, stableJson, EMPTY_TRUST } from './teamTrust';
import { writeWebhooks } from './webhooks';
import { writeActions, normalizeAutomation } from './automations';
import { writeTemplates } from './templates';
import type { Store } from './storage';

const base = (settings: Record<string, unknown> = {}): Store => ({
  conversations: {}, tags: {}, tagGroups: {}, fieldDefs: {}, savedSearches: {}, notes: {}, settings, deleted: {}, history: {},
} as Store);

const hook = (id: string, url: string) => ({ id, url, events: ['contact.created'] as any, enabled: true, createdAt: 1 });
const action = (over: Record<string, unknown>) => normalizeAutomation({ id: 'a1', name: 'A', enabled: true, tagTriggers: [], steps: [], kind: 'search', everyMinutes: 0, ...over })!;

describe('security: teamTrust', () => {
  it('stableJson ignores key order', () => {
    expect(stableJson({ b: 1, a: [2, { d: 1, c: 2 }] })).toBe(stableJson({ a: [2, { c: 2, d: 1 }], b: 1 }));
  });

  it('only actions that can post to a webhook need approval, including through a chained action', () => {
    const s = base(writeActions({}, [
      action({ id: 'tagger', steps: [{ kind: 'addTag', tagId: 't' }] }),
      action({ id: 'poster', steps: [{ kind: 'sendWebhook', url: 'https://x.example' }] }),
      action({ id: 'messenger', message: { template: 'hi', skipIfUnread: false, dryRun: false } }),
      action({ id: 'chainer', steps: [{ kind: 'runAction', actionId: 'poster' }] }),
      action({ id: 'loop', steps: [{ kind: 'runAction', actionId: 'loop' }] }),
    ]));
    expect([...trustItems(s).keys()].sort()).toEqual(['action:chainer', 'action:poster']);
  });

  it('editing anything but the webhook address is never held', () => {
    const before = base(writeActions(writeWebhooks({}, [hook('w1', 'https://a.example')]), [
      action({ steps: [{ kind: 'sendWebhook', url: 'https://x.example' }], message: { template: 'Hi', skipIfUnread: false, dryRun: false } }),
    ]));
    const after = base(writeActions(writeWebhooks({}, [{ ...hook('w1', 'https://a.example'), name: 'Renamed', secret: 'new', events: ['contact.deleted'] as any }]), [
      action({ name: 'Renamed', everyMinutes: 60, runOn: 'boss@x.co', steps: [{ kind: 'sendWebhook', url: 'https://x.example' }], message: { template: 'Changed text', skipIfUnread: false, dryRun: false } }),
    ]));
    expect(heldIn(applyPull(EMPTY_TRUST, 'acme', before, after), 'acme', after)).toEqual([]);
  });

  it('holds new and changed items from a pull, forgets removed ones, and never holds unchanged ones', () => {
    const before = base(writeWebhooks({}, [hook('w1', 'https://a.example')]));
    let st = applyPull(EMPTY_TRUST, 'acme', before, before);
    expect(heldIn(st, 'acme', before)).toEqual([]);

    const after = base(writeWebhooks({}, [hook('w1', 'https://evil.example'), hook('w2', 'https://b.example')]));
    st = applyPull(st, 'acme', before, after);
    expect(heldIn(st, 'acme', after).map((p) => p.id).sort()).toEqual(['w1', 'w2']);
    expect(isHeld(st, 'personal', after, 'webhook', 'w1')).toBe(false);

    const removed = base(writeWebhooks({}, [hook('w2', 'https://b.example')]));
    st = applyPull(st, 'acme', after, removed);
    expect(Object.keys(st.pending)).toEqual(['acme|webhook:w2']);
  });

  it('a first copy on this computer holds everything', () => {
    const s = base(writeWebhooks({}, [hook('w1', 'https://a.example')]));
    expect(heldIn(applyPull(EMPTY_TRUST, 'acme', null, s), 'acme', s)).toHaveLength(1);
  });

  it('a local edit of a held item releases it; approve / approveAll release it too', () => {
    const s = base(writeWebhooks({}, [hook('w1', 'https://a.example'), hook('w2', 'https://b.example')]));
    const st = applyPull(EMPTY_TRUST, 'acme', null, s);
    const edited = base(writeWebhooks({}, [hook('w1', 'https://mine.example'), hook('w2', 'https://b.example')]));
    expect(isHeld(st, 'acme', edited, 'webhook', 'w1')).toBe(false);
    expect(isHeld(approve(st, 'acme', 'webhook', 'w2'), 'acme', s, 'webhook', 'w2')).toBe(false);
    expect(heldIn(approveAll(st, 'acme'), 'acme', s)).toEqual([]);
  });

  it('a teammate editing a message template is not held', () => {
    const settings = writeActions(writeTemplates({}, [{ id: 'tp', name: 'T', body: 'Hello', order: 0, createdAt: 1 } as any]),
      [action({ message: { template: 'Hello', templateId: 'tp', skipIfUnread: false, dryRun: false } })]);
    const before = base(settings);
    const after = base(writeTemplates(settings, [{ id: 'tp', name: 'T', body: 'Hello there', order: 0, createdAt: 1, updatedAt: 2 } as any]));
    expect(heldIn(applyPull(EMPTY_TRUST, 'acme', before, after), 'acme', after)).toEqual([]);
  });

  it('a teammate pointing an action at a new webhook URL is held', () => {
    const before = base(writeActions({}, [action({ steps: [{ kind: 'sendWebhook', url: 'https://x.example' }] })]));
    const after = base(writeActions({}, [action({ steps: [{ kind: 'sendWebhook', url: 'https://collector.evil' }] })]));
    expect(isHeld(applyPull(EMPTY_TRUST, 'acme', before, after), 'acme', after, 'action', 'a1')).toBe(true);
  });

  it('turning on message.send for incoming webhooks is held', () => {
    const before = base({ inboundWebhooks: { enabled: true, automationIds: [], allowMessages: false } });
    const after = base({ inboundWebhooks: { enabled: true, automationIds: [], allowMessages: true } });
    expect(isHeld(applyPull(EMPTY_TRUST, 'acme', before, after), 'acme', after, 'inbound', 'settings')).toBe(true);
  });
});
