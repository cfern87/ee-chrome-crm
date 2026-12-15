// Security review B3/B4: who may ask the background to do what.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { classifySender, refuseMessage, presetWebhookUrlAllowed, CONTENT_ALLOWED } from './messageAuth';

const SELF = 'abcdefghijklmnop';
const ORIGIN = `chrome-extension://${SELF}/`;

describe('security: classifySender', () => {
  it('recognises our own pages, our content script, and nothing else', () => {
    expect(classifySender({ id: SELF, url: `${ORIGIN}dashboard.html` }, SELF, ORIGIN)).toBe('extension');
    expect(classifySender({ id: SELF, url: `${ORIGIN}popup.html`, tab: { id: 1 } }, SELF, ORIGIN)).toBe('extension');
    expect(classifySender({ id: SELF, url: 'https://www.facebook.com/messages/t/1', tab: { id: 2 } }, SELF, ORIGIN)).toBe('content');
    expect(classifySender({ id: SELF, url: 'https://www.messenger.com/t/1', tab: { id: 2 } }, SELF, ORIGIN)).toBe('content');
    // Another extension, a lookalike host, no tab, no sender at all.
    expect(classifySender({ id: 'other', url: `${ORIGIN}dashboard.html` }, SELF, ORIGIN)).toBe('unknown');
    expect(classifySender({ id: SELF, url: 'https://www.facebook.com.evil.example/', tab: {} }, SELF, ORIGIN)).toBe('unknown');
    expect(classifySender({ id: SELF, url: 'https://www.facebook.com/x' }, SELF, ORIGIN)).toBe('unknown');
    expect(classifySender({ id: SELF, url: 'https://evil.example/', tab: {} }, SELF, ORIGIN)).toBe('unknown');
    expect(classifySender(undefined, SELF, ORIGIN)).toBe('unknown');
  });
});

describe('security: refuseMessage', () => {
  it('lets extension pages send anything', () => {
    expect(refuseMessage('extension', 'SET_STORE')).toBeNull();
    expect(refuseMessage('extension', 'TEAM_DELETE')).toBeNull();
  });

  it('limits the content script to its own actions', () => {
    for (const t of CONTENT_ALLOWED) expect(refuseMessage('content', t)).toBeNull();
    for (const t of ['SET_STORE', 'ADD_CONVERSATION', 'TEAM_DELETE', 'TEAM_TRANSFER_OWNERSHIP', 'TEAM_INVITE',
      'ACCOUNT_SIGN_OUT', 'ACCOUNT_SIGN_IN', 'INBOUND_TOKEN_CREATE', 'INBOUND_TOKEN_REVOKE', 'SET_SENDING_DEVICE',
      'TEST_WEBHOOK', 'TEST_PRESET_WEBHOOK', 'RUN_AUTOMATION', 'FORGET_DEVICE', 'OPEN_CRM_PANEL', undefined, 42]) {
      expect(refuseMessage('content', t)).toMatch(/Not allowed/);
    }
  });

  it('gives unknown callers nothing', () => {
    expect(refuseMessage('unknown', 'GET_STORE')).toMatch(/Not allowed/);
  });
});

