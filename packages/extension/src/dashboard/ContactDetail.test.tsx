// @vitest-environment jsdom
//
// The contact detail offers everything the in-page panel does for a contact.

import React from 'react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, Simulate } from 'react-dom/test-utils';
import { ConvDetail, type ConvDetailProps } from './ContactDetail';
import { EMPTY_STORE, type Store, type Conversation } from '../storage';
import { removeFromFunnelEdits } from '../funnel';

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
  vi.unstubAllGlobals();
});

const conv = (over: Partial<Conversation> = {}): Conversation => ({
  id: 'c1', participantName: 'Ana', participantId: 'c1', lastMessage: '', lastMessageTime: 0,
  tags: ['s1'], archived: false, createdAt: 1, updatedAt: 1,
  tasks: [{ id: 't1', title: 'Send the pricing', createdAt: 1, updatedAt: 1 }],
  ...over,
});

const store: Store = {
  ...EMPTY_STORE,
  tagGroups: { g1: { id: 'g1', name: 'Pipeline', funnel: true, order: 0, createdAt: 1 } },
  tags: {
    s1: { id: 's1', name: 'Lead', color: '#112233', groupId: 'g1', order: 0, createdAt: 1 },
    s2: { id: 's2', name: 'Client', color: '#445566', groupId: 'g1', order: 1, createdAt: 2 },
    v: { id: 'v', name: 'VIP', color: '#778899', createdAt: 3 },
    h: { id: 'h', name: 'Houston', color: '#99aabb', createdAt: 4 },
  },
};

function mount(over: Partial<ConvDetailProps> = {}, c: Conversation = conv()) {
  const noop = () => {};
  const props: ConvDetailProps = {
    conv: c, store, tags: Object.values(store.tags), fieldDefs: [], grouped: false,
    deleteConfirm: null, deleteConfirm2: false,
    taskHandlers: { onAddTask: noop, onUpdateTask: noop, onDeleteTask: noop },
    quickActions: { actions: [], armedId: null, running: false, result: null, onAction: noop, onCancel: noop },
    onClose: noop, onDelete: noop, onArchive: noop, onOpen: noop, onRemoveTag: noop, onAddTag: noop,
    onSetChoice: noop, onSetStage: noop, onSetCustomField: noop, onRename: noop,
    onSetProfileUrl: async () => null, onStartDelete: noop, onConfirmDelete1: noop, onCancelDelete: noop,
    onSetFunnelHidden: noop, onRemoveFromFunnel: noop, onCreateTag: noop, onMoved: noop,
    ...over,
  };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => { root!.render(<ConvDetail {...props} />); });
  return container;
}

const button = (el: HTMLElement, text: string) =>
  [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);
const click = (el: HTMLElement, text: string) => {
  const b = button(el, text);
  if (!b) throw new Error(`no button "${text}"`);
  act(() => { b.click(); });
};
const type = (input: HTMLInputElement, value: string) => {
  act(() => { input.value = value; Simulate.change(input); });
};

describe('contact detail', () => {
  it('lists the contact’s follow-ups', () => {
    expect(mount().textContent).toContain('Send the pricing');
  });

  it('has the quick-action buttons', () => {
    const action = { id: 'a1', label: 'Mark hot', steps: [], order: 0, createdAt: 1 };
    const onAction = vi.fn();
    const el = mount({ quickActions: { actions: [action], armedId: null, running: false, result: null, onAction, onCancel: () => {} } });
    click(el, 'Mark hot');
    expect(onAction).toHaveBeenCalledWith(action);
  });

  it('hides a funnel for this contact', () => {
    const onSetFunnelHidden = vi.fn();
    click(mount({ onSetFunnelHidden }), 'Hide');
    expect(onSetFunnelHidden).toHaveBeenCalledWith('g1', true);
  });

  it('shows a hidden funnel as a row that can be unhidden', () => {
    const onSetFunnelHidden = vi.fn();
    const el = mount({ onSetFunnelHidden }, conv({ hiddenFunnels: ['g1'] }));
    expect(el.textContent).toContain('Pipeline — hidden');
    expect(button(el, 'Hide')).toBeUndefined();
    click(el, 'Unhide');
    expect(onSetFunnelHidden).toHaveBeenCalledWith('g1', false);
  });

  it('takes two clicks to remove someone from a funnel', () => {
    const onRemoveFromFunnel = vi.fn();
    const el = mount({ onRemoveFromFunnel });
    click(el, 'Remove');
    expect(onRemoveFromFunnel).not.toHaveBeenCalled();
    click(el, 'Remove from funnel');
    expect(onRemoveFromFunnel).toHaveBeenCalledWith('g1');
  });

  it('searches the tags to add, and Enter adds the first match', () => {
    const onAddTag = vi.fn();
    const el = mount({ onAddTag });
    click(el, '+ Add tag');
    // The picker is portalled to <body>.
    const search = document.querySelector<HTMLInputElement>('[role="dialog"] input[aria-label="Search tags"]')!;
    type(search, 'hou');
    const names = [...document.querySelectorAll('[role="dialog"] [role="option"] [data-tag-name]')].map((n) => n.textContent);
    expect(names).toEqual(['Houston']);
    act(() => { Simulate.keyDown(search, { key: 'Enter' }); });
    expect(onAddTag).toHaveBeenCalledWith('h');
  });

  it('creates a new tag, even when every tag is already applied', () => {
    const onCreateTag = vi.fn();
    const el = mount({ onCreateTag }, conv({ tags: Object.keys(store.tags) }));
    // From the tag picker's search: the only place a tag is created now.
    click(el, '+ Add tag');
    const search = document.querySelector<HTMLInputElement>('[role="dialog"] input[aria-label="Search tags"]')!;
    type(search, ' Referral ');
    act(() => { Simulate.keyDown(search, { key: 'Enter' }); });
    expect(onCreateTag).toHaveBeenCalledWith('Referral', expect.any(String));
    expect(el.querySelector('input[aria-label="New tag name"]')).toBeNull();
  });

  it('names the workspace and where else the contact is, for a team member', async () => {
    vi.stubGlobal('chrome', {
      runtime: {
        sendMessage: (msg: { type: string }, cb: (r: unknown) => void) => {
          if (msg.type === 'TEAM_WORKSPACES') cb({ active: 'personal', list: [{ id: 'acme', name: 'Acme', status: 'active', active: true }] });
          else if (msg.type === 'CONTACT_ELSEWHERE') cb({ workspaces: [{ workspaceId: 'acme', name: 'Acme' }] });
          else cb(undefined);
        },
      },
      storage: { onChanged: { addListener: () => {}, removeListener: () => {} } },
    });
    const el = mount();
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(el.textContent).toContain('Personal workspace');
    expect(el.textContent).toContain('also in');
    expect(el.querySelector('select[aria-label="Move this contact to another workspace"]')).not.toBeNull();
  });
});

describe('removeFromFunnelEdits', () => {
  it('clears the group’s tags only', () => {
    expect(removeFromFunnelEdits(conv({ tags: ['s1', 's2', 'v'] }), 'g1', store.tags, store.tagGroups))
      .toEqual([{ op: 'removeTags', conversationId: 'c1', tagIds: ['s1', 's2'] }]);
  });

  it('puts a hidden-by-default funnel back to hidden', () => {
    const groups = { g1: { ...store.tagGroups.g1, funnelHiddenByDefault: true } };
    expect(removeFromFunnelEdits(conv({ shownFunnels: ['g1'] }), 'g1', store.tags, groups).map((m) => m.op))
      .toEqual(['removeTags', 'resetFunnelVisibility']);
  });
});
