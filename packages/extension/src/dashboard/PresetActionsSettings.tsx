// Settings → Behavior → Preset actions.
//
// The editor for the one-press bundles the in-page panel shows as "Quick
// actions" (see ../presets.ts for the model and why order matters).
//
// The shape here is deliberately a LIST OF STEPS rather than a form of
// checkboxes: a preset that adds two tags and removes a third is the normal
// case, not the exotic one, and a fixed form can't express "add this, then
// that" at all. Each step is one row — kind, then whatever operand that kind
// needs — so adding a fifth tag to a preset is one click and never a rethink
// of the layout.

import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { Store, SaveResult, Tag, TagGroup } from '../storage';
import {
  PresetAction, PresetStep, PresetStepKind,
  readPresetActions, newPresetAction, describePreset, isDestructive, sendsMessages,
  writePresetActions, MAX_PRESET_ACTIONS, MAX_PANEL_OPENS,
} from '../presets';
import {
  Banner, Button, Card, ColorInput, Input, Select, Stack, Text, Textarea, Toggle,
  Field as FormField, color, radius, space,
} from '../ui/primitives';
import type { TaskPriority } from '../tasks';
import type { Campaign } from '../campaigns';
import { funnelStages } from '../funnel';
import { emptyQuery, newCondition, type QueryGroup } from '../search';
import { readActions } from '../automations';
import { DraftInput, sendBg } from './shared';
import { useSyncedPref } from '../ui/prefs';
import {
  readTrackers, trackerById, layoutOrder, responsesFrom, nodeById, stepVariants, stepTemplate, BETA_PREF, OUTCOMES, OUTCOME_LABEL, OUTCOME_SYMBOL,
} from '../tracker';
import { isValidWebhookUrl } from '../webhooks';
import { ensureHostPermission, TEST_PERMISSION_NOTE } from './WebhookSettings';
import { QueryEditor } from './SearchBuilder';
import { WORKER_NOT_LOADED } from '../product';
import { SendAsPicker } from './SendAsPicker';
import { TagPicker } from './TagPicker';
import { LinkedTemplateSelect } from './MessageTemplates';

const STEP_LABELS: Record<PresetStepKind, string> = {
  addTag: 'Add tag',
  removeTag: 'Remove tag',
  setFunnelStage: 'Add to funnel stage',
  removeFromFunnel: 'Remove from funnel',
  advanceFunnel: 'Advance to next funnel step',
  addToCampaign: 'Add to campaign',
  sendWebhook: 'Send to webhook',
  appendName: 'Append to name',
  prependName: 'Prepend to name',
  setField: 'Set field',
  addTask: 'Add follow-up task',
  completeTasks: 'Complete open tasks',
  archive: 'Archive contact',
  unarchive: 'Unarchive contact',
  runAction: 'Run another action',
  openPanel: 'Open the CRM panel',
  deleteContact: 'Delete contact',
  trackerEnroll: 'Enroll in conversation flow (sends first message)',
  trackerPlace: 'Place in conversation flow (no message)',
  trackerRespond: 'Log a flow response',
  trackerSendNext: 'Send their next flow message',
  trackerRemove: 'Remove from conversation flow',
};

/** Conversation-tracker steps: offered only while beta features are on. */
const TRACKER_KINDS: PresetStepKind[] = ['trackerEnroll', 'trackerPlace', 'trackerRespond', 'trackerSendNext', 'trackerRemove'];

const STEP_ORDER: PresetStepKind[] = [
  'addTag', 'removeTag', 'setFunnelStage', 'advanceFunnel', 'removeFromFunnel', 'appendName', 'prependName', 'setField', 'addTask', 'completeTasks',
  'addToCampaign', 'sendWebhook', 'runAction', 'openPanel', 'archive', 'unarchive', 'deleteContact',
  ...TRACKER_KINDS,
];

/** How many past campaigns "Use a recent campaign's message" offers. */
const RECENT_CAMPAIGNS = 15;

/**
 * Due-date choices for a preset's task, as day offsets from the moment it's
 * pressed. A preset cannot hold a CALENDAR date — one built in March would keep
 * scheduling follow-ups for March (see dueFromOffset) — so "further out" here
 * means a bigger offset, typed into the box the Custom option reveals, rather
 * than a date picker.
 */
const DUE_OFFSETS: { value: string; label: string }[] = [
  { value: '', label: 'No due date' },
  { value: '0', label: 'Due today' },
  { value: '1', label: 'Due tomorrow' },
  { value: '2', label: 'Due in 2 days' },
  { value: '3', label: 'Due in 3 days' },
  { value: '5', label: 'Due in 5 days' },
  { value: '7', label: 'Due in 1 week' },
  { value: '14', label: 'Due in 2 weeks' },
  { value: '30', label: 'Due in 30 days' },
  { value: 'custom', label: 'Custom…' },
];

/** The offset a fresh "Custom…" starts at — past the longest fixed choice, so the box appears. */
const CUSTOM_DUE_DAYS = 45;
const MAX_DUE_DAYS = 3650;

/** Is this offset one the fixed list covers, or does it need the custom box? */
function isCustomOffset(days: number | undefined): boolean {
  return days !== undefined && !DUE_OFFSETS.some((o) => o.value === String(days));
}

/**
 * Groups "Remove from funnel" can target: funnels first (the usual target), in
 * funnel order, then every other tag group — clearing a single-choice or plain
 * group is the same operation and occasionally just as useful.
 */
function groupsForRemoval(store: Store) {
  const byOrder = (a: TagGroup, b: TagGroup) => a.order - b.order || a.createdAt - b.createdAt;
  const all = Object.values(store.tagGroups);
  return [...all.filter((g) => g.funnel).sort(byOrder), ...all.filter((g) => !g.funnel).sort(byOrder)];
}

