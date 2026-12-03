// Team workspaces UI: the switcher in the top bar and the Team card in
// Settings → Account & plan. All state lives in the background worker
// (teamService.ts); these components only ask it and render the answer.

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { PLATFORM_URL } from '../license';
import {
  ACTIVE_WORKSPACE_KEY, PERSONAL_WORKSPACE, TEAM_PRICING_COPY, WORKSPACES_CACHE_KEY, WORKSPACE_NOTICE_KEY,
  addSeatsBlockedReason, addSeatsUrl, canManageMembers, isTeamFullError, isTeamWorkspace, localGet, localSet, seatBreakdown,
  type TeamMember, type TeamRole, type WorkspaceInfo, type WorkspaceNotice,
} from '../team';
import type { WorkspacesView } from '../teamService';
import type { TeamVersion } from '../team';
import { TRUST_KEY, type PendingTrust } from '../teamTrust';
import type { TeamSeed } from '../workspaceTransfer';
import { Banner, Button, ButtonLink, Card, IconButton, Input, Select, Stack, Text, Toggle, color, space } from '../ui/primitives';
import { elevation, layer } from '../ui/tokens';
import { sendBg, formatRelativeTime } from './shared';

type Result = { ok: boolean; error?: string; warning?: string };

/** The workspace list + active workspace, kept current across tabs. */
export function useWorkspaces(): { view: WorkspacesView | null; reload: (refresh?: boolean) => Promise<void> } {
  const [view, setView] = useState<WorkspacesView | null>(null);
  const reload = useCallback(async (refresh = false) => {
    const v = await sendBg<WorkspacesView>({ type: 'TEAM_WORKSPACES', payload: { refresh } }, 20_000);
    if (v) setView(v);
  }, []);
  useEffect(() => {
    void reload();
    try {
      const handler = (changes: Record<string, unknown>, area: string) => {
        if (area === 'local' && (ACTIVE_WORKSPACE_KEY in changes || WORKSPACES_CACHE_KEY in changes)) void reload();
      };
      chrome.storage.onChanged.addListener(handler);
      return () => chrome.storage.onChanged.removeListener(handler);
    } catch { return undefined; }
  }, [reload]);
  return { view, reload };
}

const joined = (list: WorkspaceInfo[]) => list.filter((w) => w.status === 'active');

/**
 * A workspace change the user didn't make ("you were moved to Personal
 * because…"). Shown until dismissed — after one, every save lands somewhere
 * else, so it must not go unnoticed. The Messenger panel shows the same notice.
 */
export function WorkspaceNoticeBanner() {
  const [notice, setNotice] = useState<WorkspaceNotice | null>(null);
  useEffect(() => {
    const load = () => { void localGet<WorkspaceNotice>(WORKSPACE_NOTICE_KEY).then((n) => setNotice(n?.text ? n : null)); };
    load();
    try {
      const handler = (changes: Record<string, unknown>, area: string) => {
        if (area === 'local' && WORKSPACE_NOTICE_KEY in changes) load();
      };
      chrome.storage.onChanged.addListener(handler);
      return () => chrome.storage.onChanged.removeListener(handler);
    } catch { return undefined; }
  }, []);
  if (!notice) return null;
  return (
    <div style={{ padding: `${space.sm}px ${space.md}px 0` }}>
      <Banner tone="warning" live>
        {notice.text}{' '}
        <Button variant="link" size="sm" onClick={() => { void localSet(WORKSPACE_NOTICE_KEY, null); setNotice(null); }}>Dismiss</Button>
      </Banner>
    </div>
  );
}

/**
 * Top-bar switcher. Only rendered once the user is in at least one team, so
 * nobody else ever sees it.
 */
export function WorkspaceSwitcher() {
  const { view } = useWorkspaces();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (!view) return null;
  const teams = joined(view.list);
  if (!teams.length) return null;

  const change = async (id: string) => {
    setBusy(true);
    setError('');
    const r = await sendBg<Result>({ type: 'TEAM_SWITCH', payload: { id } }, 60_000);
    setBusy(false);
    if (!r?.ok) setError(r?.error || 'Could not switch workspace.');
  };

  const current = teams.find((w) => w.id === view.active);
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: space.xs }}>
      <Select
        aria-label="Workspace"
        title={error || 'Switch between your own contacts and shared team workspaces'}
        value={isTeamWorkspace(view.active) ? view.active : PERSONAL_WORKSPACE}
        disabled={busy}
        onChange={(e) => void change(e.target.value)}
        style={{ maxWidth: 220, borderColor: current ? color.accent.base : undefined }}
      >
        <option value={PERSONAL_WORKSPACE}>Personal</option>
        {teams.map((w) => (
          <option key={w.id} value={w.id}>
            {w.name}{w.active ? '' : ' (read-only)'}
          </option>
        ))}
      </Select>
      {busy && <Text size="micro" tone="muted">Switching…</Text>}
      {error && <Text size="micro" tone="danger">{error}</Text>}
    </div>
  );
}

