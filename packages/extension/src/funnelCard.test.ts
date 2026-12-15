// The one-tag funnel card. What these pin down is the redesign's point: the
// display never looks like a control, every control says where it goes in
// words ("Done — next: Archive", never a bare "Archive ▶"), and the old
// "Custom" mode is gone — the All stages list moves directly.

import { describe, it, expect } from 'vitest';
import { stepperCardHtml, timeInStage, funnelMenuHtml, funnelMenuButtonHtml, hiddenFunnelsToggleHtml } from './funnelCard';
import { funnelsFor } from './funnel';
import type { Conversation, Tag, TagGroup } from './storage';

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date(2026, 11, 15, 12).getTime();

function tag(id: string, name: string, order: number): Tag {
  return { id, name, color: '#000', groupId: 'falloff', order, createdAt: 1_000 };
}
const TAGS: Record<string, Tag> = {
  emoji: tag('emoji', 'Emoji on last message', 0),
  recovery: tag('recovery', 'Recovery message', 1),
  emoji2: tag('emoji2', 'Emoji on recovery message', 2),
  archive: tag('archive', 'Archive', 3),
};
const GROUPS: Record<string, TagGroup> = {
  falloff: { id: 'falloff', name: 'Falloff funnel', order: 0, createdAt: 1_000, funnel: true, funnelExclusive: true },
};
function conv(tags: string[], tagAddedAt: Record<string, number> = {}): Conversation {
  return {
    id: 'c1', participantName: 'c1', participantId: 'c1', lastMessage: '', lastMessageTime: 1_000,
    tags, archived: false, createdAt: 1_000, updatedAt: 1_000, tagAddedAt,
  } as Conversation;
}
const view = (c: Conversation) => funnelsFor(c, TAGS, GROUPS)[0];

function render(c: Conversation, opts: Partial<Parameters<typeof stepperCardHtml>[2]> = {}): HTMLElement {
  const el = document.createElement('div');
  el.innerHTML = stepperCardHtml(view(c), '#065fd4', { stagesOpen: false, undo: null, now: NOW, ...opts });
  return el;
}
const text = (el: Element | null) => el?.textContent?.replace(/\s+/g, ' ').trim() ?? '';

describe('timeInStage', () => {
  it('reads as today, days, weeks, months', () => {
    expect(timeInStage(NOW - 3_600_000, NOW)).toBe('today');
    expect(timeInStage(NOW - DAY, NOW)).toBe('1 day');
    expect(timeInStage(NOW - 5 * DAY, NOW)).toBe('5 days');
    expect(timeInStage(NOW - 21 * DAY, NOW)).toBe('3 weeks');
    expect(timeInStage(NOW - 120 * DAY, NOW)).toBe('4 months');
  });
  it('says nothing when the date is unknown or in the future', () => {
    expect(timeInStage(undefined, NOW)).toBe('');
    expect(timeInStage(NOW + 3 * DAY, NOW)).toBe('');
  });
});