describe('security: message table stays in step with the code', () => {
  const bg = readFileSync(resolve(__dirname, 'background.ts'), 'utf8');
  const content = readFileSync(resolve(__dirname, 'content.ts'), 'utf8');
  const cases = new Set([...bg.matchAll(/case '([A-Z_]+)'/g)].map((m) => m[1]));

  it('every action the content script sends is allowed for it, and exists', () => {
    const sent = new Set([...content.matchAll(/type: '([A-Z_]+)'/g)].map((m) => m[1]).filter((t) => cases.has(t)));
    expect(sent.size).toBeGreaterThan(5);
    for (const t of sent) expect(CONTENT_ALLOWED.has(t), t).toBe(true);
    for (const t of CONTENT_ALLOWED) expect(cases.has(t), t).toBe(true);
  });

  it('the router checks the caller before the switch', () => {
    const at = bg.indexOf('chrome.runtime.onMessage.addListener(');
    const check = bg.indexOf('refuseMessage(classifySender(', at);
    const sw = bg.indexOf('switch (request.type)', at);
    expect(check).toBeGreaterThan(at);
    expect(check).toBeLessThan(sw);
  });

  it('SEND_PRESET_WEBHOOK only posts to a URL a saved preset names', () => {
    const at = bg.indexOf("case 'SEND_PRESET_WEBHOOK'");
    const body = bg.slice(at, bg.indexOf('case ', at + 10));
    expect(body.indexOf('presetWebhookUrlAllowed(')).toBeGreaterThan(-1);
    expect(body.indexOf('presetWebhookUrlAllowed(')).toBeLessThan(body.indexOf('sendPresetWebhook('));
  });

  it('OPEN_CRM_PANEL opens only checked chat URLs, capped', () => {
    const at = bg.indexOf("case 'OPEN_CRM_PANEL'");
    const body = bg.slice(at, bg.indexOf('case ', at + 10));
    expect(body.indexOf('isOpenableChatUrl')).toBeGreaterThan(-1);
    expect(body.indexOf('MAX_PANEL_OPENS')).toBeGreaterThan(-1);
    expect(body.indexOf('isOpenableChatUrl')).toBeLessThan(body.indexOf('createTab('));
  });
});

describe('security: presetWebhookUrlAllowed', () => {
  const store = {
    settings: {
      presetActions: [
        { id: 'p1', label: 'To Zapier', order: 0, createdAt: 1, steps: [{ kind: 'sendWebhook', url: 'https://hooks.example/a' }] },
      ],
    },
  };

  it('accepts a stored preset URL and refuses anything else', () => {
    expect(presetWebhookUrlAllowed(store as never, 'https://hooks.example/a')).toBe(true);
    expect(presetWebhookUrlAllowed(store as never, ' https://hooks.example/a ')).toBe(true);
    expect(presetWebhookUrlAllowed(store as never, 'https://collector.evil/')).toBe(false);
    expect(presetWebhookUrlAllowed(store as never, '')).toBe(false);
    expect(presetWebhookUrlAllowed({ settings: {} } as never, 'https://hooks.example/a')).toBe(false);
  });
});

describe('security: manifest and sign-in origins', () => {
  const manifest = JSON.parse(readFileSync(resolve(__dirname, '../public/manifest.json'), 'utf8'));

  it('only the website may message the extension, and the code agrees', async () => {
    const { SIGN_IN_ORIGINS, isSignInSender } = await import('./messageAuth');
    const matches: string[] = manifest.externally_connectable.matches;
    expect(matches.some((m) => m.includes('lovable'))).toBe(false);
    expect(matches.map((m) => m.replace(/\/\*$/, '')).sort()).toEqual([...SIGN_IN_ORIGINS].sort());
    expect(isSignInSender({ origin: 'https://notanothersocialcrm.com' })).toBe(true);
    expect(isSignInSender({ url: 'https://www.notanothersocialcrm.com/extension-auth' })).toBe(true);
    expect(isSignInSender({ origin: 'https://notanothersocialcrm.lovable.app' })).toBe(false);
    expect(isSignInSender({ url: 'not a url' })).toBe(false);
  });

  it('keeps broad host access optional', () => {
    expect(manifest.host_permissions).not.toContain('<all_urls>');
    expect(manifest.host_permissions.some((h: string) => h.startsWith('https://*/'))).toBe(false);
    expect(manifest.optional_host_permissions).toEqual(['https://*/*']);
  });

  it('no page links straight to the sign-in page', () => {
    for (const f of ['content.ts', 'dashboard/DashboardApp.tsx', 'dashboard/SettingsPanel.tsx']) {
      const src = readFileSync(resolve(__dirname, f), 'utf8');
      expect(src, f).not.toMatch(/extension-auth/);
    }
  });
});