/** Settings → Account & plan → Team. */
export function TeamPanel() {
  const { view, reload } = useWorkspaces();
  const [status, setStatus] = useState<{ tone: 'success' | 'warning' | 'danger' | 'info'; msg: string } | null>(null);
  const [busy, setBusy] = useState(false);

  // Seats are bought on the website; refetch when the user comes back so new
  // seats show up. Throttled: focus and visibility often fire together.
  useEffect(() => {
    let last = 0;
    const onBack = () => {
      if (document.visibilityState !== 'visible' || Date.now() - last < 3000) return;
      last = Date.now();
      void reload(true);
    };
    window.addEventListener('focus', onBack);
    document.addEventListener('visibilitychange', onBack);
    return () => {
      window.removeEventListener('focus', onBack);
      document.removeEventListener('visibilitychange', onBack);
    };
  }, [reload]);

  const run: Run = async (message, success, timeout = 30_000, onError) => {
    setBusy(true);
    setStatus(null);
    const r = await sendBg<Result>(message, timeout);
    setBusy(false);
    if (r?.ok && r.warning) setStatus({ tone: 'warning', msg: r.warning });
    else if (r?.ok) setStatus({ tone: 'success', msg: success });
    else if (!(r?.error && onError?.(r.error))) setStatus({ tone: 'danger', msg: r?.error || 'No answer from the extension. Try again.' });
    await reload();
    return !!r?.ok;
  };

  if (!view) {
    return (
      <Card style={{ marginBottom: space.md }}>
        <Text as="h3" size="strong" weight="semibold" style={{ margin: 0 }}>Team</Text>
      </Card>
    );
  }

  const owned = view.list.filter((w) => w.role === 'owner' && w.status === 'active');
  // Teams the user helps run (admin): the member list and invites, but not
  // billing, roles or deleting the team.
  const managed = view.list.filter((w) => w.role === 'admin' && w.status === 'active');
  const invites = view.list.filter((w) => w.status === 'invited');
  const memberOf = view.list.filter((w) => !canManageMembers(w) && w.status === 'active');
  const setupPending = !!view.setupPending;

  return (
    <Card style={{ marginBottom: space.md }}>
      <Stack direction="row" align="center" justify="space-between">
        <Text as="h3" size="strong" weight="semibold" style={{ margin: 0 }}>Team</Text>
        <Button variant="link" disabled={busy} onClick={() => void reload(true)}>Refresh</Button>
      </Stack>
      <Text as="p" size="small" tone="muted" leading="relaxed" style={{ margin: `${space.xs}px 0 ${space.md}px` }}>
        Share one set of contacts with your team. Everyone you invite gets a workspace switcher and can read and
        edit the shared contacts; your personal workspace stays private. Billing stays on your account.{' '}
        {TEAM_PRICING_COPY}
      </Text>

      {setupPending && <Banner tone="warning">{view.error}</Banner>}
      {!setupPending && view.error && <Banner tone="warning">Couldn't reach the server: {view.error}</Banner>}

      {status && <div style={{ marginBottom: space.md }}><Banner tone={status.tone} live>{status.msg}</Banner></div>}

      {isTeamWorkspace(view.active) && <HeldForApproval workspace={view.active} />}

      {invites.map((w) => (
        <div key={w.id} style={{ padding: space.md, background: color.accent.subtle, borderRadius: 8, marginBottom: space.sm }}>
          <Text as="div" size="small"><strong>{w.ownerEmail || 'Someone'}</strong> invited you to <strong>{w.name}</strong>.</Text>
          <Stack direction="row" gap="sm" style={{ marginTop: space.sm }}>
            <Button variant="primary" size="sm" disabled={busy}
              onClick={() => void run({ type: 'TEAM_ACCEPT', payload: { teamId: w.id } }, `You joined ${w.name} and it's open now. Switch back to Personal any time from the switcher at the top.`)}>
              Accept
            </Button>
            <Button variant="ghost" size="sm" disabled={busy}
              onClick={() => void run({ type: 'TEAM_LEAVE', payload: { teamId: w.id } }, 'Invite declined.')}>
              Decline
            </Button>
          </Stack>
        </div>
      ))}

      {memberOf.map((w) => (
        <MemberOfRow key={w.id} w={w} busy={busy} active={view.active === w.id}
          onLeave={() => void run({ type: 'TEAM_LEAVE', payload: { teamId: w.id } }, `You left ${w.name}.`)} />
      ))}

      {managed.map((team) => (
        <div key={team.id} style={{ padding: space.md, border: `1px solid ${color.border.subtle}`, borderRadius: 8, marginBottom: space.sm }}>
          <OwnerTeam team={team} view={view} busy={busy} run={run} />
        </div>
      ))}

      {owned.map((team, i) => (
        <div key={team.id} style={i > 0 ? { marginTop: space.lg, paddingTop: space.lg, borderTop: `1px solid ${color.border.subtle}` } : undefined}>
          <OwnerTeam team={team} view={view} busy={busy} run={run} />
        </div>
      ))}
      {!setupPending && (
        view.isPro
          ? <NewTeam busy={busy} run={run} ownsOne={owned.length > 0} />
          : owned.length === 0 && <ProGate />
      )}
    </Card>
  );
}

function ProGate() {
  return (
    <div style={{ padding: space.md, background: color.surface.sunken, borderRadius: 8 }}>
      <Text as="p" size="small" style={{ margin: `0 0 ${space.sm}px` }}>
        <strong>Team workspaces are part of Pro.</strong> Upgrade to invite teammates to a shared set of contacts.
        Invited teammates don't need their own subscription. {TEAM_PRICING_COPY}
      </Text>
      <a href={`${PLATFORM_URL}/account/billing`} target="_blank" rel="noopener noreferrer"
        style={{ display: 'inline-block', background: color.special.base, color: color.surface.raised, textDecoration: 'none', padding: '8px 14px', borderRadius: 6, fontWeight: 600, fontSize: 13 }}>
        Upgrade to Pro
      </a>
    </div>
  );
}

/** `onError` may claim an error (return true) to show it its own way instead of in the status line. */
type Run = (message: unknown, success: string, timeout?: number, onError?: (error: string) => boolean) => Promise<boolean>;

const SEED_CHOICES: { id: TeamSeed; label: string; hint: string }[] = [
  {
    id: 'move',
    label: 'Move my whole Personal workspace into the team',
    hint: 'Contacts, tags, fields, saved searches, automations and webhooks all become the team\'s. Personal is left empty once the team has its copy.',
  },
  {
    id: 'copy',
    label: 'Copy my contacts, tags and fields',
    hint: 'Personal keeps everything; automations and webhooks stay personal.',
  },
  { id: 'empty', label: 'Start empty', hint: 'Personal is untouched.' },
];

/**
 * Create a team workspace. Shown in full while you own none; once you own one,
 * it folds behind "+ New team workspace" so the card leads with your teams —
 * but another can always be made.
 */
function NewTeam({ busy, run, ownsOne }: { busy: boolean; run: Run; ownsOne: boolean }) {
  const [open, setOpen] = useState(false);
  if (!ownsOne) return <CreateTeam busy={busy} run={run} />;
  return (
    <div style={{ marginTop: space.lg, paddingTop: space.lg, borderTop: `1px solid ${color.border.subtle}` }}>
      {open ? (
        <Stack gap="sm">
          <Stack direction="row" align="center" justify="space-between">
            <Text size="small" weight="semibold">New team workspace</Text>
            <Button variant="link" size="sm" onClick={() => setOpen(false)}>Cancel</Button>
          </Stack>
          <CreateTeam busy={busy} run={async (m, s, t) => { const ok = await run(m, s, t); if (ok) setOpen(false); return ok; }} />
        </Stack>
      ) : (
        <Button variant="secondary" size="sm" disabled={busy} onClick={() => setOpen(true)}>+ New team workspace</Button>
      )}
    </div>
  );
}

function CreateTeam({ busy, run }: { busy: boolean; run: Run }) {
  const [name, setName] = useState('');
  const [seed, setSeed] = useState<TeamSeed>('copy');
  const [confirmMove, setConfirmMove] = useState(false);
  const create = () => {
    setConfirmMove(false);
    const done = seed === 'move'
      ? 'Team created and your Personal workspace moved into it. Invite people below.'
      : 'Team created — you are now working in it. Invite people below.';
    void run({ type: 'TEAM_CREATE', payload: { name: name.trim(), seed } }, done, 120_000);
  };
  return (
    <Stack gap="sm">
      <Input placeholder="Team name, e.g. Acme Sales" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
      <div role="radiogroup" aria-label="What the team starts with" style={{ display: 'flex', flexDirection: 'column', gap: space.xs }}>
        {SEED_CHOICES.map((c) => (
          <label key={c.id} style={{ display: 'flex', gap: 8, alignItems: 'flex-start', fontSize: 12, cursor: 'pointer' }}>
            <input type="radio" name="team-seed" checked={seed === c.id} onChange={() => { setSeed(c.id); setConfirmMove(false); }} style={{ marginTop: 2 }} />
            <span>
              <strong>{c.label}</strong>
              <Text as="span" size="micro" tone="muted" style={{ display: 'block' }}>{c.hint}</Text>
            </span>
          </label>
        ))}
      </div>
      {confirmMove ? (
        <Stack direction="row" gap="sm" align="center" wrap>
          <Text size="micro" tone="warning">
            Everything in Personal moves to the team, and your teammates will see and edit it. Continue?
          </Text>
          <Button variant="primary" size="sm" disabled={busy} onClick={create}>Move and create</Button>
          <Button variant="ghost" size="sm" onClick={() => setConfirmMove(false)}>Cancel</Button>
        </Stack>
      ) : (
        <div>
          <Button variant="primary" disabled={busy || !name.trim()}
            onClick={() => (seed === 'move' ? setConfirmMove(true) : create())}>
            Create team workspace
          </Button>
        </div>
      )}
    </Stack>
  );
}

/** Opens the website's seat checkout for this team in a new tab. */
function AddSeatsButton({ team }: { team: WorkspaceInfo }) {
  return (
    <ButtonLink variant="secondary" size="sm" href={addSeatsUrl(team.id)} target="_blank" rel="noopener noreferrer">
      Add seats
    </ButtonLink>
  );
}

/**
 * "3 of 4 seats used", the included/paid/max breakdown, and either the
 * "Add seats" button or why there isn't one. All numbers come from the server.
 */
function SeatInfo({ team }: { team: WorkspaceInfo }) {
  const reason = addSeatsBlockedReason(team);
  return (
    <Stack gap="xs">
      <Stack direction="row" align="center" justify="space-between" gap="sm" wrap>
        <div>
          <Text as="div" size="small">{team.memberCount} of {team.seatLimit} seats used</Text>
          <Text as="div" size="micro" tone="muted">{seatBreakdown(team)}</Text>
        </div>
        {team.seatsBuyable > 0 && <AddSeatsButton team={team} />}
      </Stack>
      {team.memberCount > team.seatLimit && (
        <Text as="div" size="micro" tone="warning">
          This team has more people than seats. Everyone stays, but no one new can be invited until seats are added.
        </Text>
      )}
      {reason && <Text as="div" size="micro" tone="muted">{reason}</Text>}
    </Stack>
  );
}

/** Owner only: "Let members buy seats". */
function SeatPolicyToggle({ team, busy, run }: { team: WorkspaceInfo; busy: boolean; run: Run }) {
  const on = team.seatPurchasePolicy === 'members';
  return (
    <div>
      <Toggle
        label="Let members buy seats"
        checked={on}
        disabled={busy}
        onChange={(e) => void run(
          { type: 'TEAM_SET_SEAT_POLICY', payload: { teamId: team.id, policy: e.target.checked ? 'members' : 'owner' } },
          e.target.checked ? 'Members can now add seats to this team.' : 'Only you can add seats to this team now.',
        )}
      />
      <Text as="div" size="micro" tone="muted">When off, only you can add seats to this team.</Text>
    </div>
  );
}

/** "Leave…", then a confirm. */
function LeaveButton({ busy, onLeave }: { busy: boolean; onLeave: () => void }) {
  const [confirm, setConfirm] = useState(false);
  return confirm ? (
    <Stack direction="row" gap="sm" align="center">
      <Text size="micro" tone="danger">Leave? Your copy on this machine is removed.</Text>
      <Button variant="danger-solid" size="sm" disabled={busy} onClick={onLeave}>Leave team</Button>
      <Button variant="ghost" size="sm" onClick={() => setConfirm(false)}>Cancel</Button>
    </Stack>
  ) : (
    <Button variant="danger" size="sm" disabled={busy} onClick={() => setConfirm(true)}>Leave…</Button>
  );
}

function MemberOfRow({ w, busy, active, onLeave }: { w: WorkspaceInfo; busy: boolean; active: boolean; onLeave: () => void }) {
  return (
    <div style={{ padding: space.md, border: `1px solid ${color.border.subtle}`, borderRadius: 8, marginBottom: space.sm }}>
      <Text as="div" size="small">
        Member of <strong>{w.name}</strong> (owner {w.ownerEmail || 'unknown'}){active && ' · current workspace'}
      </Text>
      {!w.active && (
        <Text as="div" size="micro" tone="warning">Read-only: the owner's Pro plan isn't active.</Text>
      )}
      <div style={{ marginTop: space.sm }}><SeatInfo team={w} /></div>
      <div style={{ marginTop: space.sm }}><LeaveButton busy={busy} onLeave={onLeave} /></div>
    </div>
  );
}

const ROLE_ORDER: Record<TeamRole, number> = { owner: 0, admin: 1, member: 2 };

/** Owner first, then admins, then members; the server's order within each. */
export function sortMembers(list: TeamMember[]): TeamMember[] {
  return list.map((m, i) => ({ m, i }))
    .sort((a, b) => (ROLE_ORDER[a.m.role] ?? 2) - (ROLE_ORDER[b.m.role] ?? 2) || a.i - b.i)
    .map((x) => x.m);
}

/** "owner", "admin", "member", "invited — not joined yet", "admin · invited — not joined yet". */
export function memberRoleLabel(m: TeamMember): string {
  if (m.role === 'owner') return 'owner';
  if (m.status === 'invited') return m.role === 'admin' ? 'admin · invited — not joined yet' : 'invited — not joined yet';
  return m.role === 'admin' ? 'admin' : 'member';
}

/**
 * The owner's ⋯ menu on another member's row: hand the team over, or make
 * them an admin (or a member again).
 */
function MemberMenu({ member, disabled, onTransfer, onSetRole }: {
  member: TeamMember;
  disabled: boolean;
  onTransfer: () => void;
  onSetRole: (role: 'admin' | 'member') => void;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);
  const joinedYet = member.status === 'active';
  const pick = (fn: () => void) => { setOpen(false); fn(); };
  const item: React.CSSProperties = { display: 'block', width: '100%', textAlign: 'left' };
  return (
    <div ref={box} style={{ position: 'relative' }}>
      <IconButton label={`More for ${member.email}`} aria-haspopup="menu" aria-expanded={open} disabled={disabled}
        onClick={() => setOpen((o) => !o)}>⋯</IconButton>
      {open && (
        <div role="menu" aria-label={`Actions for ${member.email}`}
          style={{ position: 'absolute', right: 0, top: '100%', zIndex: layer.popover, marginTop: 4, minWidth: 200, padding: 4, background: color.surface.raised, border: `1px solid ${color.border.subtle}`, borderRadius: 8, boxShadow: elevation.md }}>
          <Button role="menuitem" variant="ghost" size="sm" style={item} disabled={!joinedYet}
            title={joinedYet ? undefined : 'They need to accept the invite first.'}
            onClick={() => pick(onTransfer)}>
            Transfer ownership…
          </Button>
          <Button role="menuitem" variant="ghost" size="sm" style={item}
            onClick={() => pick(() => onSetRole(member.role === 'admin' ? 'member' : 'admin'))}>
            {member.role === 'admin' ? 'Remove admin' : 'Make admin'}
          </Button>
        </div>
      )}
    </div>
  );
}

/**
 * One team the user runs. The owner gets everything; an admin gets the member
 * list (removing plain members only), invites, seats and Leave — no roles,
 * seat policy or delete.
 */
function OwnerTeam({ team, view, busy, run }: { team: WorkspaceInfo; view: WorkspacesView; busy: boolean; run: Run }) {
  const isOwner = team.role === 'owner';
  const [members, setMembers] = useState<TeamMember[] | null>(null);
  // Whose row asked for "Transfer ownership…" (the confirm is open).
  const [transferTo, setTransferTo] = useState<string | null>(null);
  const [email, setEmail] = useState('');
  // The server's "This team is full…" answer, shown with the Add seats button.
  const [fullError, setFullError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const full = team.memberCount >= team.seatLimit;
  // Seats bought (or freed) since the "full" answer: drop it.
  useEffect(() => { setFullError(''); }, [team.seatLimit, team.memberCount]);
  // Where the team's data goes before it's deleted ('' = nowhere).
  const [mergeInto, setMergeInto] = useState<string>(PERSONAL_WORKSPACE);
  const mergeTargets = joined(view.list).filter((w) => w.id !== team.id && w.active);

  const loadMembers = useCallback(async () => {
    const r = await sendBg<{ ok: boolean; members?: TeamMember[] }>({ type: 'TEAM_MEMBERS', payload: { teamId: team.id } });
    if (r?.ok) setMembers(sortMembers(r.members || []));
  }, [team.id]);
  useEffect(() => { void loadMembers(); }, [loadMembers, team.memberCount]);

  const act: Run = async (message, success, timeout, onError) => {
    const ok = await run(message, success, timeout, onError);
    await loadMembers();
    return ok;
  };

  const inThisTeam = view.active === team.id;
  const sync = inThisTeam ? view.sync : undefined;

  return (
    <Stack gap="sm">
      {isOwner ? (
        <Text as="div" size="small">
          You own <strong>{team.name}</strong>
          {!team.active && <Text size="small" tone="warning"> · read-only until your Pro plan is active again</Text>}
        </Text>
      ) : (
        <Text as="div" size="small">
          Admin of <strong>{team.name}</strong> (owner {team.ownerEmail || 'unknown'}){inThisTeam && ' · current workspace'}
          {!team.active && <Text size="small" tone="warning"> · read-only: the owner's Pro plan isn't active</Text>}
        </Text>
      )}
      {sync && (
        <Text as="div" size="micro" tone={sync.lastError ? 'warning' : 'muted'}>
          {sync.lastError
            ? `Last sync problem: ${sync.lastError}`
            : `Synced ${sync.lastSyncAt ? formatRelativeTime(sync.lastSyncAt) : 'not yet'}${sync.dirty ? ' · changes waiting to upload' : ''}`}
        </Text>
      )}

      {/* No overflow clipping: the ⋯ menu opens past the box's edge. */}
      <div style={{ border: `1px solid ${color.border.subtle}`, borderRadius: 8 }}>
        {(members || []).map((m) => (
          <div key={m.email} style={{ display: 'flex', alignItems: 'center', gap: space.sm, padding: `${space.sm}px ${space.md}px`, borderTop: `1px solid ${color.border.subtle}` }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <Text size="small" weight="semibold">{m.email}</Text>
              <Text size="micro" tone="muted">{' '}{memberRoleLabel(m)}</Text>
            </div>
            {/* The owner can remove anyone but themselves; an admin only plain members and invites. */}
            {m.role !== 'owner' && (isOwner || m.role === 'member') && (
              <Button variant="ghost" size="sm" disabled={busy}
                onClick={() => void act({ type: 'TEAM_REMOVE_MEMBER', payload: { teamId: team.id, email: m.email } }, `${m.email} removed.`)}>
                {m.status === 'invited' ? 'Cancel invite' : 'Remove'}
              </Button>
            )}
            {isOwner && m.role !== 'owner' && (
              <MemberMenu member={m} disabled={busy}
                onTransfer={() => setTransferTo(m.email)}
                onSetRole={(role) => void act(
                  { type: 'TEAM_SET_ROLE', payload: { teamId: team.id, email: m.email, role } },
                  role === 'admin' ? `${m.email} is now an admin of ${team.name}.` : `${m.email} is no longer an admin.`,
                )} />
            )}
          </div>
        ))}
        {members === null && <div style={{ padding: space.md }}><Text size="small" tone="muted">Loading members…</Text></div>}
      </div>

      {isOwner && transferTo && (
        <div role="alertdialog" aria-label="Transfer ownership"
          style={{ padding: space.md, border: `1px solid ${color.danger.base}`, borderRadius: 8 }}>
          <Stack gap="sm">
            <Text as="div" size="small">
              Make <strong>{transferTo}</strong> the owner of <strong>{team.name}</strong>? You'll stay on as an admin.
            </Text>
            <Text as="div" size="micro" tone="muted" leading="relaxed">
              The team then runs on their Pro plan (they need one), only they can change roles or seat settings or
              delete the team, and scheduled automations set to run on the owner's computer move to theirs. Only they
              can give ownership back.
            </Text>
            <Stack direction="row" gap="sm" align="center">
              <Button variant="danger-solid" size="sm" disabled={busy}
                onClick={() => {
                  const to = transferTo;
                  void act({ type: 'TEAM_TRANSFER_OWNERSHIP', payload: { teamId: team.id, email: to } },
                    `${to} now owns ${team.name}. You're an admin of it.`)
                    .then((ok) => { if (ok) setTransferTo(null); });
                }}>
                Transfer ownership
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setTransferTo(null)}>Cancel</Button>
            </Stack>
          </Stack>
        </div>
      )}

      <SeatInfo team={team} />

      <form
        onSubmit={(e) => {
          e.preventDefault();
          const to = email.trim();
          if (!to || full) return;
          setFullError('');
          void act({ type: 'TEAM_INVITE', payload: { teamId: team.id, email: to } },
            `Invited ${to}. They'll see the invite under Settings → Account & plan after signing in to the extension with that email.`,
            undefined,
            (error) => { if (!isTeamFullError(error)) return false; setFullError(error); return true; })
            .then((ok) => { if (ok) setEmail(''); });
        }}
        style={{ display: 'flex', gap: space.sm }}
      >
        <Input type="email" placeholder={full ? 'All seats are taken' : 'teammate@company.com'} value={email}
          disabled={full || !team.active} onChange={(e) => setEmail(e.target.value)} style={{ flex: 1 }} />
        <Button type="submit" variant="primary" disabled={busy || full || !email.trim() || !team.active}>Invite</Button>
      </form>
      {fullError && (
        <Banner tone="warning" live>
          <Stack direction="row" align="center" justify="space-between" gap="sm" wrap>
            <span>{fullError}</span>
            {team.seatsBuyable > 0 && <AddSeatsButton team={team} />}
          </Stack>
        </Banner>
      )}

      {isOwner && <SeatPolicyToggle team={team} busy={busy} run={run} />}
      <VersionHistory team={team} busy={busy} run={run} />

      <Stack direction="row" gap="sm" align="center">
        {!inThisTeam && (
          <Button variant="secondary" size="sm" disabled={busy}
            onClick={() => void run({ type: 'TEAM_SWITCH', payload: { id: team.id } }, `Now working in ${team.name}.`, 60_000)}>
            Open {team.name}
          </Button>
        )}
        {inThisTeam && (
          <Button variant="secondary" size="sm" disabled={busy}
            onClick={() => void run({ type: 'TEAM_SYNC_NOW' }, 'Synced.', 60_000)}>
            Sync now
          </Button>
        )}
        {isOwner && !confirmDelete && (
          <Button variant="danger" size="sm" disabled={busy} onClick={() => setConfirmDelete(true)}>Delete team…</Button>
        )}
      </Stack>
      {!isOwner && <LeaveButton busy={busy} onLeave={() => void run({ type: 'TEAM_LEAVE', payload: { teamId: team.id } }, `You left ${team.name}.`)} />}
      {isOwner && confirmDelete && (
        <div style={{ padding: space.md, border: `1px solid ${color.danger.base}`, borderRadius: 8 }}>
          <Stack gap="sm">
            <Text as="div" size="small">
              Delete <strong>{team.name}</strong> for everyone in it? Before it goes, its contacts, tags, fields,
              saved searches, automations and webhooks can be merged into another workspace.
            </Text>
            <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 12 }}>
              Keep its data by merging into
              <Select aria-label="Merge the team into" value={mergeInto} onChange={(e) => setMergeInto(e.target.value)} style={{ maxWidth: 220 }}>
                <option value={PERSONAL_WORKSPACE}>Personal</option>
                {mergeTargets.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
                <option value="">Nowhere — discard it</option>
              </Select>
            </label>
            <Stack direction="row" gap="sm" align="center">
              <Button variant="danger-solid" size="sm" disabled={busy}
                onClick={() => {
                  const target = mergeInto ? (mergeInto === PERSONAL_WORKSPACE ? 'Personal' : mergeTargets.find((w) => w.id === mergeInto)?.name || 'the other workspace') : '';
                  void run(
                    { type: 'TEAM_DELETE', payload: { teamId: team.id, mergeInto: mergeInto || undefined } },
                    target ? `Team deleted. Its data was merged into ${target}, which is open now.` : 'Team deleted. Your personal workspace is untouched.',
                    120_000,
                  ).then((ok) => { if (ok) setConfirmDelete(false); });
                }}>
                {mergeInto ? 'Merge and delete team' : 'Delete team'}
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setConfirmDelete(false)}>Cancel</Button>
            </Stack>
          </Stack>
        </div>
      )}
    </Stack>
  );
}

