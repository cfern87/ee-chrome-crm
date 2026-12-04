// Campaigns → Upcoming: everything set to send later, in one list by time —
// campaigns waiting for their start time, and actions that message on a
// schedule (upcoming.ts).

import React, { useCallback, useEffect, useState } from 'react';
import type { Store } from '../storage';
import { scheduledCampaigns, type Campaign } from '../campaigns';
import { readActions, writeActions } from '../automations';
import type { UpcomingAction, UpcomingView } from '../upcoming';
import { sendBg, formatDateTime, type MachineView } from './shared';
import { ScheduledCampaignCard } from './Campaigns';
import { Button, Card, EmptyState, Text } from '../ui/primitives';
import { color, space } from '../ui/tokens';

const REFRESH_MS = 15_000;

/** The scheduled-action rows, from the background (it can read every workspace this computer runs). */
export function useUpcoming(active: boolean, store: Store): { view: UpcomingView | null; failed: boolean; refresh: () => void } {
  const [view, setView] = useState<UpcomingView | null>(null);
  const [failed, setFailed] = useState(false);
  const refresh = useCallback(() => {
    void sendBg<UpcomingView>({ type: 'GET_UPCOMING' }).then((res) => {
      if (res?.actions) { setView(res); setFailed(false); } else setFailed(true);
    });
  }, []);
  // `store.settings` too: editing or pausing an action shows straight away.
  useEffect(() => {
    if (!active) return;
    refresh();
    const timer = setInterval(refresh, REFRESH_MS);
    return () => clearInterval(timer);
  }, [active, refresh, store.settings, store.workspace]);
  return { view, failed, refresh };
}

/** What the tab's badge counts: sends that are actually coming. */
export function upcomingCount(campaigns: Campaign[], view: UpcomingView | null): number {
  return scheduledCampaigns(campaigns).length + (view?.actions.filter((a) => !a.paused && !a.blocker).length ?? 0);
}

function whenText(a: UpcomingAction): string {
  if (a.paused) return 'Paused';
  if (a.blocker) return 'Will not run';
  if (a.due) return a.estimated ? `Due now on ${a.runner}` : 'Due — runs at the next check (within 5 minutes)';
  if (a.nextAt === undefined) return `Next time is known only on ${a.runner}`;
  return `Next ${a.estimated ? 'about ' : ''}${formatDateTime(a.nextAt)}`;
}

function ScheduledActionCard({ row, openWorkspace, onToggle, onEdit, busy }: {
  row: UpcomingAction;
  openWorkspace: string;
  onToggle: () => void;
  onEdit: () => void;
  busy: boolean;
}) {
  const here = row.workspace === openWorkspace;
  return (
    <Card>
      <div role="group" aria-label={`Repeating send: ${row.name}`}>
        <div style={{ display: 'flex', gap: space.sm, alignItems: 'baseline', flexWrap: 'wrap' }}>
          <Text size="strong" weight="bold" style={{ flex: 1, minWidth: 0 }}>{row.name}</Text>
          {row.workspaceName && <Text size="micro" tone="muted">{row.workspaceName}</Text>}
          <Text size="micro" tone="muted" style={{ fontWeight: 700 }}>↻ Repeating action</Text>
        </div>
        <div style={{ marginTop: space.xs, fontSize: 13, color: row.blocker ? color.warning.base : color.text.secondary }}>
          {whenText(row)}
        </div>
        <div style={{ marginTop: 4, fontSize: 12, color: color.text.muted, lineHeight: 1.5 }}>
          {row.schedule} · {row.audience}
          {row.matching !== undefined && <> · <strong>{row.matching}</strong> match right now</>}
          <br />
          {row.repeat} · runs on {row.runner}
        </div>
        {row.blocker && <div style={{ marginTop: 4, fontSize: 12, color: color.warning.base }}>{row.blocker}</div>}
        <div style={{ display: 'flex', gap: space.sm, marginTop: space.sm, flexWrap: 'wrap', alignItems: 'center' }}>
          {here ? (
            <>
              <Button size="sm" variant="secondary" onClick={onEdit}>Edit in Actions</Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={onToggle}
                title="Also turns its tag, message and reply triggers on or off. Its button and Run on… still work."
              >
                {row.paused ? 'Resume automatic runs' : 'Pause all automatic runs'}
              </Button>
            </>
          ) : (
            <Text size="small" tone="muted">Switch to {row.workspaceName || 'Personal'} to change it.</Text>
          )}
        </div>
      </div>
    </Card>
  );
}

export function UpcomingPanel({ campaigns, store, machines, view, failed, updateStore, onChanged, onRefresh, onOpenActions, onCompose }: {
  campaigns: Campaign[];
  store: Store;
  /** This user's computers, to flag a campaign one of them is too old to send. */
  machines?: MachineView | null;
  view: UpcomingView | null;
  failed: boolean;
  updateStore: (s: Store) => Promise<unknown>;
  /** A campaign changed. */
  onChanged: () => void;
  /** An action changed. */
  onRefresh: () => void;
  /** With an id: open that action's editor. */
  onOpenActions: (id?: string) => void;
  onCompose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const openWorkspace = store.workspace || 'personal';

  const toggle = async (row: UpcomingAction) => {
    setBusy(true);
    try {
      const next = readActions(store).map((a) => (a.id === row.id ? { ...a, enabled: row.paused } : a));
      await updateStore({ ...store, settings: writeActions(store.settings, next) });
      onRefresh();
    } finally {
      setBusy(false);
    }
  };

  // By time; rows with none (paused, blocked, unknown here) go last.
  const items = [
    ...scheduledCampaigns(campaigns).map((c) => ({
      key: c.id,
      at: c.startAt ?? 0,
      node: <ScheduledCampaignCard campaign={c} store={store} machines={machines} onChanged={onChanged} />,
    })),
    ...(view?.actions ?? []).map((row) => ({
      key: `${row.workspace}:${row.id}`,
      at: row.nextAt ?? Number.MAX_SAFE_INTEGER,
      node: (
        <ScheduledActionCard
          row={row}
          openWorkspace={openWorkspace}
          busy={busy}
          onToggle={() => void toggle(row)}
          onEdit={() => onOpenActions(row.id)}
        />
      ),
    })),
  ].sort((a, b) => a.at - b.at);

  const eventSenders = view?.eventSenders ?? 0;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: space.sm, maxWidth: 720 }}>
      {failed && (
        <Text size="small" tone="danger">
          Couldn’t load the repeating actions, so they may be missing here. Reload the page to try again.
        </Text>
      )}
      {items.map((i) => <React.Fragment key={i.key}>{i.node}</React.Fragment>)}
      {items.length === 0 && (view || failed) && (
        <Card>
          <EmptyState
            title="Nothing set to send later"
            hint="Campaigns you schedule and actions that send a message on a schedule are listed here, soonest first."
            action={<Button variant="primary" onClick={onCompose}>Compose a message</Button>}
          />
        </Card>
      )}
      {eventSenders > 0 && (
        <Text size="small" tone="muted">
          {eventSenders === 1 ? '1 action also sends' : `${eventSenders} actions also send`} messages when something
          happens to a contact, so there is no set time to list.{' '}
          <Button size="sm" variant="link" onClick={() => onOpenActions()}>Open Actions</Button>
        </Text>
      )}
    </div>
  );
}
