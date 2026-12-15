// Contact protection in the dashboard (docs/CONTACT_PROTECTION.md, layer 4):
// the Settings card, the Waiting on you list, hold labels, and the composer's
// overlap note with "Leave them out".

import React from 'react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { ContactProtectionSettings, WaitingOnYouPanel, HoldNote } from './ContactProtection';
import { MessagingPanel, emptyComposerDraft, type ComposerDraft } from './Campaigns';
import { DEFAULT_TOUCH_POLICY, TOUCH_POLICY_KEY } from '../contactPolicy';
import { createCampaign, defaultQueueState, type Campaign } from '../campaigns';
import { EMPTY_STORE, type Conversation, type Store } from '../storage';
import { readPace } from './shared';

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

function mount(node: React.ReactElement): HTMLDivElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => { root!.render(node); });
  return container;
}

const button = (el: HTMLElement, re: RegExp) => [...el.querySelectorAll('button')].find((b) => re.test(b.textContent || ''))!;
const NOW = 1_800_000_000_000;
const H = 60 * 60 * 1000;

function campaign(name: string, ids: string[]): Campaign {
  const c = createCampaign({
    template: 'Hi', name,
    recipients: ids.map((id) => ({ threadId: id, participantName: `Name ${id}`, chatUrl: `https://www.facebook.com/messages/t/${id}/` })),
  });
  c.status = 'running';
  return c;
}

function contact(id: string, name: string, extra: Partial<Conversation> = {}): Conversation {
  return {
    id, participantName: name, participantId: id, lastMessage: '', lastMessageTime: 1_000, tags: [], archived: false,
    createdAt: 1_000, updatedAt: 1_000, chatUrl: `https://www.facebook.com/messages/t/${id}/`, ...extra,
  };
}

describe('Contact protection settings', () => {
  it('shows the defaults, all on', () => {
    const el = mount(<ContactProtectionSettings store={{ settings: {} } as Store} updateStore={vi.fn()} />);
    const toggles = [...el.querySelectorAll('input[type="checkbox"]')] as HTMLInputElement[];
    expect(toggles.length).toBe(4);
    expect(toggles.every((t) => t.checked)).toBe(true);
    const nums = ([...el.querySelectorAll('input[type="number"]')] as HTMLInputElement[]).map((i) => Number(i.value));
    expect(nums).toEqual([DEFAULT_TOUCH_POLICY.capHours, DEFAULT_TOUCH_POLICY.quietDays, DEFAULT_TOUCH_POLICY.replyWindowDays, DEFAULT_TOUCH_POLICY.giveUpDays]);
    expect(button(el, /^Save$/).disabled).toBe(true);
  });

  it('turning it off disables the rest, and Save writes the setting', async () => {
    const updateStore = vi.fn(async () => ({ ok: true }) as never);
    const el = mount(<ContactProtectionSettings store={{ settings: { other: 1 } } as unknown as Store} updateStore={updateStore} />);
    const master = el.querySelector('input[type="checkbox"]') as HTMLInputElement;
    act(() => { master.click(); });
    const rest = [...el.querySelectorAll('input')].slice(1) as HTMLInputElement[];
    expect(rest.every((i) => i.disabled)).toBe(true);
    await act(async () => { button(el, /^Save$/).click(); });
    expect(updateStore).toHaveBeenCalledTimes(1);
    const saved = (updateStore.mock.calls[0] as unknown as [Store])[0].settings as Record<string, unknown>;
    expect(saved.other).toBe(1);
    expect(saved[TOUCH_POLICY_KEY]).toEqual({ ...DEFAULT_TOUCH_POLICY, enabled: false });
  });
});