/** Shown in Sync & devices while a team workspace is open. */
/**
 * Owner/admin: the team's earlier saved versions, with Restore. Protects
 * against a teammate (or a bad sync) wiping the shared data (security review
 * A1). Hidden behind a link; needs docs/SECURITY_SERVER_LOVABLE.md §2.
 */
function VersionHistory({ team, busy, run }: { team: WorkspaceInfo; busy: boolean; run: Run }) {
  const [open, setOpen] = useState(false);
  const [versions, setVersions] = useState<TeamVersion[] | null>(null);
  const [note, setNote] = useState('');
  const [confirm, setConfirm] = useState<number | null>(null);
  const load = useCallback(async () => {
    const r = await sendBg<{ ok: boolean; versions?: TeamVersion[]; error?: string; setupPending?: boolean }>({ type: 'TEAM_HISTORY', payload: { teamId: team.id } });
    if (r?.ok) { setVersions(r.versions || []); setNote(''); }
    else { setVersions([]); setNote(r?.setupPending ? 'Version history needs a server update first.' : (r?.error || 'Could not load versions.')); }
  }, [team.id]);
  if (!open) {
    return (
      <Button variant="link" size="sm" onClick={() => { setOpen(true); void load(); }} style={{ marginBottom: space.sm }}>
        Earlier versions…
      </Button>
    );
  }
  return (
    <div data-testid="team-history" style={{ padding: space.md, border: `1px solid ${color.border.subtle}`, borderRadius: 8, marginBottom: space.sm }}>
      <Text as="div" size="small" weight="semibold">Earlier versions</Text>
      <Text as="p" size="small" tone="muted" style={{ margin: `${space.xs}px 0 ${space.sm}px` }}>
        Restoring makes an earlier version the current one for everyone. Nothing is lost: the version it replaces stays in this list.
      </Text>
      {note && <Text as="div" size="small" tone="muted">{note}</Text>}
      {versions === null && <Text as="div" size="small" tone="muted">Loading…</Text>}
      {versions?.map((v) => (
        <Stack key={v.version} direction="row" align="center" justify="space-between" style={{ marginTop: space.xs }}>
          <Text as="div" size="small">
            v{v.version} · {v.savedAt ? new Date(v.savedAt).toLocaleString() : 'unknown time'} · {v.savedBy || 'unknown'} · {v.contacts} contacts
          </Text>
          {confirm === v.version ? (
            <Stack direction="row" gap="xs">
              <Button variant="danger" size="sm" disabled={busy}
                onClick={() => void run({ type: 'TEAM_RESTORE', payload: { teamId: team.id, version: v.version } }, `Restored version ${v.version}.`, 60_000).then(() => { setConfirm(null); void load(); })}>
                Restore v{v.version}
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setConfirm(null)}>Cancel</Button>
            </Stack>
          ) : (
            <Button variant="secondary" size="sm" disabled={busy} onClick={() => setConfirm(v.version)}>Restore…</Button>
          )}
        </Stack>
      ))}
      <Button variant="link" size="sm" onClick={() => setOpen(false)} style={{ marginTop: space.sm }}>Hide</Button>
    </div>
  );
}