describe('stepperCardHtml', () => {
  it('states the position as a sentence and names the current stage', () => {
    const el = render(conv(['emoji2'], { emoji2: NOW - 2 * DAY }));
    expect(text(el.querySelector('.fb-crm-funnel__status'))).toBe('Step 3 of 4 · 2 days');
    expect(text(el.querySelector('.fb-crm-funnel__current'))).toBe('Emoji on recovery message');
  });

  it('frames the next stage as a destination, so a stage named "Archive" never reads as an action', () => {
    const el = render(conv(['emoji2']));
    const primary = el.querySelector<HTMLButtonElement>('.fb-crm-funnel__primary')!;
    expect(text(primary)).toBe('✓ Done — next: Archive');
    expect(primary.dataset).toMatchObject({ stepGroup: 'falloff', stepFrom: 'emoji2', stepTo: 'archive' });
  });

  it('keeps Back as a quiet link that names its stage only in the tooltip', () => {
    const back = render(conv(['emoji2'])).querySelector<HTMLButtonElement>('.fb-crm-funnel__back')!;
    expect(text(back)).toBe('← Back');
    expect(back.title).toBe('Move back to Recovery message');
    expect(back.dataset.stepTo).toBe('recovery');
  });

  it('has no Custom mode and no clickable-looking stage boxes', () => {
    const el = render(conv(['recovery']));
    expect(el.textContent).not.toContain('Custom');
    expect(el.querySelector('[data-funnel-custom]')).toBeNull();
    expect(el.querySelector('.fb-crm-funnel__track')!.getAttribute('aria-hidden')).toBe('true');
    expect(el.querySelectorAll('.fb-crm-funnel__track button')).toHaveLength(0);
    // Only the main button, Back and All stages are controls.
    expect(el.querySelectorAll('button')).toHaveLength(3);
  });

  it('fills the track up to the current stage', () => {
    const segs = Array.from(render(conv(['emoji2'])).querySelectorAll('.fb-crm-funnel__seg'));
    expect(segs.map((s) => s.className.replace('fb-crm-funnel__seg', '').trim())).toEqual([
      'fb-crm-funnel__seg--passed', 'fb-crm-funnel__seg--passed', 'fb-crm-funnel__seg--current', '',
    ]);
  });

  it('offers Start on a funnel not yet entered, with no Back', () => {
    const el = render(conv([]));
    expect(text(el.querySelector('.fb-crm-funnel__status'))).toBe('Not started · 4 steps');
    expect(text(el.querySelector('.fb-crm-funnel__primary'))).toBe('Start: Emoji on last message');
    expect(el.querySelector<HTMLElement>('.fb-crm-funnel__primary')!.dataset.stepFrom).toBe('');
    expect(el.querySelector('.fb-crm-funnel__back')).toBeNull();
  });

  it('replaces the main button with a final-step note at the last stage', () => {
    const el = render(conv(['archive']));
    expect(el.querySelector('.fb-crm-funnel__primary')).toBeNull();
    expect(text(el.querySelector('.fb-crm-funnel__final'))).toBe('✓ Final step reached');
  });

  it('lists every stage when All stages is open: the current one ticked, the rest move there', () => {
    const el = render(conv(['recovery']), { stagesOpen: true });
    expect(el.querySelector('[data-funnel-stages]')!.getAttribute('aria-expanded')).toBe('true');
    const rows = Array.from(el.querySelectorAll('.fb-crm-funnel__list-item'));
    expect(rows.map(text)).toEqual(['1. Emoji on last message', '✓2. Recovery message', '3. Emoji on recovery message', '4. Archive']);
    expect(rows[1].tagName).toBe('SPAN');
    expect(rows[1].getAttribute('aria-current')).toBe('step');
    expect((rows[3] as HTMLElement).dataset).toMatchObject({ stepFrom: 'recovery', stepTo: 'archive' });
  });

  it('shows Undo only for its own funnel', () => {
    const undo = { groupId: 'falloff', from: 'recovery', to: 'emoji2', text: 'Moved to Emoji on recovery message' };
    const btn = render(conv(['emoji2']), { undo }).querySelector<HTMLElement>('[data-funnel-undo]')!;
    expect(btn.dataset).toMatchObject({ funnelUndo: 'falloff', undoAt: 'emoji2', undoBackTo: 'recovery' });
    expect(render(conv(['emoji2']), { undo: { ...undo, groupId: 'other' } }).querySelector('[data-funnel-undo]')).toBeNull();
  });

  it('escapes stage names', () => {
    const tags = { ...TAGS, archive: { ...TAGS.archive, name: '<img src=x onerror=alert(1)>' } };
    const el = document.createElement('div');
    el.innerHTML = stepperCardHtml(funnelsFor(conv(['emoji2']), tags, GROUPS)[0], '#065fd4', { stagesOpen: true, undo: null, now: NOW });
    expect(el.querySelector('img')).toBeNull();
  });
});

describe('funnel menu and hidden line', () => {
  it('labels hide and remove in words, and leaves remove out when there is nothing to clear', () => {
    const el = document.createElement('div');
    el.innerHTML = funnelMenuButtonHtml('falloff', 'Falloff funnel', true) + funnelMenuHtml('falloff', 'Falloff funnel', true);
    expect(el.querySelector('[data-funnel-menu]')!.getAttribute('aria-expanded')).toBe('true');
    expect(text(el.querySelector('[data-funnel-hide]'))).toBe('Hide for this contact');
    expect(text(el.querySelector('[data-funnel-remove]'))).toBe('Remove from funnel…');
    el.innerHTML = funnelMenuHtml('falloff', 'Falloff funnel', false);
    expect(el.querySelector('[data-funnel-remove]')).toBeNull();
  });

  it('folds hidden funnels into one line', () => {
    expect(hiddenFunnelsToggleHtml(0, false)).toBe('');
    const el = document.createElement('div');
    el.innerHTML = hiddenFunnelsToggleHtml(1, false);
    expect(text(el)).toBe('1 hidden funnel · Show');
    el.innerHTML = hiddenFunnelsToggleHtml(2, true);
    expect(text(el)).toBe('2 hidden funnels · Hide list');
  });
});
