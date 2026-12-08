// "Last activity" in advanced search (field key 'updatedAt') must not move when
// a Messenger tab merely opens a thread. It used to read Conversation.updatedAt,
// the cross-machine merge stamp, which every write moves — so "Open all in
// Messenger" over a search made a saved tile on "Last activity" jump by the
// number of chats opened. It now reads lastActivityAt().

import { describe, it, expect } from 'vitest';
import { filterByQuery, newGroup, lastActivityAt, type Condition, type QueryContext } from './search';
import { encodeEvent } from './history';
import type { Conversation } from './storage';

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 8, 12);

function conv(id: string, extra: Partial<Conversation> = {}): Conversation {
  return {
    id, participantName: id, participantId: id, lastMessage: '', lastMessageTime: NOW - 90 * DAY,
    tags: [], archived: false, createdAt: NOW - 90 * DAY, updatedAt: NOW - 90 * DAY, ...extra,
  };
}

const inLast30: Condition = { type: 'condition', id: 'c', field: 'updatedAt', op: 'inLast', value: '30', unit: 'days' };
const ctx = (history: Record<string, string> = {}): QueryContext => ({ now: NOW, tags: {}, tagGroups: {}, fieldDefs: {}, history });
const run = (convs: Conversation[], history?: Record<string, string>) =>
  filterByQuery(convs, newGroup('and', [inLast30]), ctx(history)).map((c) => c.id);

describe('Last activity', () => {
  it('ignores the bookkeeping written by opening a thread', () => {
    // What opening a chat writes: lastOpenedAt, a read-state check, a thread
    // bind — and therefore a fresh updatedAt.
    const opened = conv('opened', { updatedAt: NOW - 1000, lastOpenedAt: NOW - 1000, readStateAt: NOW - 1000, resolvedThreadId: '123' });
    expect(run([opened])).toEqual([]);
    expect(lastActivityAt(opened)).toBe(NOW - 90 * DAY);
  });

  it('counts real activity: contacted, tagged, tasks, history events', () => {
    const contacted = conv('contacted', { lastContactedAt: NOW - DAY });
    const tagged = conv('tagged', { tags: ['t'], tagAddedAt: { t: NOW - 2 * DAY } });
    const task = conv('task', { tasks: [{ id: 'k', title: 'call', createdAt: NOW - 3 * DAY }] } as Partial<Conversation>);
    const fieldEdit = conv('fieldEdit');
    const added = conv('added', { createdAt: NOW - 4 * DAY });
    const idle = conv('idle');
    const history = { fieldEdit: encodeEvent({ at: NOW - 5 * DAY, op: 'f', arg: 'fld' }) };
    expect(run([contacted, tagged, task, fieldEdit, added, idle], history).sort())
      .toEqual(['added', 'contacted', 'fieldEdit', 'tagged', 'task']);
  });

  it('a tag removal (only in history) is activity', () => {
    const c = conv('untagged');
    expect(run([c], { untagged: encodeEvent({ at: NOW - DAY, op: '-', arg: 't' }) })).toEqual(['untagged']);
  });
});
