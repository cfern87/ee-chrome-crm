// Render tests for Settings → Account & plan → Team: the owner's ⋯ menu on
// each member (transfer ownership, make / remove admin), who sees it, and
// what an admin and a plain member see instead.

import React from 'react';
import { describe, it, expect, afterEach } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { TeamPanel, memberRoleLabel, sortMembers } from './TeamSettings';
import { TEAM_ROLES_SETUP_MESSAGE, type TeamMember, type TeamRole, type WorkspaceInfo } from '../team';
import type { WorkspacesView } from '../teamService';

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

type Msg = { type: string; payload?: Record<string, unknown> };

/** A fake background worker; `reply` answers each message (null = no answer). */
function fakeBackground(reply: (msg: Msg) => unknown) {
  const sent: Msg[] = [];
  (globalThis as { chrome?: unknown }).chrome = {
    runtime: {
      lastError: undefined,
      sendMessage: (msg: Msg, cb: (r: unknown) => void) => {
        sent.push(msg);
        setTimeout(() => cb(reply(msg) ?? null), 0);
      },
    },
  };
  return sent;
}

const team = (role: TeamRole, over: Partial<WorkspaceInfo> = {}): WorkspaceInfo => ({
  id: 't1', name: 'Acme', role, status: 'active', ownerEmail: 'boss@x.y', memberCount: 4, seatLimit: 5,
  freeSeats: 2, paidSeats: 3, maxSeats: 10, seatPurchasePolicy: 'owner', seatsBuyable: 0, active: true, ...over,
});

const member = (email: string, role: TeamRole, status: 'active' | 'invited' = 'active'): TeamMember =>
  ({ email, role, status, invited_at: '2026-01-01', joined_at: status === 'active' ? '2026-01-02' : null });

const MEMBERS = [
  member('boss@x.y', 'owner'),
  member('ann@x.y', 'member'),
  member('ada@x.y', 'admin'),
  member('ivy@x.y', 'member', 'invited'),
];

function view(t: WorkspaceInfo, me: string): WorkspacesView {
  return { active: 'personal', list: [t], checkedAt: Date.now(), isPro: true, myEmail: me };
}

async function settle() {
  await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
}

async function render(reply: (msg: Msg) => unknown) {
  const sent = fakeBackground(reply);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<TeamPanel />); });
  await settle();
  await settle();
  return sent;
}

const q = (sel: string) => container!.querySelector(sel) as HTMLElement | null;
const moreButtons = () => [...container!.querySelectorAll('button[aria-haspopup="menu"]')] as HTMLButtonElement[];
const buttonByText = (text: string, scope: ParentNode = container!) =>
  ([...scope.querySelectorAll('button')] as HTMLButtonElement[]).find((b) => b.textContent?.trim() === text) || null;

async function click(el: HTMLElement | null) {
  expect(el).toBeTruthy();
  await act(async () => { el!.click(); });
  await settle();
}

/** The owner's view, with `extra` answering anything beyond the list and members. */
function ownerReplies(extra: (msg: Msg) => unknown = () => ({ ok: true })) {
  return (msg: Msg) => {
    if (msg.type === 'TEAM_WORKSPACES') return view(team('owner', { ownerEmail: 'boss@x.y' }), 'boss@x.y');
    if (msg.type === 'TEAM_MEMBERS') return { ok: true, members: MEMBERS };
    return extra(msg);
  };
}