/** A fresh step of `kind`, with whatever operand it needs defaulted. */
function blankStep(kind: PresetStepKind, store: Store): PresetStep {
  switch (kind) {
    case 'addTag':
    case 'removeTag':
      return { kind, tagId: Object.keys(store.tags)[0] || '' };
    case 'appendName':
    case 'prependName':
      return { kind, text: '' };
    case 'setField':
      return { kind, fieldId: Object.keys(store.fieldDefs)[0] || '', value: '' };
    case 'addTask':
      return { kind, title: 'Follow up', dueInDays: 3 };
    case 'setFunnelStage': {
      const first = funnelStages(store.tags, store.tagGroups)[0];
      return { kind, groupId: first?.group.id || '', tagId: first?.stages[0]?.id || '' };
    }
    case 'removeFromFunnel':
      return { kind, groupId: groupsForRemoval(store)[0]?.id || '' };
    case 'advanceFunnel':
      return { kind, groupId: funnelStages(store.tags, store.tagGroups)[0]?.group.id || '' };
    case 'addToCampaign':
      return { kind, template: '' };
    case 'sendWebhook':
      return { kind, url: '' };
    case 'runAction':
      return { kind, actionId: '' };
    case 'trackerEnroll':
    case 'trackerPlace':
    case 'trackerSendNext':
    case 'trackerRemove':
      return { kind, trackerId: readTrackers(store)[0]?.id || '' };
    case 'trackerRespond':
      return { kind, trackerId: readTrackers(store)[0]?.id || '', outcome: 'yes' };
    default:
      return { kind } as PresetStep;
  }
}

export function PresetActionsSettings({ store, updateStore }: {
  store: Store;
  updateStore: (s: Store) => Promise<SaveResult>;
}) {
  const presets = readPresetActions(store);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  const tags = Object.values(store.tags).sort((a, b) => a.name.localeCompare(b.name));
  const fields = Object.values(store.fieldDefs).sort((a, b) => a.order - b.order);
  const hasFunnels = funnelStages(store.tags, store.tagGroups).length > 0;
  const hasGroups = groupsForRemoval(store).length > 0;

  // writePresetActions owns the bookkeeping every save needs: `order` is
  // renumbered so it stays dense (the up/down buttons just swap positions in
  // this array), each changed preset is stamped, and a removed one leaves a
  // tombstone. All three are what let the merge carry this machine's edit to
  // the others instead of the whole list being overwritten — see ../presets.ts.
  const persist = async (next: PresetAction[]) => {
    await updateStore({ ...store, settings: writePresetActions(store.settings, next) });
  };

  const update = async (id: string, patch: Partial<PresetAction>) => {
    await persist(presets.map((p) => (p.id === id ? { ...p, ...patch } : p)));
  };

  const addPreset = async () => {
    if (presets.length >= MAX_PRESET_ACTIONS) return;
    const fresh = newPresetAction('New action', presets.length);
    await persist([...presets, fresh]);
    setEditingId(fresh.id);
  };

  const removePreset = async (id: string) => {
    setConfirmDelete(null);
    if (editingId === id) setEditingId(null);
    await persist(presets.filter((p) => p.id !== id));
  };

  const move = async (id: string, delta: number) => {
    const i = presets.findIndex((p) => p.id === id);
    const j = i + delta;
    if (i < 0 || j < 0 || j >= presets.length) return;
    const next = presets.slice();
    [next[i], next[j]] = [next[j], next[i]];
    await persist(next);
  };

  const setSteps = (p: PresetAction, steps: PresetStep[]) => update(p.id, { steps });

  return (
    <Card style={{ marginBottom: space.md }}>
      <Text as="h3" size="strong" weight="semibold" style={{ margin: 0 }}>Preset actions</Text>
      <Text as="p" size="small" tone="muted" leading="relaxed" style={{ margin: `${space.xs}px 0 ${space.lg}px` }}>
        Each preset becomes a small button in the CRM panel — the one that opens from the “+” on a
        conversation row, or the CRM button in Messenger. One press applies every action in the list,
        in order, to that contact. That's what makes tagging someone several ways a single click
        instead of one click per tag.
      </Text>

      {tags.length === 0 && (
        <Banner tone="info" style={{ marginBottom: space.md }}>
          You have no tags yet, so a preset can't add one. Create some tags first — everything else
          (name markers, fields, archiving) still works.
        </Banner>
      )}

      <Stack gap="sm">
        {presets.length === 0 && (
          <Text size="small" tone="muted">No presets yet. Add one and it appears in the panel straight away.</Text>
        )}

        {presets.map((p, i) => {
          const open = editingId === p.id;
          return (
            <div
              key={p.id}
              style={{
                border: `1px solid ${color.border.subtle}`,
                borderRadius: radius.sm,
                background: color.surface.sunken,
                padding: space.md,
              }}
            >
              <Stack direction="row" gap="sm" align="center" wrap>
                <span
                  aria-hidden="true"
                  style={{
                    width: 10, height: 10, borderRadius: 3, flexShrink: 0,
                    background: p.color || color.border.control,
                  }}
                />
                <Text size="small" weight="semibold" style={{ minWidth: 110 }}>{p.label}</Text>
                <Text size="micro" tone={isDestructive(p) ? 'danger' : 'muted'} style={{ flex: 1, minWidth: 160 }}>
                  {describePreset(p, store)}
                </Text>
                <Button size="sm" variant="ghost" onClick={() => move(p.id, -1)} disabled={i === 0} title="Move up">↑</Button>
                <Button size="sm" variant="ghost" onClick={() => move(p.id, 1)} disabled={i === presets.length - 1} title="Move down">↓</Button>
                <Button size="sm" variant="link" onClick={() => setEditingId(open ? null : p.id)}>
                  {open ? 'Done' : 'Edit'}
                </Button>
                {confirmDelete === p.id ? (
                  <>
                    <Button size="sm" variant="danger-solid" onClick={() => removePreset(p.id)}>Delete?</Button>
                    <Button size="sm" variant="ghost" onClick={() => setConfirmDelete(null)}>No</Button>
                  </>
                ) : (
                  <Button size="sm" variant="danger" onClick={() => setConfirmDelete(p.id)}>Delete</Button>
                )}
              </Stack>

              {open && (
                <Stack gap="md" style={{ marginTop: space.md }}>
                  <Stack direction="row" gap="sm" align="flex-end" wrap>
                    <FormField label="Button label">
                      {(fp) => (
                        <DraftInput
                          {...fp}
                          value={p.label}
                          onCommit={(label) => update(p.id, { label })}
                          placeholder="e.g. Qualify"
                          style={{ width: 170 }}
                        />
                      )}
                    </FormField>
                    <FormField label="Tooltip (optional)">
                      {(fp) => (
                        <DraftInput
                          {...fp}
                          value={p.description || ''}
                          onCommit={(description) => update(p.id, { description })}
                          placeholder="What this is for"
                          style={{ width: 210 }}
                        />
                      )}
                    </FormField>
                    {/* onBlur, not onChange: a colour input fires continuously
                        while the picker is open, and each one of those would be
                        a store write and a Drive sync. */}
                    <ColorInput
                      label="Button colour"
                      defaultValue={p.color || '#e4e6eb'}
                      onBlur={(e) => {
                        const next = (e.target as HTMLInputElement).value;
                        if (next !== p.color) update(p.id, { color: next });
                      }}
                    />
                  </Stack>

                  <StepListEditor
                    steps={p.steps}
                    store={store}
                    onChange={(steps) => setSteps(p, steps)}
                    emptyText="Nothing yet — this button would do nothing."
                  />

                  {isDestructive(p) && (
                    <Banner tone="warning">
                      This preset deletes the contact. In the panel it takes two clicks — the first
                      only arms the confirmation — but there is no undo once it runs.
                    </Banner>
                  )}
                  {sendsMessages(p) && (
                    <Banner tone="info">
                      This preset messages people, so pressing it takes two clicks — the first only
                      arms it. On a selection in the dashboard, everyone selected goes into one campaign.
                    </Banner>
                  )}
                </Stack>
              )}
            </div>
          );
        })}
      </Stack>

      <Stack direction="row" gap="sm" align="center" style={{ marginTop: space.md }}>
        <Button variant="secondary" size="sm" onClick={addPreset} disabled={presets.length >= MAX_PRESET_ACTIONS}>
          Add preset action
        </Button>
        {presets.length >= MAX_PRESET_ACTIONS && (
          <Text size="micro" tone="muted">That's the maximum ({MAX_PRESET_ACTIONS}) — the panel shows these as one row of buttons.</Text>
        )}
        {status && <Text size="micro" tone="success">{status}</Text>}
      </Stack>
    </Card>
  );
}

