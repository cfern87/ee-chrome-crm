// QA SPEC — every place that chooses tags, driven the way a person would, and
// checked for what it writes. One describe per use case in the proposal:
//
//   1. Advanced search tag conditions (and so action filters and audiences)
//   2. Contact card "+ Add tag"
//   3. Contact-list "Filter by tag" → Browse all
//   4. Bulk edit for selected contacts
//   5. Pick one: action steps, tag triggers, follow-ups filter, campaign recipients
//   6. CSV import "apply tags to every contact"
//
// (The Messenger panel's "+ Tag" is plain DOM in the content script; its rules
// are specified in quickTag.test.ts and its wiring in the architecture spec.)

import React, { useState } from 'react';
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, Simulate } from 'react-dom/test-utils';
import { QueryEditor } from '../dashboard/SearchBuilder';
import { ConvDetail, TagFilter, type ConvDetailProps } from '../dashboard/ContactDetail';
import { BulkTagEditor } from '../dashboard/BulkTagEditor';
import { StepListEditor } from '../dashboard/PresetActionsSettings';
import { AutomationsPanel } from '../dashboard/AutomationsPanel';
import { FollowUps } from '../dashboard/FollowUps';
import { MessagingPanel } from '../dashboard/Campaigns';
import { ImportTagControls } from '../dashboard/SettingsPanel';
import { DEFAULT_FILTERS } from '../followups';
import { defaultQueueState } from '../campaigns';
import { newCondition, newGroup, type QueryGroup } from '../search';
import { newAction, writeAutomations, readActions } from '../automations';
import { resetSyncedPrefs } from '../ui/prefs';
import type { PresetStep } from '../presets';
import { EMPTY_STORE, type Conversation, type Store, type Tag, type TagGroup } from '../storage';

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const tagGroups: Record<string, TagGroup> = {
  stage: { id: 'stage', name: 'Stage', color: '#7F77DD', order: 1, createdAt: 1, funnel: true },
  temp: { id: 'temp', name: 'Temperature', color: '#D85A30', order: 2, createdAt: 2, singleChoice: true },
};
const tags: Record<string, Tag> = {
  new: { id: 'new', name: 'New', color: '#378ADD', groupId: 'stage', order: 0, createdAt: 1 },
  won: { id: 'won', name: 'Won', color: '#1D9E75', groupId: 'stage', order: 1, createdAt: 2 },
  warm: { id: 'warm', name: 'Warm', color: '#BA7517', groupId: 'temp', order: 0, createdAt: 3 },
  vip: { id: 'vip', name: 'VIP', color: '#639922', createdAt: 4 },
  hou: { id: 'hou', name: 'Houston', color: '#D4537E', createdAt: 5 },
};
const contact = (id: string, name: string, held: string[], extra: Partial<Conversation> = {}): Conversation => ({
  id, participantName: name, participantId: id, chatUrl: `https://www.facebook.com/messages/t/${id}/`,
  lastMessage: '', lastMessageTime: 1, tags: held, archived: false, createdAt: 1, updatedAt: 1, ...extra,
});
const store: Store = {
  ...EMPTY_STORE, tags, tagGroups,
  conversations: { a: contact('a', 'Ana', ['vip']), b: contact('b', 'Ben', ['vip', 'hou']), c: contact('c', 'Cy', []) },
};

let container: HTMLDivElement | null = null;
let root: Root | null = null;
beforeEach(() => {
  resetSyncedPrefs();
  window.localStorage.clear();
  (globalThis as unknown as { chrome: unknown }).chrome = {
    runtime: { sendMessage: (_m: unknown, cb?: (r: unknown) => void) => cb?.(undefined), lastError: undefined, onMessage: { addListener() {}, removeListener() {} } },
    storage: {
      local: { get: (_k: unknown, cb: (r: unknown) => void) => cb({}), set: (_v: unknown, cb?: () => void) => cb?.() },
      onChanged: { addListener() {}, removeListener() {} },
    },
  };
});
afterEach(() => {
  act(() => { root?.unmount(); });
  container?.remove();
  container = null;
  root = null;
});