describe('the owner sees a ⋯ menu on every other member', () => {
  it('one per member, none on the owner row', async () => {
    await render(ownerReplies());
    expect(moreButtons().map((b) => b.getAttribute('aria-label'))).toEqual([
      'More for ada@x.y', 'More for ann@x.y', 'More for ivy@x.y',
    ]);
    expect(q('[aria-label="More for boss@x.y"]')).toBeNull();
  });

  it('lists the owner first, then admins, then members', async () => {
    await render(ownerReplies());
    const text = container!.textContent || '';
    expect(text.indexOf('boss@x.y')).toBeLessThan(text.indexOf('ada@x.y'));
    expect(text.indexOf('ada@x.y')).toBeLessThan(text.indexOf('ann@x.y'));
  });

  it('"Make admin" promotes a member', async () => {
    const sent = await render(ownerReplies());
    await click(q('[aria-label="More for ann@x.y"]'));
    const menu = q('[role="menu"]')!;
    expect([...menu.querySelectorAll('[role="menuitem"]')].map((b) => b.textContent?.trim()))
      .toEqual(['Transfer ownership…', 'Make admin']);
    await click(buttonByText('Make admin', menu));
    expect(sent.filter((m) => m.type === 'TEAM_SET_ROLE')).toEqual([
      { type: 'TEAM_SET_ROLE', payload: { teamId: 't1', email: 'ann@x.y', role: 'admin' } },
    ]);
    expect(q('[role="menu"]')).toBeNull();
    expect(container!.textContent).toContain('ann@x.y is now an admin of Acme.');
  });

  it('an admin gets "Remove admin" instead', async () => {
    const sent = await render(ownerReplies());
    await click(q('[aria-label="More for ada@x.y"]'));
    const menu = q('[role="menu"]')!;
    expect(buttonByText('Make admin', menu)).toBeNull();
    await click(buttonByText('Remove admin', menu));
    expect(sent.find((m) => m.type === 'TEAM_SET_ROLE')?.payload).toEqual({ teamId: 't1', email: 'ada@x.y', role: 'member' });
  });

  it('transfer asks first, and only sends on confirm', async () => {
    const sent = await render(ownerReplies());
    await click(q('[aria-label="More for ann@x.y"]'));
    await click(buttonByText('Transfer ownership…', q('[role="menu"]')!));
    const dialog = q('[role="alertdialog"]');
    expect(dialog?.textContent).toContain('Make ann@x.y the owner of Acme?');
    expect(sent.some((m) => m.type === 'TEAM_TRANSFER_OWNERSHIP')).toBe(false);
    await click(buttonByText('Transfer ownership', dialog!));
    expect(sent.filter((m) => m.type === 'TEAM_TRANSFER_OWNERSHIP')).toEqual([
      { type: 'TEAM_TRANSFER_OWNERSHIP', payload: { teamId: 't1', email: 'ann@x.y' } },
    ]);
    expect(q('[role="alertdialog"]')).toBeNull();
    expect(container!.textContent).toContain("ann@x.y now owns Acme. You're an admin of it.");
  });

  it('cancelling the confirm sends nothing', async () => {
    const sent = await render(ownerReplies());
    await click(q('[aria-label="More for ann@x.y"]'));
    await click(buttonByText('Transfer ownership…', q('[role="menu"]')!));
    await click(buttonByText('Cancel', q('[role="alertdialog"]')!));
    expect(q('[role="alertdialog"]')).toBeNull();
    expect(sent.some((m) => m.type === 'TEAM_TRANSFER_OWNERSHIP')).toBe(false);
  });

  it('transfer is unavailable for someone who has not joined yet', async () => {
    await render(ownerReplies());
    await click(q('[aria-label="More for ivy@x.y"]'));
    expect(buttonByText('Transfer ownership…', q('[role="menu"]')!)!.disabled).toBe(true);
  });

  it('shows a clear error when the server lacks the update, and keeps the confirm open', async () => {
    await render(ownerReplies((msg) => (msg.type === 'TEAM_TRANSFER_OWNERSHIP'
      ? { ok: false, error: TEAM_ROLES_SETUP_MESSAGE } : { ok: true })));
    await click(q('[aria-label="More for ann@x.y"]'));
    await click(buttonByText('Transfer ownership…', q('[role="menu"]')!));
    await click(buttonByText('Transfer ownership', q('[role="alertdialog"]')!));
    expect(container!.textContent).toContain(TEAM_ROLES_SETUP_MESSAGE);
    expect(q('[role="alertdialog"]')).toBeTruthy();
  });

  it('Escape closes the menu', async () => {
    await render(ownerReplies());
    await click(q('[aria-label="More for ann@x.y"]'));
    expect(q('[role="menu"]')).toBeTruthy();
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
    expect(q('[role="menu"]')).toBeNull();
  });
});

describe('non-owners', () => {
  it('a plain member sees no menu and no member list', async () => {
    const sent = await render((msg) => {
      if (msg.type === 'TEAM_WORKSPACES') return view(team('member'), 'ann@x.y');
      if (msg.type === 'TEAM_MEMBERS') return { ok: true, members: MEMBERS };
      return { ok: true };
    });
    expect(container!.textContent).toContain('Member of Acme');
    expect(moreButtons()).toHaveLength(0);
    expect(sent.some((m) => m.type === 'TEAM_MEMBERS')).toBe(false);
  });

  it('an admin sees the members, can remove plain members only, and has no menu or delete', async () => {
    await render((msg) => {
      if (msg.type === 'TEAM_WORKSPACES') return view(team('admin'), 'ada@x.y');
      if (msg.type === 'TEAM_MEMBERS') return { ok: true, members: MEMBERS };
      return { ok: true };
    });
    expect(container!.textContent).toContain('Admin of Acme (owner boss@x.y)');
    expect(moreButtons()).toHaveLength(0);
    // Remove for ann, Cancel invite for ivy; nothing for the owner or the admin.
    expect(([...container!.querySelectorAll('button')] as HTMLButtonElement[])
      .filter((b) => ['Remove', 'Cancel invite'].includes(b.textContent!.trim())).length).toBe(2);
    expect(buttonByText('Delete team…')).toBeNull();
    expect(container!.textContent).not.toContain('Let members buy seats');
    expect(buttonByText('Leave…')).toBeTruthy();
    expect(buttonByText('Invite')).toBeTruthy();
  });
});

describe('member helpers', () => {
  it('labels roles', () => {
    expect(MEMBERS.map(memberRoleLabel)).toEqual(['owner', 'member', 'admin', 'invited — not joined yet']);
    expect(memberRoleLabel(member('x@y.z', 'admin', 'invited'))).toBe('admin · invited — not joined yet');
  });

  it('sorts owner, admins, members, keeping the server order within each', () => {
    expect(sortMembers(MEMBERS).map((m) => m.email)).toEqual(['boss@x.y', 'ada@x.y', 'ann@x.y', 'ivy@x.y']);
  });
});
