// Settings → Behavior: what the CRM button in Messenger shows about the open
// conversation while the panel is closed. One toggle per signal in
// LAUNCHER_SIGNALS, each a synced UI preference — the same on every computer.

import React from 'react';
import { Card, Stack, Text, Toggle, color, radius, space } from '../ui/primitives';
import { useSyncedPref } from '../ui/prefs';
import { LAUNCHER_SIGNALS, launcherPrefName, type LauncherSignalDef } from '../launcherSignals';

function SignalToggle({ def }: { def: LauncherSignalDef }) {
  const [on, setOn] = useSyncedPref<boolean>(launcherPrefName(def.id), def.defaultOn);
  return (
    <div style={{ padding: `${space.sm}px ${space.md}px`, background: color.surface.sunken, borderRadius: radius.sm }}>
      <Toggle label={def.label} checked={on} onChange={(e) => setOn(e.target.checked)} />
      <Text as="p" size="micro" tone="muted" style={{ margin: `${space.xs}px 0 0` }}>{def.description}</Text>
    </div>
  );
}

export function LauncherSettings() {
  return (
    <Card style={{ marginBottom: space.md }} id="settings-launcher">
      <Text as="h3" size="strong" weight="semibold" data-section-heading tabIndex={-1} style={{ margin: `0 0 ${space.xs}px` }}>
        CRM button in conversations
      </Text>
      <Text as="p" size="small" tone="muted" leading="relaxed" style={{ margin: `0 0 ${space.lg}px` }}>
        Shown on the <strong>CRM</strong> button in Messenger while a saved contact’s conversation is open — even with
        the panel closed — so you see it before you write. Hover the button for the full list of to-dos.
      </Text>
      <Stack gap="xs">
        {LAUNCHER_SIGNALS.map((def) => <SignalToggle key={def.id} def={def} />)}
      </Stack>
    </Card>
  );
}