describe('Waiting on you', () => {
  it('is hidden when nobody is waiting', () => {
    const el = mount(<WaitingOnYouPanel campaigns={[campaign('A', ['a'])]} now={NOW} onChanged={() => {}} />);
    expect(el.querySelector('[data-testid="waiting-on-you"]')).toBeNull();
  });

  it('lists only their-turn holds, newest first, with the three actions', () => {
    const a = campaign('Spring promo', ['jane', 'bob', 'ann']);
    a.recipients[0].hold = { reason: 'their-turn', since: NOW - 2 * H };
    a.recipients[1].hold = { reason: 'cap', since: NOW - H, until: NOW + H };
    a.recipients[2].hold = { reason: 'their-turn', since: NOW - H };
    const el = mount(<WaitingOnYouPanel campaigns={[a]} now={NOW} onChanged={() => {}} />);
    const rows = [...el.querySelectorAll('[data-testid="waiting-row"]')];
    expect(rows.map((r) => r.textContent?.split(' —')[0])).toEqual(['Name ann', 'Name jane']);
    expect(el.textContent).toContain('Waiting on you (2)');
    expect(rows[0].textContent).toContain('Spring promo');
    expect(rows[0].querySelector('a')?.getAttribute('href')).toBe('https://www.facebook.com/messages/t/ann/');
    expect(button(rows[0] as HTMLElement, /Send anyway/)).toBeTruthy();
    expect(button(rows[0] as HTMLElement, /Drop/)).toBeTruthy();
  });

  it('Send anyway and Drop ask the background, then refresh', async () => {
    const a = campaign('A', ['jane']);
    a.recipients[0].hold = { reason: 'their-turn', since: NOW - H };
    const send = vi.fn(async () => ({ success: true }));
    const onChanged = vi.fn();
    const el = mount(<WaitingOnYouPanel campaigns={[a]} now={NOW} onChanged={onChanged} send={send} />);
    await act(async () => { button(el, /Send anyway/).click(); });
    expect(send).toHaveBeenLastCalledWith({ type: 'SEND_HELD_ANYWAY', payload: { campaignId: a.id, threadId: 'jane' } });
    await act(async () => { button(el, /Drop/).click(); });
    expect(send).toHaveBeenLastCalledWith({ type: 'DROP_HELD_RECIPIENT', payload: { campaignId: a.id, threadId: 'jane' } });
    expect(onChanged).toHaveBeenCalledTimes(2);
  });

  it('says so when the background refuses', async () => {
    const a = campaign('A', ['jane']);
    a.recipients[0].hold = { reason: 'their-turn', since: NOW - H };
    const el = mount(<WaitingOnYouPanel campaigns={[a]} now={NOW} onChanged={() => {}} send={async () => ({ success: false, error: 'They are no longer waiting in this campaign.' })} />);
    await act(async () => { button(el, /Drop/).click(); });
    expect(el.textContent).toContain('no longer waiting');
  });
});

describe('HoldNote', () => {
  it('says why a recipient is held, and nothing when they are not', () => {
    const a = campaign('A', ['jane', 'bob']);
    a.recipients[0].hold = { reason: 'cap', since: NOW - H, until: NOW + 18 * H };
    const el = mount(<div><HoldNote recipient={a.recipients[0]} now={NOW} /><HoldNote recipient={a.recipients[1]} now={NOW} /></div>);
    const notes = el.querySelectorAll('[data-testid="hold-note"]');
    expect(notes.length).toBe(1);
    expect(notes[0].textContent).toBe('Held — Messaged recently — next allowed in 18 h');
  });
});

describe('composer: overlap with contact protection', () => {
  const now = Date.now();
  const store: Store = {
    ...EMPTY_STORE,
    conversations: {
      t1: contact('t1', 'Dana Ellis', { readState: 'responded', readStateAt: now - H }),
      t2: contact('t2', 'Kai Burns', { lastContactedAt: now - 2 * H }),
      t3: contact('t3', 'Lee Park'),
    },
  };
  const contacts = Object.values(store.conversations);

  function compose(draft: ComposerDraft, onDraftChange: (d: ComposerDraft | null) => void) {
    return mount(
      <MessagingPanel
        conversations={contacts} tags={[]} store={store} campaigns={[]} queue={defaultQueueState()} machines={null}
        seed={null} onConsumeSeed={() => {}} draft={draft} onDraftChange={onDraftChange}
        onChanged={() => {}} onViewHistory={() => {}} showQueue={false}
      />,
    );
  }

  it('names who would be held, and Leave them out removes exactly them', () => {
    const onDraftChange = vi.fn();
    const draft: ComposerDraft = { ...emptyComposerDraft(readPace(EMPTY_STORE)), template: 'Hi', selected: ['t1', 't2', 't3'] };
    const el = compose(draft, onDraftChange);
    const note = el.querySelector('[data-testid="composer-protection"]') as HTMLElement;
    expect(note).toBeTruthy();
    expect(note.textContent).toContain('waiting on your reply (Dana Ellis)');
    expect(note.textContent).toContain('messaged in the last 24 h (Kai Burns)');
    act(() => { button(note, /Leave them out/).click(); });
    const last = onDraftChange.mock.calls.at(-1)![0] as ComposerDraft;
    expect(last.selected).toEqual(['t3']);
  });

  it('says nothing when nobody overlaps', () => {
    const draft: ComposerDraft = { ...emptyComposerDraft(readPace(EMPTY_STORE)), template: 'Hi', selected: ['t3'] };
    const el = compose(draft, () => {});
    expect(el.querySelector('[data-testid="composer-protection"]')).toBeNull();
  });
});
