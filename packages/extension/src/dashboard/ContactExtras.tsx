// Parts of the contact detail that mirror the in-page panel (content.ts): the
// quick-action buttons, the workspace line, and "create new tag". The rule is
// that nothing the panel offers for a contact is missing from the detail pane.

import React, { useEffect, useState } from 'react';
import type { Store, Conversation } from '../storage';
import { describePreset, isDestructive, type PresetAction } from '../presets';
import { PERSONAL_WORKSPACE } from '../team';
import { Button, Input, Select, Stack, Text, color, space } from '../ui/primitives';
import { onColor } from '../ui/contrast';
import { useWorkspaces } from './TeamSettings';
import { sendBg } from './shared';

export const detailHeading: React.CSSProperties = {
  fontSize: 12, fontWeight: 600, color: color.text.muted, marginBottom: 8,
  textTransform: 'uppercase', letterSpacing: 0.5,
};

/** The action buttons for one contact, and what pressing one last did. */
export interface QuickActionsState {
  actions: PresetAction[];
  /** An action that deletes or messages, waiting for its confirming second click. */
  armedId: string | null;
  running: boolean;
  result: { text: string; warn: boolean } | null;
  onAction: (action: PresetAction) => void;
  onCancel: () => void;
}

/** How an action button looks while it can't run: plainly off, whatever its colour. */
export const blockedButton: React.CSSProperties = {
  background: color.surface.sunken, color: color.text.muted, border: `1px dashed ${color.border.control}`, cursor: 'not-allowed',
};

/** Why each blocked action is off, in view rather than only in its tooltip. */
export function BlockedActionsNote({ actions, onFix }: { actions: PresetAction[]; onFix?: () => void }) {
  const blocked = actions.filter((a) => a.blocked);
  if (!blocked.length) return null;
  return (
    <div role="note" style={{ fontSize: 12, color: color.warning.base, marginTop: 6, lineHeight: 1.4 }}>
      {blocked.map((a) => <div key={a.id}>⚠ “{a.label}” is off. {a.blocked}</div>)}
      {onFix && <Button size="sm" variant="link" onClick={onFix}>Fix in Actions</Button>}
    </div>
  );
}

export function ContactQuickActions({ store, name, state }: { store: Store; name: string; state: QuickActionsState }) {
  const { actions, armedId, running, result, onAction, onCancel } = state;
  if (actions.length === 0) return null;
  const armed = armedId ? actions.find((a) => a.id === armedId && !a.blocked) : undefined;
  return (
    <div style={{ marginBottom: 20 }}>
      <div style={detailHeading}>Actions</div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
        {actions.map((a) => {
          const isArmed = armed?.id === a.id;
          const red = isArmed || isDestructive(a);
          const bg = red ? color.danger.base : a.color || color.surface.raised;
          return (
            <button
              key={a.id}
              disabled={running || !!a.blocked}
              title={a.blocked || a.description || describePreset(a, store)}
              onClick={() => onAction(a)}
              style={{
                background: bg,
                color: red || a.color ? onColor(bg) : color.text.primary,
                border: `1px solid ${red ? color.danger.base : a.color || color.border.control}`,
                padding: '5px 11px', borderRadius: 6, fontSize: 12, fontWeight: 600,
                cursor: running ? 'progress' : 'pointer', opacity: running ? 0.6 : 1,
                ...(a.blocked ? blockedButton : {}),
              }}
            >
              {a.blocked ? `⚠ ${a.label}` : isArmed ? `Apply “${a.label}”?` : a.label}
            </button>
          );
        })}
        {armed && <Button size="sm" variant="secondary" onClick={onCancel}>Cancel</Button>}
      </div>
      <BlockedActionsNote actions={actions} />
      {armed && (
        <div style={{ fontSize: 12, color: color.danger.base, fontWeight: 600, marginTop: 6 }}>
          {isDestructive(armed)
            ? `This action deletes ${name} — click it again to confirm. This cannot be undone.`
            : `This action messages ${name}. Click it again to queue it.`}
        </div>
      )}
      {result && !armed && (
        <div role="status" style={{ fontSize: 12, color: result.warn ? color.danger.base : color.success.base, marginTop: 6 }}>
          {result.warn ? '⚠' : '✓'} {result.text}
        </div>
      )}
    </div>
  );
}

