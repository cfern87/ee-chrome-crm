import { describe, it, expect } from 'vitest';
import { encodeEvent, automationRunArg, messageArg, type HistoryEvent } from './history';
import { lastCrmChange, describeHistoryText, summarizeEvent, panelHistoryItems, formatStamp, byText } from './historyText';
import type { Conversation } from './storage';

const T0 = Date.UTC(2026, 11, 15, 15, 0, 0);
const enc = (events: HistoryEvent[]) => events.map(encodeEvent).join(',');
const conv = (over: Partial<Conversation> = {}): Conversation => ({
  id: 'c1', participantName: 'Pat', tags: [], createdAt: T0 - 86_400_000, updatedAt: T0, ...over,
} as Conversation);
const store = {
  tags: { t1: { id: 't1', name: 'Lead', color: '#f00' } },
  fieldDefs: { f1: { id: 'f1', name: 'City' } },
  settings: {},
} as any;

describe('lastCrmChange', () => {
  it('is the newest edit, ignoring messages sent after it', () => {
    const h = enc([
      { at: T0 - 60_000, op: '+', arg: 't1' },
      { at: T0, op: 'm', arg: messageArg('hi') },
    ]);
    const last = lastCrmChange(conv({ tags: ['t1'] }), h);
    expect(last?.op).toBe('+');
    expect(last?.at).toBe(T0 - 60_000);
  });

  it('falls back to when the contact was added', () => {
    expect(lastCrmChange(conv(), undefined)).toMatchObject({ op: 'c', at: T0 - 86_400_000 });
  });

  it('is null when nothing is known', () => {
    expect(lastCrmChange(conv({ createdAt: undefined } as any), undefined)).toBeNull();
  });

  it('counts an automation run as a change', () => {
    const a = automationRunArg({ trigger: 'tag', durationMs: 1000, automationId: 'x' } as any);
    expect(lastCrmChange(conv(), enc([{ at: T0, op: 'a', arg: a }]))?.op).toBe('a');
  });
});

describe('describeHistoryText', () => {
  it('names tags and fields as they are now', () => {
    expect(describeHistoryText({ at: T0, op: '+', arg: 't1' }, store)).toBe('Tag added: Lead');
    expect(describeHistoryText({ at: T0, op: '-', arg: 'gone' }, store)).toBe('Tag removed: a deleted tag');
    expect(describeHistoryText({ at: T0, op: 'f', arg: 'f1' }, store)).toBe('Field changed: City');
  });

  it('decodes follow-up titles and previews long messages on one line', () => {
    expect(describeHistoryText({ at: T0, op: 'k', arg: encodeURIComponent('Call, then email') }, store)).toBe('Follow-up added: Call, then email');
    const long = 'a\n'.repeat(100);
    const text = describeHistoryText({ at: T0, op: 'm', arg: messageArg(long) }, store);
    expect(text.startsWith('Message sent: “a a')).toBe(true);
    expect(text).not.toContain('\n');
    expect(text.length).toBeLessThan(100);
  });

  it('flags dry runs', () => {
    expect(describeHistoryText({ at: T0, op: 'q', arg: messageArg('x', true) }, store)).toContain('dry run');
  });
});

describe('summarizeEvent / byText', () => {
  it('describes a run by its automation name and adds who did it', () => {
    const run = { trigger: 'tag', source: 'Lead', durationMs: 0, automationId: 'auto1' } as any;
    const s = { ...store, settings: { 'historyActor:abc123': 'sam@acme.com' } };
    const e: HistoryEvent = { at: T0, op: 'a', by: 'abc123' };
    expect(summarizeEvent(e, s, new Map([['auto1', 'Follow up']]), run))
      .toBe('Automation “Follow up” ran (tag Lead) · by sam@acme.com');
    expect(byText({ at: T0, op: 'n', by: 'zzz' }, store)).toBe(' · by a team member');
  });
});

describe('panelHistoryItems', () => {
  it('lists newest first, with run children grouped under their run', () => {
    const a = automationRunArg({ trigger: 'manual', durationMs: 2000, automationId: 'x' } as any);
    const h = enc([
      { at: T0 - 10_000, op: 'a', arg: a },
      { at: T0 - 9_000, op: '+', arg: 't1' },
      { at: T0, op: 'f', arg: 'f1' },
    ]);
    const items = panelHistoryItems(conv({ tags: ['t1'] }), h);
    expect(items[0]).toMatchObject({ kind: 'event', event: { op: 'f' } });
    expect(items[1].kind).toBe('run');
    expect(items[1].kind === 'run' && items[1].children.map((c) => c.op)).toEqual(['+']);
  });
});

describe('formatStamp', () => {
  const now = new Date(2026, 11, 15, 18, 0).getTime();
  it('says Today / Yesterday, then a date, with the year only when it differs', () => {
    expect(formatStamp(new Date(2026, 11, 15, 9, 5).getTime(), now)).toMatch(/^Today /);
    expect(formatStamp(new Date(2026, 11, 14, 9, 5).getTime(), now)).toMatch(/^Yesterday /);
    expect(formatStamp(new Date(2026, 10, 3, 9, 5).getTime(), now)).not.toMatch(/2026/);
    expect(formatStamp(new Date(2025, 10, 3, 9, 5).getTime(), now)).toMatch(/2025/);
  });
});