/**
 * An ordered list of actions with "+ Add an action…" — the body of a quick
 * action, and the actions of an automation (AutomationsPanel), which run the
 * same steps.
 */
export function StepListEditor({ steps, store, onChange, emptyText, title = 'Actions, applied in this order', hideKinds = [], selfId, conditionSaveMs }: {
  steps: PresetStep[];
  store: Store;
  onChange: (next: PresetStep[]) => void;
  emptyText?: string;
  title?: string;
  /**
   * Actions this surface covers some other way. Automations hide "Add to
   * campaign": their "Also send them a message" is the same thing with the
   * per-run cap and once-per-contact a scheduled job needs.
   */
  hideKinds?: PresetStepKind[];
  /** The action these steps belong to, left out of "Run another action". */
  selfId?: string;
  /** 0 where a Save button reads the steps: a delayed condition would miss it. */
  conditionSaveMs?: number;
}) {
  const [beta] = useSyncedPref<boolean>(BETA_PREF, false);
  const hasTrackers = readTrackers(store).length > 0;
  const kinds = STEP_ORDER.filter((k) => !hideKinds.includes(k) && (beta || !TRACKER_KINDS.includes(k)));
  const tags = Object.values(store.tags).sort((a, b) => a.name.localeCompare(b.name));
  const fields = Object.values(store.fieldDefs).sort((a, b) => a.order - b.order);
  const hasFunnels = funnelStages(store.tags, store.tagGroups).length > 0;
  const hasGroups = groupsForRemoval(store).length > 0;
  return (
    <div>
      <Text as="div" size="small" weight="medium" tone="secondary" style={{ marginBottom: space.xs }}>
        {title}
      </Text>
      <Stack gap="xs">
        {steps.length === 0 && emptyText && <Text size="micro" tone="muted">{emptyText}</Text>}
        {steps.map((step, si) => (
          <StepRow
            key={si}
            step={step}
            store={store}
            kinds={kinds}
            tags={tags}
            fields={fields}
            selfId={selfId}
            conditionSaveMs={conditionSaveMs}
            onChange={(next) => onChange(steps.map((s, k) => (k === si ? next : s)))}
            onRemove={() => onChange(steps.filter((_, k) => k !== si))}
            onMove={(delta) => {
              const j = si + delta;
              if (j < 0 || j >= steps.length) return;
              const next = steps.slice();
              [next[si], next[j]] = [next[j], next[si]];
              onChange(next);
            }}
          />
        ))}
      </Stack>

      <Stack direction="row" gap="xs" align="center" wrap style={{ marginTop: space.sm }}>
        <Select
          value=""
          aria-label="Add an action"
          onChange={(e) => {
            const kind = e.target.value as PresetStepKind;
            if (!kind) return;
            onChange([...steps, blankStep(kind, store)]);
            e.target.value = '';
          }}
          style={{ width: 190 }}
        >
          <option value="">+ Add an action…</option>
          {kinds.map((k) => (
            <option key={k} value={k} disabled={((k === 'setFunnelStage' || k === 'advanceFunnel') && !hasFunnels) || (k === 'removeFromFunnel' && !hasGroups) || (TRACKER_KINDS.includes(k) && !hasTrackers)}>
              {STEP_LABELS[k]}{TRACKER_KINDS.includes(k) ? (hasTrackers ? ' (beta)' : ' (no flows yet)') : ''}
              {(k === 'setFunnelStage' || k === 'advanceFunnel') && !hasFunnels ? ' (no funnels yet)' : ''}
              {k === 'removeFromFunnel' && !hasGroups ? ' (no tag groups yet)' : ''}
            </option>
          ))}
        </Select>
      </Stack>
    </div>
  );
}