/**
 * "Acme workspace · also in Personal", plus moving the contact to another one.
 * Nothing at all for someone who isn't in a team.
 */
export function ContactWorkspace({ conv, onMoved }: { conv: Conversation; onMoved: (conversationId: string) => void }) {
  const { view } = useWorkspaces();
  const [elsewhere, setElsewhere] = useState<{ workspaceId: string; name: string }[]>([]);
  const [target, setTarget] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const teams = view?.list.filter((w) => w.status === 'active') ?? [];
  const inTeam = teams.length > 0;
  const active = view?.active;

  useEffect(() => {
    setElsewhere([]); setTarget(''); setError('');
    if (!inTeam) return undefined;
    let live = true;
    void sendBg<{ workspaces?: { workspaceId: string; name: string }[] }>({ type: 'CONTACT_ELSEWHERE', payload: { threadId: conv.id } })
      .then((r) => { if (live) setElsewhere(r?.workspaces || []); });
    return () => { live = false; };
  }, [conv.id, active, inTeam]);

  if (!view || !inTeam) return null;
  const all = [{ id: PERSONAL_WORKSPACE, name: 'Personal', writable: true },
    ...teams.map((w) => ({ id: w.id, name: w.name, writable: w.active }))];
  const here = all.find((w) => w.id === view.active) ?? all[0];
  // Moving takes the contact out of this one, so both ends must be writable.
  const targets = here.writable ? all.filter((w) => w.writable && w.id !== here.id) : [];

  const ask = async (message: object, fallback: string) => {
    setBusy(true); setError('');
    const r = await sendBg<{ ok?: boolean; error?: string }>(message, 60_000);
    setBusy(false);
    if (!r?.ok) setError(r?.error || fallback);
    return !!r?.ok;
  };
  const move = async () => {
    const id = conv.id;
    if (await ask({ type: 'MOVE_CONTACT', payload: { conversationId: id, to: target } }, 'Could not move this contact.')) onMoved(id);
  };

  return (
    <div style={{ marginBottom: space.md }}>
      <Stack direction="row" gap="sm" align="center" wrap>
        <Text size="small" tone="muted"><strong>{here.name}</strong> workspace</Text>
        {elsewhere.length > 0 && (
          <Text size="small" tone="muted">
            · also in{' '}
            {elsewhere.map((w) => (
              <Button
                key={w.workspaceId}
                size="sm"
                variant="link"
                disabled={busy}
                title={`Switch to ${w.name}`}
                onClick={() => void ask({ type: 'TEAM_SWITCH', payload: { id: w.workspaceId } }, 'Could not switch workspace.')}
              >
                {w.name}
              </Button>
            ))}
          </Text>
        )}
        {targets.length > 0 && (
          <Select
            aria-label="Move this contact to another workspace"
            value={target}
            disabled={busy}
            onChange={(e) => setTarget(e.target.value)}
            style={{ width: 'auto', minHeight: 28, fontSize: 12 }}
          >
            <option value="">Move to…</option>
            {targets.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
          </Select>
        )}
        {target && (
          <>
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => void move()}>{busy ? 'Moving…' : 'Move'}</Button>
            <Text size="micro" tone="muted">Tags that don’t exist there are dropped.</Text>
          </>
        )}
      </Stack>
      {error && <Text as="div" size="small" tone="danger">{error}</Text>}
    </div>
  );
}

/** Make a tag and put it on this contact in one step. */
export function NewTagRow({ onCreate }: { onCreate: (name: string, tagColor: string) => void }) {
  const [name, setName] = useState('');
  const [tagColor, setTagColor] = useState('#FF6B6B');
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    onCreate(name.trim(), tagColor);
    setName('');
  };
  return (
    <form onSubmit={submit} style={{ display: 'flex', gap: space.xs, alignItems: 'center', marginTop: 10 }}>
      <Input
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder="Create new tag…"
        aria-label="New tag name"
        style={{ flex: 1, minWidth: 0 }}
      />
      <input
        type="color"
        value={tagColor}
        onChange={(e) => setTagColor(e.target.value)}
        aria-label="New tag colour"
        style={{ width: 34, height: 30, padding: 0, border: 'none', background: 'none', cursor: 'pointer' }}
      />
      <Button type="submit" size="sm" variant="secondary" disabled={!name.trim()}>Add</Button>
    </form>
  );
}