function mount(node: React.ReactElement): HTMLElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => { root!.render(node); });
  return container;
}

const btn = (scope: ParentNode, text: string | RegExp) => [...scope.querySelectorAll('button')]
  .find((b) => (typeof text === 'string' ? b.textContent?.trim() === text : text.test(b.textContent?.trim() || '')));
const click = (el: Element | undefined | null) => {
  if (!el) throw new Error('nothing to click');
  act(() => { (el as HTMLElement).click(); });
};
const dialog = (label: string) => document.querySelector<HTMLElement>(`[role="dialog"][aria-label="${label}"]`);
const option = (label: string, name: string) => [...dialog(label)!.querySelectorAll<HTMLElement>('[role="option"]')]
  .find((o) => o.querySelector('[data-tag-name]')?.textContent === name || o.textContent?.trim() === name);
const optionNames = (label: string) => [...dialog(label)!.querySelectorAll<HTMLElement>('[role="option"] [data-tag-name]')].map((n) => n.textContent);
const picker = (scope: ParentNode, label: string) => scope.querySelector<HTMLButtonElement>(`button[aria-haspopup="dialog"][aria-label^="${label}"]`);
const typeIn = (input: HTMLInputElement, value: string) => act(() => { input.value = value; Simulate.change(input); });

// ---- 1. Advanced search -------------------------------------------------

describe('1. Advanced search tag conditions', () => {
  function Builder({ initial, onQuery }: { initial: QueryGroup; onQuery: (q: QueryGroup) => void }) {
    const [q, setQ] = useState(initial);
    return <QueryEditor query={q} onChange={(n) => { setQ(n); onQuery(n); }} tags={tags} tagGroups={tagGroups} fieldDefs={{}} />;
  }

  it('chooses tags for "has any of" through the shared picker, grouped like everywhere else', () => {
    const onQuery = vi.fn();
    const el = mount(<Builder initial={newGroup('and', [newCondition('tags', 'tags')])} onQuery={onQuery} />);
    expect(el.textContent).toContain('no tags chosen');
    click(btn(el, '+ Choose'));
    expect(optionNames('Tags')).toEqual(['New', 'Won', 'Warm', 'VIP', 'Houston']);
    click(option('Tags', 'VIP'));
    click(option('Tags', 'Won'));
    expect(onQuery.mock.lastCall![0].children[0].values).toEqual(['vip', 'won']);
    // Still open for more; the chips show what is chosen.
    expect(dialog('Tags')).not.toBeNull();
    expect(el.textContent).toContain('VIP');
  });

  it('uses the same picker for "date a specific tag was added"', () => {
    const onQuery = vi.fn();
    const el = mount(<Builder initial={newGroup('and', [newCondition('tagDate', 'tagDate')])} onQuery={onQuery} />);
    expect(el.textContent).toContain('any tag');
    click(btn(el, '+ Choose'));
    click(option('Tags', 'Houston'));
    expect(onQuery.mock.lastCall![0].children[0].tagIds).toEqual(['hou']);
  });

  it('no longer has its own Group/Ungroup switch — sorting lives in the picker', () => {
    const el = mount(<Builder initial={newGroup('and', [newCondition('tags', 'tags')])} onQuery={() => {}} />);
    click(btn(el, '+ Choose'));
    expect(btn(dialog('Tags')!, 'Group')).toBeUndefined();
    expect(btn(dialog('Tags')!, 'Ungroup')).toBeUndefined();
    expect(dialog('Tags')!.querySelector('select[aria-label="Sort tags"]')).not.toBeNull();
  });
});

// ---- 2. Contact card ----------------------------------------------------

