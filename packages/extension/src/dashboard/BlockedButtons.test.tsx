// @vitest-environment jsdom
// An action button whose filter can't be applied: the filter would be skipped
// and the press would reach everyone, so the press does nothing and says why.

import React from 'react';
import { describe, it, expect, afterEach } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { ContactQuickActions, type QuickActionsState } from './ContactExtras';
import { EMPTY_STORE, type Conversation, type Store } from '../storage';
import { newCondition, newGroup, type QueryGroup } from '../search';
import { newAction, writeAutomations, readActionButtons, FILTER_PROBLEM, type Automation } from '../automations';
import { stepsFor, campaignSendsFor, webhookSendsFor } from '../presets';

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;
afterEach(() => {
  act(() => { root?.unmount(); });
  container?.remove();
  container = null;
  root = null;
});

const ann: Conversation = {
  id: 'ann', participantName: 'Ann', participantId: 'ann', lastMessage: '', lastMessageTime: 0, tags: ['uk'],
  archived: false, createdAt: 1, updatedAt: 1, chatUrl: 'https://www.facebook.com/messages/t/1/',
};

/** A button that tags, messages, POSTs and deletes, filtered by `when`. */
const purge = (when?: QueryGroup): Automation => ({
  ...newAction(0, 1), id: 'a1', name: 'Purge', button: { label: 'Purge' }, ...(when ? { when } : {}),
  steps: [{ kind: 'addTag', tagId: 'hot' }, { kind: 'sendWebhook', url: 'https://example.com/hook' }, { kind: 'deleteContact' }],
  message: { template: 'Bye', skipIfUnread: false, dryRun: false, oncePerContact: true, maxPerRun: 25 },
});

const tag = (id: string, name: string) => ({ id, name, color: '#f00', createdAt: 1, updatedAt: 1 });
const storeOf = (a: Automation, extra: Partial<Store> = {}): Store => ({
  ...EMPTY_STORE,
  settings: writeAutomations({}, [a], 1),
  tags: { hot: tag('hot', 'Hot'), uk: tag('uk', 'UK') },
  conversations: { ann },
  ...extra,
});

const onCountry = newGroup('and', [{ ...newCondition('custom:country'), value: 'UK' }]);
const country = { country: { id: 'country', name: 'Country', type: 'text' as const, order: 0, createdAt: 1, updatedAt: 1 } };
const ukTag = newGroup('and', [{ ...newCondition('tags', 'tags'), values: ['uk'] }]);

function press(store: Store) {
  const [button] = readActionButtons(store);
  const contact = store.conversations.ann;
  return {
    button,
    edits: stepsFor(button, contact, store),
    campaigns: campaignSendsFor(button, [contact], store),
    webhooks: webhookSendsFor(button, [contact], store),
  };
}

describe('a button whose filter can’t be applied', () => {
  it.each([
    ['a field since deleted', onCountry],
    ['nothing chosen', newGroup('and', [newCondition('tags', 'tags')])],
    ['one unfinished condition beside a good one', newGroup('and', [...ukTag.children, newCondition('name')])],
  ])('does nothing at all: %s', (_why, when) => {
    const { button, edits, campaigns, webhooks } = press(storeOf(purge(when)));
    expect(button.blocked).toBe(FILTER_PROBLEM);
    expect([edits, campaigns, webhooks]).toEqual([[], [], []]);
  });

  it('works while the field exists, and stops once it is deleted', () => {
    const before = press(storeOf(purge(onCountry), {
      fieldDefs: country, conversations: { ann: { ...ann, customFields: { country: 'UK' } } },
    }));
    expect(before.button.blocked).toBeUndefined();
    expect(before.campaigns).toHaveLength(1);
    expect(press(storeOf(purge(onCountry))).campaigns).toEqual([]);
  });

  it('leaves a button with a complete filter, or none, alone', () => {
    for (const when of [ukTag, undefined]) {
      const { button, edits, campaigns, webhooks } = press(storeOf(purge(when)));
      expect(button.blocked).toBeUndefined();
      expect(edits.length).toBeGreaterThan(0);
      expect(campaigns).toHaveLength(1);
      expect(webhooks).toHaveLength(1);
    }
  });

  it('is shown off in the contact’s pane, with the reason', async () => {
    const store = storeOf(purge(onCountry));
    const pressed: string[] = [];
    const state: QuickActionsState = {
      // Armed from before the field was deleted: the confirmation goes too.
      actions: readActionButtons(store), armedId: 'a1', running: false, result: null,
      onAction: (a) => pressed.push(a.id), onCancel: () => {},
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => { root!.render(<ContactQuickActions store={store} name="Ann" state={state} />); });

    const button = container.querySelector('button')!;
    expect(button.textContent).toBe('⚠ Purge');
    expect(button.disabled).toBe(true);
    await act(async () => { button.click(); });
    expect(pressed).toEqual([]);
    expect(container.querySelector('[role="note"]')!.textContent).toContain(`“Purge” is off. ${FILTER_PROBLEM}`);
    expect(container.textContent).not.toContain('confirm');
  });
});