/** One step of a preset: its kind, and the operand that kind needs. */
function StepRow({ step, store, kinds, tags, fields, onChange, onRemove, onMove, selfId, conditionSaveMs }: {
  selfId?: string;
  conditionSaveMs?: number;
  step: PresetStep;
  store: Store;
  kinds: PresetStepKind[];
  tags: Store['tags'][string][];
  fields: Store['fieldDefs'][string][];
  onChange: (next: PresetStep) => void;
  onRemove: () => void;
  onMove: (delta: number) => void;
}) {
  const funnels = funnelStages(store.tags, store.tagGroups);
  const notAStage = useCallback(
    (t: Tag) => !funnels.some((f) => f.stages.some((st) => st.id === t.id)),
    [funnels],
  );
  return (
    <div style={{ background: color.surface.raised, borderRadius: radius.sm, padding: `${space.xs}px ${space.sm}px` }}>
    <Stack direction="row" gap="xs" align="center" wrap>
      <Select
        value={step.kind}
        aria-label="Action"
        // Through the same defaults "+ Add an action" uses. A bare `{ kind }`
        // left an addTask step with no title, which the panel would then
        // silently skip every time the button was pressed. The condition is
        // about WHEN, not what, so it survives a change of kind.
        onChange={(e) => {
          const next = blankStep(e.target.value as PresetStepKind, store);
          onChange(step.when ? { ...next, when: step.when } : next);
        }}
        style={{ width: 150 }}
      >
        {(kinds.includes(step.kind) ? kinds : [...kinds, step.kind]).map((k) => (
          <option key={k} value={k} disabled={(k === 'setFunnelStage' || k === 'advanceFunnel') && !funnels.length && step.kind !== k}>
            {STEP_LABELS[k]}
          </option>
        ))}
      </Select>

      {step.kind === 'setFunnelStage' && (
        // Every funnel's stages, grouped by funnel and in stage order. The tag
        // id alone picks the option (it is unique across groups); the group is
        // stored beside it — see the step's comment in presets.ts.
        <TagPicker
          mode="single"
          label="Funnel step"
          placeholder="Choose a funnel step…"
          tags={store.tags}
          groups={store.tagGroups}
          exclude={notAStage}
          selected={step.tagId && funnels.some((f) => f.stages.some((st) => st.id === step.tagId)) ? [step.tagId] : []}
          onChange={([tagId]) => {
            const f = funnels.find((x) => x.stages.some((st) => st.id === tagId));
            if (f && tagId) onChange({ ...step, groupId: f.group.id, tagId });
          }}
          style={{ width: 220 }}
        />
      )}

      {step.kind === 'advanceFunnel' && (
        <Select
          value={step.groupId}
          aria-label="Funnel to advance in"
          title="Moves the contact to the stage after the furthest one they're at (or the first stage). Nothing happens at the last stage."
          onChange={(e) => onChange({ ...step, groupId: e.target.value })}
          style={{ width: 220 }}
        >
          {!funnels.some((x) => x.group.id === step.groupId) && <option value={step.groupId}>Choose a funnel…</option>}
          {funnels.map((x) => <option key={x.group.id} value={x.group.id}>{x.group.name}</option>)}
        </Select>
      )}

      {step.kind === 'removeFromFunnel' && (
        <Select
          value={step.groupId}
          aria-label="Funnel to remove from"
          title="Every tag this contact has from the chosen group is removed"
          onChange={(e) => onChange({ ...step, groupId: e.target.value })}
          style={{ width: 220 }}
        >
          {!store.tagGroups[step.groupId] && <option value={step.groupId}>Choose a funnel…</option>}
          {groupsForRemoval(store).map((g) => (
            <option key={g.id} value={g.id}>{g.name}{g.funnel ? '' : ' (tag group)'}</option>
          ))}
        </Select>
      )}

      {(step.kind === 'addTag' || step.kind === 'removeTag') && (
        <TagPicker
          mode="single"
          label="Tag"
          placeholder="Choose a tag…"
          tags={store.tags}
          groups={store.tagGroups}
          selected={step.tagId ? [step.tagId] : []}
          onChange={([tagId]) => { if (tagId) onChange({ ...step, tagId }); }}
          style={{ width: 200 }}
        />
      )}

      {(step.kind === 'appendName' || step.kind === 'prependName') && (
        <DraftInput
          value={step.text}
          aria-label="Text"
          onCommit={(text) => onChange({ ...step, text })}
          placeholder="e.g. (dnc)"
          style={{ width: 170 }}
        />
      )}

      {step.kind === 'setField' && (
        <>
          <Select
            value={step.fieldId}
            aria-label="Field"
            onChange={(e) => onChange({ ...step, fieldId: e.target.value })}
            style={{ width: 150 }}
          >
            <option value="">Choose a field…</option>
            {fields.map((f) => (
              <option key={f.id} value={f.id}>{f.name}</option>
            ))}
          </Select>
          <DraftInput
            value={step.value}
            aria-label="Value"
            onCommit={(value) => onChange({ ...step, value })}
            placeholder="Value (blank clears it)"
            style={{ width: 160 }}
          />
        </>
      )}

      {step.kind === 'addTask' && (
        <>
          <DraftInput
            value={step.title}
            aria-label="Task title"
            onCommit={(title) => onChange({ ...step, title })}
            placeholder="Task, e.g. Check in"
            style={{ width: 170 }}
          />
          <Select
            value={isCustomOffset(step.dueInDays) ? 'custom' : step.dueInDays === undefined ? '' : String(step.dueInDays)}
            aria-label="Due"
            onChange={(e) => {
              const v = e.target.value;
              const { dueInDays: _d, dueTime: _t, ...rest } = step;
              if (v === '') { onChange(rest); return; }
              const days = v === 'custom' ? CUSTOM_DUE_DAYS : Number(v);
              onChange({ ...rest, dueInDays: days, ...(step.dueTime ? { dueTime: step.dueTime } : {}) });
            }}
            style={{ width: 140 }}
          >
            {DUE_OFFSETS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </Select>
          {isCustomOffset(step.dueInDays) && (
            // On blur, like the time and colour inputs: a number input fires a
            // change per keystroke, and each would be a store write and a sync.
            <Input
              type="number"
              min={0}
              max={MAX_DUE_DAYS}
              aria-label="Days from when the preset is pressed"
              title="Days from when the preset is pressed"
              key={step.dueInDays}
              defaultValue={step.dueInDays}
              onBlur={(e) => {
                const n = Math.round(Number((e.target as HTMLInputElement).value));
                if (!Number.isFinite(n) || n < 0 || n === step.dueInDays) return;
                onChange({ ...step, dueInDays: Math.min(n, MAX_DUE_DAYS) });
              }}
              style={{ width: 80 }}
            />
          )}
          {isCustomOffset(step.dueInDays) && <Text size="micro" tone="muted">days</Text>}
          {step.dueInDays !== undefined && (
            // On blur, like the colour input above: a time field fires a change
            // per typed segment, and each would be a store write and a sync.
            <Input
              type="time"
              aria-label="Due time (optional)"
              title="Optional. Without a time the task is due any time that day."
              key={step.dueTime || ''}
              defaultValue={step.dueTime || ''}
              onBlur={(e) => {
                const next = e.target.value;
                if (next === (step.dueTime || '')) return;
                const { dueTime: _t, ...rest } = step;
                onChange(next ? { ...rest, dueTime: next } : rest);
              }}
              style={{ width: 110 }}
            />
          )}
          <Select
            value={step.priority || 'normal'}
            aria-label="Priority"
            onChange={(e) => {
              const { priority: _p, ...rest } = step;
              const p = e.target.value as TaskPriority;
              onChange(p === 'normal' ? rest : { ...rest, priority: p });
            }}
            style={{ width: 100 }}
          >
            <option value="high">High</option>
            <option value="normal">Normal</option>
            <option value="low">Low</option>
          </Select>
        </>
      )}

      {step.kind === 'sendWebhook' && <WebhookStepFields step={step} onChange={onChange} />}

      {step.kind === 'openPanel' && (
        <Text size="small" tone="muted">
          Pressed on the dashboard, opens the contact’s chat with the CRM panel open (up to {MAX_PANEL_OPENS} at a time).
          Automations skip it.
        </Text>
      )}

      {step.kind === 'runAction' && (() => {
        const others = readActions(store).filter((a) => a.id !== selfId);
        return (
          <Select
            value={step.actionId}
            aria-label="Action to run"
            title="Runs that action on this contact too, as if its trigger had fired. Its own “Only run if” still applies. Chains stop after 3 levels."
            onChange={(e) => onChange({ ...step, actionId: e.target.value })}
            style={{ width: 240 }}
          >
            {!others.some((a) => a.id === step.actionId) && (
              <option value={step.actionId}>{others.length ? 'Choose an action…' : 'No other actions yet'}</option>
            )}
            {others.map((a) => (
              <option key={a.id} value={a.id}>{a.name || a.button?.label || 'Untitled action'}</option>
            ))}
          </Select>
        );
      })()}

      {(step.kind === 'trackerEnroll' || step.kind === 'trackerPlace' || step.kind === 'trackerRespond' || step.kind === 'trackerSendNext' || step.kind === 'trackerRemove') && (
        <TrackerStepFields step={step} store={store} onChange={onChange} />
      )}

      <div style={{ marginLeft: 'auto', display: 'flex', gap: space.xxs }}>
        {!step.when && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => onChange({ ...step, when: { ...emptyQuery(), children: [newCondition()] } })}
            title="Only run this action when conditions about the contact are true"
          >
            If…
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={() => onMove(-1)} title="Move up">↑</Button>
        <Button size="sm" variant="ghost" onClick={() => onMove(1)} title="Move down">↓</Button>
        <Button size="sm" variant="ghost" onClick={onRemove} title="Remove this action">✕</Button>
      </div>
    </Stack>
    {step.kind === 'addToCampaign' && (
      <CampaignStepEditor step={step} store={store} onChange={onChange} />
    )}
    {step.kind === 'trackerEnroll' && <EnrollNote trackerId={step.trackerId} store={store} />}
    {step.when && (
      <StepCondition
        key={step.when.id}
        when={step.when}
        store={store}
        saveDelayMs={conditionSaveMs}
        onChange={(when) => onChange({ ...step, when })}
        onRemove={() => {
          const { when: _w, ...rest } = step;
          onChange(rest as PresetStep);
        }}
      />
    )}
    </div>
  );
}

/** What enrolling will send, or why it won't send anything yet. */
function EnrollNote({ trackerId, store }: { trackerId: string; store: Store }) {
  const flow = trackerById(store, trackerId);
  const start = flow && nodeById(flow, flow.startNodeId);
  if (!flow || !start) return null;
  const on = stepVariants(start).filter((v) => !v.off);
  const bodies = on.map((v) => stepTemplate(store, start, v.id)?.body.trim() || '').filter(Boolean);
  const first = bodies[0]?.split('\n')[0] || '';
  return (
    <Text as="div" size="micro" tone={bodies.length ? 'muted' : 'warning'} style={{ marginTop: space.xxs }}>
      {start.kind !== 'message' || !bodies.length
        ? `Nobody will be enrolled: “${start.title}”, where this flow starts, has no message yet. Write it on the Conversation flows page.`
        : <>
          Sends “{start.title}”{bodies.length > 1 ? ` — a split test of ${bodies.length} messages, each person gets one` : `: “${first.length > 70 ? `${first.slice(0, 70)}…` : first}”`}.
          {' '}Anyone already in this flow, or with no chat link, is skipped.
        </>}
    </Text>
  );
}

type TrackerStep = Extract<PresetStep, { kind: 'trackerEnroll' | 'trackerPlace' | 'trackerRespond' | 'trackerSendNext' | 'trackerRemove' }>;

/** The operands of a conversation-tracker step: which flow, and (by kind) a step, a response or dry run. */
function TrackerStepFields({ step, store, onChange }: { step: TrackerStep; store: Store; onChange: (next: PresetStep) => void }) {
  const flows = readTrackers(store);
  const flow = trackerById(store, step.trackerId);
  // Every response any step of the flow has, grouped by step — the action
  // logs one only for contacts actually at that step (see presets.ts).
  const responses = flow ? layoutOrder(flow).flatMap((n) => responsesFrom(flow, n.id).map((r) => ({ r, step: n.title }))) : [];
  return (
    <>
      <Select
        value={step.trackerId}
        aria-label="Conversation flow"
        onChange={(e) => {
          const trackerId = e.target.value;
          if (step.kind === 'trackerPlace') onChange({ kind: 'trackerPlace', trackerId, ...(step.when ? { when: step.when } : {}) });
          else if (step.kind === 'trackerRespond') onChange({ kind: 'trackerRespond', trackerId, outcome: step.outcome, ...(step.when ? { when: step.when } : {}) });
          else onChange({ ...step, trackerId });
        }}
        style={{ width: 200 }}
      >
        {!flow && <option value={step.trackerId}>{flows.length ? 'Choose a flow…' : 'No flows yet'}</option>}
        {flows.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
      </Select>

      {step.kind === 'trackerPlace' && flow && (
        <Select
          value={step.nodeId || ''}
          aria-label="Starting step"
          title="Where they start. Someone already in this flow is left where they are."
          onChange={(e) => onChange({ ...step, ...(e.target.value ? { nodeId: e.target.value } : { nodeId: undefined }) })}
          style={{ width: 200 }}
        >
          <option value="">At the start ({flow.nodes.find((n) => n.id === flow.startNodeId)?.title || 'first step'})</option>
          {layoutOrder(flow).filter((n) => n.id !== flow.startNodeId).map((n) => <option key={n.id} value={n.id}>At “{n.title}”</option>)}
        </Select>
      )}

      {step.kind === 'trackerRespond' && flow && (
        <Select
          value={step.responseId ? `r:${step.responseId}` : `o:${step.outcome}`}
          aria-label="Response to log"
          title="Logged at whatever step the contact is at. A specific response is only logged for contacts at its step; an outcome uses that step's first response of that kind."
          onChange={(e) => {
            const v = e.target.value;
            if (v.startsWith('o:')) onChange({ kind: 'trackerRespond', trackerId: step.trackerId, outcome: v.slice(2) as typeof step.outcome, ...(step.when ? { when: step.when } : {}) });
            else {
              const hit = responses.find((x) => x.r.id === v.slice(2));
              if (hit) onChange({ ...step, outcome: hit.r.outcome, responseId: hit.r.id });
            }
          }}
          style={{ width: 240 }}
        >
          <optgroup label="Any step">
            {OUTCOMES.map((o) => <option key={o} value={`o:${o}`}>{OUTCOME_SYMBOL[o]} {OUTCOME_LABEL[o]} (their step’s first)</option>)}
          </optgroup>
          {responses.length > 0 && (
            <optgroup label="A specific response">
              {responses.map(({ r, step: at }) => <option key={r.id} value={`r:${r.id}`}>{OUTCOME_SYMBOL[r.outcome]} {at}: {r.label}</option>)}
            </optgroup>
          )}
        </Select>
      )}

      {(step.kind === 'trackerSendNext' || step.kind === 'trackerEnroll') && (
        <Toggle
          label="Dry run"
          checked={!!step.dryRun}
          onChange={(e) => onChange({ ...step, ...(e.target.checked ? { dryRun: true } : { dryRun: undefined }) })}
        />
      )}
    </>
  );
}

type CampaignStep = Extract<PresetStep, { kind: 'addToCampaign' }>;

/**
 * The message an "Add to campaign" step sends: typed here, or copied from a
 * recent campaign and then edited as needed. A copy, not a link — the preset
 * keeps sending what's in this box even after that campaign ages out of
 * history.
 */
function CampaignStepEditor({ step, store, onChange }: {
  step: CampaignStep;
  store: Store;
  onChange: (next: PresetStep) => void;
}) {
  const toggle = (key: 'skipIfUnread' | 'dryRun', on: boolean) => {
    const { [key]: _k, ...rest } = step;
    onChange(on ? { ...rest, [key]: true } : rest);
  };

  return (
    <Stack gap="xs" style={{ marginTop: space.xs, paddingLeft: space.sm, borderLeft: `2px solid ${color.border.subtle}` }}>
      <LinkedTemplateSelect
        store={store}
        templateId={step.templateId}
        onChange={(t) => {
          const { templateId: _t, ...rest } = step;
          // The text is copied too: it is what older builds send, and the
          // fallback if the template is deleted.
          onChange(t ? { ...rest, templateId: t.id, template: t.body } : rest);
        }}
      />
      {!step.templateId && (
        <>
          <RecentCampaignPicker onPick={(template) => onChange({ ...step, template })} />
          <DraftTextarea
            value={step.template}
            aria-label="Campaign message"
            onCommit={(template) => onChange({ ...step, template })}
            placeholder="Hi {{firstName}}, just checking in…"
          />
        </>
      )}
      <Text size="micro" tone="muted">
        {'{{firstName}}'} and {'{{name}}'} are filled in; {'{option a|option b}'} picks one at random per person.
        Pressed on a selection, everyone goes into one campaign, sent with your usual pacing. Anyone already
        waiting for this same message, or without a saved chat link, is skipped.
      </Text>
      <Stack direction="row" gap="md" wrap align="center">
        <Toggle
          labelFirst={false}
          label="Skip anyone who hasn’t read my last message"
          checked={!!step.skipIfUnread}
          onChange={(e) => toggle('skipIfUnread', e.target.checked)}
        />
        <Toggle
          labelFirst={false}
          label="Dry run (type but don’t send)"
          checked={!!step.dryRun}
          onChange={(e) => toggle('dryRun', e.target.checked)}
        />
      </Stack>
      <SendAsPicker
        value={{ sendAs: step.sendAs === 'page' ? 'page' : 'profile', sendAsPageId: step.sendAsPageId }}
        onChange={(v) => {
          const { sendAs: _s, sendAsPageId: _p, ...rest } = step;
          onChange(v.sendAs === 'page' ? { ...rest, sendAs: 'page', ...(v.sendAsPageId ? { sendAsPageId: v.sendAsPageId } : {}) } : rest);
        }}
      />
    </Stack>
  );
}

/**
 * "Use a recent campaign's message…": a dropdown of recent campaigns' messages
 * that hands the chosen one to `onPick` — a copy for the caller to keep,
 * never a link to the campaign. Shared by quick actions' "Add to campaign"
 * and automations' "Also send them a message".
 */
const RECENT_SNIPPET = 70;

/**
 * One dropdown row: the message itself first — that is what you are choosing —
 * then the campaign's name when it says something the text doesn't (an
 * auto-name that is just the opening words would only repeat it), then the date.
 */
export function recentCampaignLabel(c: Pick<Campaign, 'name' | 'template' | 'createdAt'>): string {
  const text = c.template.replace(/\s+/g, ' ').trim();
  const snippet = text.length > RECENT_SNIPPET ? `${text.slice(0, RECENT_SNIPPET - 1).trimEnd()}…` : text;
  const name = (c.name || '').trim();
  const norm = (s: string) => s.toLowerCase().replace(/[…\s.]+$/g, '').replace(/\s+/g, ' ');
  const nameAddsInfo = !!name && !norm(text).startsWith(norm(name));
  const date = new Date(c.createdAt).toLocaleDateString();
  return nameAddsInfo ? `“${snippet}” — ${name} · ${date}` : `“${snippet}” · ${date}`;
}

export function RecentCampaignPicker({ onPick }: { onPick: (template: string) => void }) {
  const [recent, setRecent] = useState<Campaign[] | null>(null);

  // Campaigns live in the background's chrome.storage.local, not the store.
  useEffect(() => {
    let live = true;
    void sendBg<{ campaigns: Campaign[] }>({ type: 'GET_CAMPAIGNS' }).then((res) => {
      if (!live) return;
      // One entry per distinct message, newest first — re-running a campaign
      // shouldn't fill the list with the same text.
      const seen = new Set<string>();
      const list = (res?.campaigns || [])
        .filter((c) => c.template.trim())
        .sort((a, b) => b.createdAt - a.createdAt)
        .filter((c) => (seen.has(c.template) ? false : (seen.add(c.template), true)))
        .slice(0, RECENT_CAMPAIGNS);
      setRecent(list);
    });
    return () => { live = false; };
  }, []);

  return (
    <Stack direction="row" gap="xs" align="center" wrap>
      <Select
        value=""
        aria-label="Use the message from a recent campaign"
        disabled={!recent?.length}
        onChange={(e) => {
          const c = recent?.find((x) => x.id === e.target.value);
          if (c) onPick(c.template);
          e.target.value = '';
        }}
        style={{ width: '100%', maxWidth: 520 }}
      >
        <option value="">
          {recent === null ? 'Loading recent campaigns…' : recent.length ? 'Use a recent campaign’s message…' : 'No recent campaigns'}
        </option>
        {(recent || []).map((c) => (
          <option key={c.id} value={c.id} title={c.template}>
            {recentCampaignLabel(c)}
          </option>
        ))}
      </Select>
      <Text size="micro" tone="muted">or type one below</Text>
    </Stack>
  );
}

type WebhookStep = Extract<PresetStep, { kind: 'sendWebhook' }>;

/**
 * The POST URL for a "Send to webhook" step, and a test button. Host
 * permission is asked for here, on the click that saves or tests the URL —
 * chrome.permissions.request needs a user gesture on an extension page, and
 * the Messenger panel, where the button is usually pressed, can't ask.
 */
function WebhookStepFields({ step, onChange }: {
  step: WebhookStep;
  onChange: (next: PresetStep) => void;
}) {
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const invalid = step.url.trim() ? isValidWebhookUrl(step.url) : null;

  const test = async () => {
    setTesting(true);
    setResult(null);
    const granted = await ensureHostPermission(step.url);
    const res = await sendBg<{ ok: boolean; status?: number; error?: string }>(
      { type: 'TEST_PRESET_WEBHOOK', payload: { url: step.url, presetLabel: 'Test', batch: !!step.batch } },
      20000,
    );
    setTesting(false);
    if (!res) { setResult({ ok: false, text: `${WORKER_NOT_LOADED} Try again.` }); return; }
    setResult(res.ok
      ? { ok: true, text: `Test payload delivered${res.status ? ` (HTTP ${res.status})` : ''}.` }
      : { ok: false, text: `Test failed: ${res.error || 'no response'}${granted ? '' : ' — Chrome wasn’t given permission to reach this host'}.` });
  };

  return (
    <>
      <DraftInput
        value={step.url}
        aria-label="Webhook POST URL"
        onCommit={(url) => {
          setResult(null);
          onChange({ ...step, url: url.trim() });
          if (url.trim() && !isValidWebhookUrl(url)) void ensureHostPermission(url);
        }}
        placeholder="https://example.com/hook"
        style={{ width: 260 }}
      />
      <Button size="sm" variant="secondary" onClick={test} disabled={!step.url.trim() || !!invalid || testing}>
        {testing ? 'Sending…' : 'Send test'}
      </Button>
      {invalid && <Text size="micro" tone="danger">{invalid}</Text>}
      {result && <Text size="micro" tone={result.ok ? 'success' : 'danger'}>{result.text}</Text>}
      <div style={{ flexBasis: '100%' }}>
        <Toggle
          labelFirst={false}
          label="Only send one webhook with all contacts affected"
          checked={!!step.batch}
          onChange={(e) => {
            setResult(null);
            const { batch: _b, ...rest } = step;
            onChange(e.target.checked ? { ...rest, batch: true } : rest);
          }}
        />
        <Text as="div" size="micro" tone="muted">
          {step.batch
            ? 'One POST with every contact in data.contacts — easier on your server for big runs.'
            : 'Off: one POST per contact (data.contact), so 300 contacts means 300 requests.'}
        </Text>
      </div>
      <Text as="div" size="micro" tone="muted" style={{ flexBasis: '100%' }}>{TEST_PERMISSION_NOTE}</Text>
    </>
  );
}

/**
 * A textarea that saves on blur (and on unmount), like DraftInput: every
 * keystroke saved would be a store write and a Drive sync.
 */
function DraftTextarea({ value, onCommit, ...rest }: {
  value: string;
  onCommit: (next: string) => void;
  placeholder?: string;
  'aria-label'?: string;
}) {
  const [draft, setDraft] = useState(value);
  const [focused, setFocused] = useState(false);
  useEffect(() => { if (!focused) setDraft(value); }, [value, focused]);
  const latest = useRef({ draft, value, onCommit });
  latest.current = { draft, value, onCommit };
  useEffect(() => () => {
    const { draft: d, value: v, onCommit: fn } = latest.current;
    if (d !== v) fn(d);
  }, []);
  return (
    <Textarea
      {...rest}
      rows={4}
      value={draft}
      onFocus={() => setFocused(true)}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => { setFocused(false); if (draft !== value) onCommit(draft); }}
      style={{ maxWidth: 520 }}
    />
  );
}

/** How long condition edits settle before they're saved. */
const CONDITION_SAVE_MS = 600;

/**
 * A step's "only if" condition, in the advanced-search builder.
 *
 * Edits are held in a local draft and saved after a short pause, because the
 * builder reports every keystroke in a text operand and each save here is a
 * store write and a sync. The latest onChange is read through a ref so a save
 * that lands after another edit to the preset doesn't write back a stale copy.
 */
export function StepCondition({ when, store, onChange, onRemove, title = 'Only if', hint = 'checked against the contact as it was when the button was pressed', saveDelayMs = CONDITION_SAVE_MS }: {
  when: QueryGroup;
  /** 0 = hand every edit up at once, for a caller that only keeps a draft. */
  saveDelayMs?: number;
  title?: string;
  hint?: string;
  store: Store;
  onChange: (next: QueryGroup) => void;
  onRemove: () => void;
}) {
  const [draft, setDraft] = useState(when);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const pending = useRef<QueryGroup | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const flush = () => {
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
    if (pending.current) { onChangeRef.current(pending.current); pending.current = null; }
  };
  useEffect(() => flush, []);

  const edit = (next: QueryGroup) => {
    setDraft(next);
    pending.current = next;
    if (timer.current) clearTimeout(timer.current);
    if (!saveDelayMs) { flush(); return; }
    timer.current = setTimeout(flush, saveDelayMs);
  };

  return (
    <div style={{ marginTop: space.xs, paddingLeft: space.sm, borderLeft: `2px solid ${color.border.subtle}` }}>
      <Stack direction="row" gap="xs" align="center" style={{ marginBottom: space.xs }}>
        <Text size="micro" weight="semibold" tone="secondary">{title}</Text>
        <Text size="micro" tone="muted" style={{ flex: 1 }}>
          {hint}
        </Text>
        <Button size="sm" variant="link" onClick={() => { pending.current = null; flush(); onRemove(); }}>
          Remove condition
        </Button>
      </Stack>
      <QueryEditor
        query={draft}
        onChange={edit}
        tags={store.tags}
        tagGroups={store.tagGroups}
        fieldDefs={store.fieldDefs}
        savedSearches={store.savedSearches}
      />
    </div>
  );
}