/**
 * Teammate-changed webhooks, messaging automations and incoming-webhook
 * settings held on this computer until approved (teamTrust.ts, security
 * review A1). Hidden when nothing is waiting.
 */
export function HeldForApproval({ workspace }: { workspace: string }) {
  const [held, setHeld] = useState<PendingTrust[]>([]);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    const r = await sendBg<{ held: PendingTrust[] }>({ type: 'TRUST_PENDING', workspace });
    setHeld(r?.held || []);
  }, [workspace]);
  useEffect(() => {
    void load();
    try {
      const handler = (changes: Record<string, unknown>, area: string) => { if (area === 'local' && TRUST_KEY in changes) void load(); };
      chrome.storage.onChanged.addListener(handler);
      return () => chrome.storage.onChanged.removeListener(handler);
    } catch { return undefined; }
  }, [load]);
  if (!held.length) return null;
  const act = async (msg: unknown) => { setBusy(true); await sendBg(msg); setBusy(false); await load(); };
  return (
    <div data-testid="held-for-approval" style={{ padding: space.md, border: `1px solid ${color.border.subtle}`, borderRadius: 8, marginBottom: space.md }}>
      <Banner tone="warning">
        <strong>Webhooks waiting for approval on this computer.</strong> A teammate added these or changed where they
        post. This computer won't post contacts to them until you approve. Check the address before approving.
      </Banner>
      {held.map((h) => (
        <Stack key={`${h.kind}:${h.id}`} direction="row" align="center" justify="space-between" style={{ marginTop: space.sm }}>
          <div>
            <Text as="div" size="small" weight="semibold">{h.label}</Text>
            <Text as="div" size="small" tone="muted">{h.kind === 'webhook' ? 'Webhook' : h.kind === 'inbound' ? 'Settings' : 'Action'} · {h.detail}</Text>
          </div>
          <Button variant="secondary" size="sm" disabled={busy}
            onClick={() => void act({ type: 'TRUST_APPROVE', workspace, payload: { kind: h.kind, id: h.id } })}>
            Approve
          </Button>
        </Stack>
      ))}
      {held.length > 1 && (
        <Button variant="link" size="sm" disabled={busy} style={{ marginTop: space.sm }}
          onClick={() => void act({ type: 'TRUST_APPROVE_ALL', workspace })}>
          Approve all {held.length}
        </Button>
      )}
    </div>
  );
}

export function TeamSyncNotice() {
  const { view } = useWorkspaces();
  if (!view || !isTeamWorkspace(view.active)) return null;
  const team = view.list.find((w) => w.id === view.active);
  return (
    <div style={{ marginBottom: space.md }}>
      <Banner tone="info">
        You're in the <strong>{team?.name || 'team'}</strong> workspace, which syncs through your team, not Google Drive.
        Drive sync and Chrome Sync below apply to your <strong>Personal</strong> workspace — switch to it to manage them.
      </Banner>
    </div>
  );
}

/** True while a team workspace is open (for hiding personal-only controls). */
export function useTeamWorkspaceActive(): boolean {
  const { view } = useWorkspaces();
  return !!view && isTeamWorkspace(view.active);
}