describe('2. Contact card "+ Add tag"', () => {
  function detail(over: Partial<ConvDetailProps>, c = contact('a', 'Ana', ['vip', 'warm'])) {
    const noop = () => {};
    const props: ConvDetailProps = {
      conv: c, store, tags: Object.values(tags), fieldDefs: [], grouped: true,
      deleteConfirm: null, deleteConfirm2: false,
      taskHandlers: { onAddTask: noop, onUpdateTask: noop, onDeleteTask: noop },
      quickActions: { actions: [], armedId: null, running: false, result: null, onAction: noop, onCancel: noop },
      onClose: noop, onDelete: noop, onArchive: noop, onOpen: noop, onRemoveTag: noop, onAddTag: noop,
      onSetChoice: noop, onSetStage: noop, onSetCustomField: noop, onRename: noop,
      onSetProfileUrl: async () => null, onStartDelete: noop, onConfirmDelete1: noop, onCancelDelete: noop,
      onSetFunnelHidden: noop, onRemoveFromFunnel: noop, onCreateTag: noop, onMoved: noop,
      ...over,
    };
    return mount(<ConvDetail {...props} />);
  }

  it('lists held tags as selected, leaves single-choice tags to their own dropdown, and stays open', () => {
    const onAddTag = vi.fn();
    const onRemoveTag = vi.fn();
    const el = detail({ onAddTag, onRemoveTag });
    click(btn(el, '+ Add tag'));
    expect(optionNames('Add tags')).toEqual(['New', 'Won', 'VIP', 'Houston']);
    expect(option('Add tags', 'VIP')!.getAttribute('aria-selected')).toBe('true');
    click(option('Add tags', 'Houston'));
    expect(onAddTag).toHaveBeenCalledWith('hou');
    click(option('Add tags', 'VIP'));
    expect(onRemoveTag).toHaveBeenCalledWith('vip');
    expect(dialog('Add tags')).not.toBeNull();
  });

  it('says what a funnel pick does for this contact', () => {
    const el = detail({}, contact('a', 'Ana', ['new']));
    click(btn(el, '+ Add tag'));
    expect(option('Add tags', 'Won')!.textContent).toContain('stage 2 of 2');
  });

  it('creates a new tag from the search and puts it on the contact', () => {
    const onCreateTag = vi.fn();
    const el = detail({ onCreateTag });
    click(btn(el, '+ Add tag'));
    typeIn(dialog('Add tags')!.querySelector('input[aria-label="Search tags"]')!, 'Referral');
    click(option('Add tags', 'Create “Referral”'));
    expect(onCreateTag).toHaveBeenCalledWith('Referral', expect.stringMatching(/^#/));
  });

  it('Enter adds the best match', () => {
    const onAddTag = vi.fn();
    const el = detail({ onAddTag });
    click(btn(el, '+ Add tag'));
    const s = dialog('Add tags')!.querySelector<HTMLInputElement>('input[aria-label="Search tags"]')!;
    typeIn(s, 'hou');
    act(() => { Simulate.keyDown(s, { key: 'Enter' }); });
    expect(onAddTag).toHaveBeenCalledWith('hou');
  });
});

// ---- 3. Contact-list filter --------------------------------------------

describe('3. Filter by tag → Browse all', () => {
  it('opens the full picker with counts, and filters by what is picked', () => {
    const onChange = vi.fn();
    const el = mount(
      <TagFilter tags={Object.values(tags)} tagGroups={tagGroups} usage={new Map([['vip', 2], ['hou', 1]])}
        active={['hou']} mode="all" onChangeMode={() => {}} grouped onToggleGrouped={() => {}} onChange={onChange} />,
    );
    click(btn(el, 'Browse all'));
    expect(option('Filter by tag', 'Houston')!.getAttribute('aria-selected')).toBe('true');
    expect(option('Filter by tag', 'VIP')!.textContent).toContain('2');
    click(option('Filter by tag', 'VIP'));
    expect(onChange).toHaveBeenLastCalledWith(['hou', 'vip']);
  });

  it('keeps the one-click chips for the most used tags', () => {
    const onChange = vi.fn();
    const el = mount(
      <TagFilter tags={Object.values(tags)} tagGroups={tagGroups} usage={new Map()} active={[]}
        mode="all" onChangeMode={() => {}} grouped={false} onToggleGrouped={() => {}} onChange={onChange} />,
    );
    click(btn(el, 'VIP'));
    expect(onChange).toHaveBeenLastCalledWith(['vip']);
  });
});

// ---- 4. Bulk edit -------------------------------------------------------

describe('4. Bulk edit for selected contacts', () => {
  it('shows who holds what, stages the changes, and writes them only on Apply', () => {
    const onApply = vi.fn();
    const chosen = [store.conversations.a, store.conversations.b, store.conversations.c];
    const el = mount(<BulkTagEditor tags={tags} groups={tagGroups} contacts={chosen} onApply={onApply} />);
    click(btn(el, 'Edit tags for 3…'));
    expect(option('Edit tags for 3 contacts', 'VIP')!.textContent).toContain('2 of 3');
    expect(option('Edit tags for 3 contacts', 'Houston')!.getAttribute('data-state')).toBe('some');
    click(option('Edit tags for 3 contacts', 'Won'));
    click(option('Edit tags for 3 contacts', 'Houston'));
    click(option('Edit tags for 3 contacts', 'Houston'));
    expect(onApply).not.toHaveBeenCalled();
    click(btn(dialog('Edit tags for 3 contacts')!, /^Apply/));
    expect(onApply).toHaveBeenCalledWith([
      { op: 'removeTags', conversationId: 'a', tagIds: ['hou'] },
      { op: 'addTags', conversationId: 'a', tagIds: ['won'] },
      { op: 'removeTags', conversationId: 'b', tagIds: ['hou'] },
      { op: 'addTags', conversationId: 'b', tagIds: ['won'] },
      { op: 'removeTags', conversationId: 'c', tagIds: ['hou'] },
      { op: 'addTags', conversationId: 'c', tagIds: ['won'] },
    ]);
  });
});

// ---- 5. Pick one ---------------------------------------------------------

describe('5. Pick one tag', () => {
  it('action step "Add a tag" chooses its tag with the picker', () => {
    const onChange = vi.fn();
    const steps: PresetStep[] = [{ kind: 'addTag', tagId: '' }];
    const el = mount(<StepListEditor steps={steps} store={store} onChange={onChange} />);
    const trigger = picker(el, 'Tag')!;
    expect(trigger.textContent).toContain('Choose a tag…');
    click(trigger);
    click(option('Tag', 'Houston'));
    expect(onChange).toHaveBeenLastCalledWith([{ kind: 'addTag', tagId: 'hou' }]);
    expect(dialog('Tag')).toBeNull();
  });

  it('action step "Move to funnel step" offers only funnel stages', () => {
    const onChange = vi.fn();
    const steps: PresetStep[] = [{ kind: 'setFunnelStage', groupId: '', tagId: '' }];
    const el = mount(<StepListEditor steps={steps} store={store} onChange={onChange} />);
    click(picker(el, 'Funnel step'));
    expect(optionNames('Funnel step')).toEqual(['New', 'Won']);
    click(option('Funnel step', 'Won'));
    expect(onChange).toHaveBeenLastCalledWith([{ kind: 'setFunnelStage', groupId: 'stage', tagId: 'won' }]);
  });

  it('a tag trigger on an action picks its tag with the picker', async () => {
    const saved: Store[] = [];
    const action = { ...newAction(0, 1), id: 'x1', name: 'On VIP', button: undefined, tagTriggers: [{ tagId: 'vip', on: 'added' as const }], steps: [{ kind: 'addTag' as const, tagId: 'hou' }] };
    const s: Store = { ...store, settings: writeAutomations({}, [action], 1) };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(<AutomationsPanel store={s} updateStore={async (n) => { saved.push(n); return { ok: true, pending: 0, itemLimitReached: false }; }} onOpenTags={() => {}} onOpenSearch={() => {}} />);
    });
    await act(async () => { btn(container, 'Edit')!.click(); });
    const trigger = picker(container, 'Trigger tag')!;
    expect(trigger.textContent).toContain('VIP');
    click(trigger);
    click(option('Trigger tag', 'Won'));
    await act(async () => { btn(container!, 'Save changes')!.click(); });
    expect(readActions(saved.at(-1)!)[0].tagTriggers).toEqual([{ tagId: 'won', on: 'added' }]);
  });

  it('follow-ups filter by a contact tag, with "Any tag" to clear', () => {
    const people = [
      contact('a', 'Ana', ['vip'], { tasks: [{ id: 't1', title: 'Call Ana', createdAt: 1, updatedAt: 1 }] }),
      contact('b', 'Ben', [], { tasks: [{ id: 't2', title: 'Call Ben', createdAt: 1, updatedAt: 1 }] }),
    ];
    function Harness() {
      const [filters, setFilters] = useState(DEFAULT_FILTERS);
      const noop = () => {};
      return (
        <FollowUps conversations={people} tags={Object.values(tags)} handlers={{ onAddTask: noop, onUpdateTask: noop, onDeleteTask: noop }}
          onApply={noop} filters={filters} onFiltersChange={setFilters} renderContact={() => null}
          onViewContacts={noop} onMessage={noop} onOpenChats={noop} />
      );
    }
    const el = mount(<Harness />);
    expect(el.textContent).toContain('Call Ben');
    const trigger = picker(el, 'Contact tag')!;
    expect(trigger.textContent).toContain('Any tag');
    click(trigger);
    click(option('Contact tag', 'VIP'));
    expect(el.textContent).toContain('Call Ana');
    expect(el.textContent).not.toContain('Call Ben');
    click(picker(el, 'Contact tag'));
    click(option('Contact tag', 'Any tag'));
    expect(el.textContent).toContain('Call Ben');
  });

  it('campaign recipients filter by a tag, with "All tags" to clear', () => {
    const people = [contact('a', 'Ana', ['vip']), contact('b', 'Ben', [])];
    const el = mount(
      <MessagingPanel conversations={people} tags={Object.values(tags)} store={store} campaigns={[]} queue={defaultQueueState()}
        machines={null} seed={null} onConsumeSeed={() => {}} draft={null} onDraftChange={() => {}} onChanged={() => {}}
        onViewHistory={() => {}} showQueue={false} />,
    );
    expect(el.textContent).toContain('Ben');
    const trigger = picker(el, 'Filter recipients by tag')!;
    expect(trigger.textContent).toContain('All tags');
    click(trigger);
    click(option('Filter recipients by tag', 'VIP'));
    expect(el.textContent).toContain('Ana');
    expect(el.textContent).not.toContain('Ben');
  });
});

// ---- 6. CSV import ------------------------------------------------------

describe('6. CSV import tags', () => {
  function Harness({ spy }: { spy: (v: string[]) => void }) {
    const [apply, setApply] = useState<string[]>([]);
    return (
      <ImportTagControls existingTags={Object.values(tags)} applyTags={apply}
        onApplyTags={(v) => { spy(v); setApply(v); }} hasTagsColumn={false} importFileTags={false} onImportFileTags={() => {}} />
    );
  }

  it('picks existing tags by name and creates new ones from the search', () => {
    const spy = vi.fn();
    const el = mount(<Harness spy={spy} />);
    click(btn(el, '+ Choose tags'));
    click(option('Tags for every imported contact', 'VIP'));
    expect(spy).toHaveBeenLastCalledWith(['VIP']);
    typeIn(dialog('Tags for every imported contact')!.querySelector('input[aria-label="Search tags"]')!, 'Fall fair');
    click(option('Tags for every imported contact', 'Create “Fall fair”'));
    expect(spy).toHaveBeenLastCalledWith(['VIP', 'Fall fair']);
    expect(el.textContent).toContain('Fall fair');
    expect(el.textContent).toContain('new');
  });
});
