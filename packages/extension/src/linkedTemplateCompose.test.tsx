// @vitest-environment jsdom
// The composer's "send this saved template as it reads at the start time".

import React, { useState } from 'react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { MessagingPanel, ScheduledCampaignCard, emptyComposerDraft, type ComposerDraft } from './dashboard/Campaigns';
import { createCampaign, defaultQueueState } from './campaigns';
import { newTemplate, writeTemplates } from './templates';
import { readPace } from './pace';
import { EMPTY_STORE, type Store } from './storage';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function render(el: React.ReactElement) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => { root!.render(el); });
  return container;
}

afterEach(() => {
  act(() => { root?.unmount(); });
  container?.remove();
  root = null;
  container = null;
  vi.unstubAllGlobals();
});

const template = { ...newTemplate('Check-in', 'Template text for {{name}}', 0), id: 'mt1' };
const store: Store = {
  ...EMPTY_STORE,
  settings: writeTemplates(EMPTY_STORE.settings as any, [template]) as any,
  conversations: {
    x: {
      id: 'x', participantName: 'Xavier', participantId: 'x', lastMessage: '', lastMessageTime: 1, tags: [],
      archived: false, createdAt: 1, updatedAt: 1, chatUrl: 'https://www.facebook.com/messages/t/x/',
    },
  },
};

function Composer({ initial }: { initial: Partial<ComposerDraft> }) {
  const [draft, setDraft] = useState<ComposerDraft | null>({ ...emptyComposerDraft(readPace(store)), selected: ['x'], ...initial });
  return (
    <MessagingPanel
      conversations={Object.values(store.conversations)} tags={[]} store={store} campaigns={[]}
      queue={defaultQueueState()} machines={null} seed={null} onConsumeSeed={() => {}}
      draft={draft} onDraftChange={setDraft} onChanged={() => {}} onViewHistory={() => {}} showQueue={false}
    />
  );
}

function pickTemplate(el: HTMLElement, id: string) {
  const select = el.querySelector<HTMLSelectElement>('select[aria-label="Message"]')!;
  act(() => { select.value = id; select.dispatchEvent(new Event('change', { bubbles: true })); });
}

const messageBox = (el: HTMLElement) => el.querySelector<HTMLTextAreaElement>('textarea');
const button = (el: HTMLElement, text: RegExp) => [...el.querySelectorAll('button')].find((b) => text.test(b.textContent || ''))!;

describe('composer: linked saved template', () => {
  const inAnHour = () => {
    const d = new Date(Date.now() + 3_600_000);
    const p = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
  };

  it('is offered only when sending later', () => {
    const el = render(<Composer initial={{}} />);
    expect(el.querySelector('select[aria-label="Message"]')).toBeNull();
    expect(messageBox(el)).not.toBeNull();
  });

  it('linking replaces the message box with the template, and schedules with the link', async () => {
    const sent: any[] = [];
    vi.stubGlobal('chrome', {
      runtime: { sendMessage: (m: any, cb?: (r: any) => void) => { sent.push(m); cb?.({ success: true }); return Promise.resolve({ success: true }); } },
    });
    const el = render(<Composer initial={{ startMode: 'later', startAt: inAnHour(), template: 'typed' }} />);
    pickTemplate(el, 'mt1');
    expect(messageBox(el)).toBeNull();
    expect(el.textContent).toContain('Template text for Xavier');
    await act(async () => { button(el, /^Schedule/).click(); });
    const start = sent.find((m) => m.type === 'START_CAMPAIGN');
    expect(start.payload).toMatchObject({ template: 'Template text for {{name}}', templateId: 'mt1', name: 'Check-in' });
  });

  it('switching to Now drops the link but keeps the text', () => {
    const el = render(<Composer initial={{ startMode: 'later', startAt: inAnHour(), templateId: 'mt1' }} />);
    const now = el.querySelector<HTMLInputElement>('input[name="campaign-start-mode"]')!;
    act(() => { now.click(); });
    expect(messageBox(el)!.value).toBe('Template text for {{name}}');
  });

  it('a link to a deleted template is refused, not silently replaced', async () => {
    const el = render(<Composer initial={{ startMode: 'later', startAt: inAnHour(), templateId: 'gone', template: 'typed' }} />);
    await act(async () => { button(el, /^Schedule/).click(); });
    expect(el.textContent).toContain('The linked template was deleted — pick another');
  });
});

describe('scheduled card: linked saved template', () => {
  const card = (templateId: string) => createCampaign({
    template: 'Copy saved at scheduling', templateId, name: 'Follow-up', recipients: [],
    startAt: Date.now() + 3_600_000, audience: { kind: 'contacts', ids: ['x'] },
  });

  it('shows the template as it reads now', () => {
    const el = render(<ScheduledCampaignCard campaign={card('mt1')} store={store} onChanged={() => {}} />);
    expect(el.textContent).toContain('Sends the template Check-in as it reads when it starts.');
    expect(el.textContent).toContain('Template text for {{name}}');
    expect(el.textContent).not.toContain('Copy saved at scheduling');
  });

  it('says when the template is gone and shows the copy that will be sent', () => {
    const el = render(<ScheduledCampaignCard campaign={card('gone')} store={store} onChanged={() => {}} />);
    expect(el.textContent).toContain('Its template was deleted');
    expect(el.textContent).toContain('Copy saved at scheduling');
  });
});
