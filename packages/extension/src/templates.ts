// Saved message templates: named messages to reuse in bulk sends, quick
// actions and automations.
//
// Kept in `store.settings` as a synced collection (settingsMerge.ts), like
// presets and automations: they are configuration and belong on every machine.
//
// Bulk sends COPY a template into the composer — a one-off send is edited
// freely before it goes. Quick actions and automations LINK to one by id
// (`templateId`), so editing the template changes what they send from then on;
// a scheduled campaign can too, and reads it once, when it starts.
// They also keep a copy of the text in their own `template` field, written
// when they're saved: older builds, which don't know templates, send that, and
// so does this one if the template is deleted.
//
// Pure module: no chrome, no DOM.

import type { Store } from './storage';
import { writeCollection, type SettingsBag, type SettingsCollection } from './settingsMerge';

export interface MessageTemplate {
  id: string;
  name: string;
  /** The message, with the same {{firstName}} / {a|b} syntax as any campaign. */
  body: string;
  order: number;
  createdAt: number;
  updatedAt?: number;
  /**
   * Conversation tracker (tracker.ts): the flow this message belongs to. Only
   * groups it in the template library — any surface can still use it.
   */
  trackerId?: string;
  /**
   * Revisions of this message ("Create revision"). Absent on a template that
   * was never revised: it has one implicit version, its `body`. Once present,
   * `body` is always the text of `currentVersion`, so every reader that only
   * knows `body` keeps sending the current one.
   */
  versions?: TemplateVersion[];
  currentVersion?: string;
}

/** One revision of a template's text. */
export interface TemplateVersion {
  id: string;
  body: string;
  createdAt: number;
  /** Why it was revised ("shorter opener"). */
  note?: string;
}

/** Most revisions kept per template; the oldest unused one goes first. */
export const MAX_TEMPLATE_VERSIONS = 12;

export const TEMPLATES_KEY = 'messageTemplates';
export const TEMPLATES_DELETED_KEY = 'messageTemplatesDeleted';
// Raised from 50 when conversation-tracker messages started living here too.
export const MAX_TEMPLATES = 120;

export function readTemplates(store: Pick<Store, 'settings'>): MessageTemplate[] {
  return allTemplatesIn(store.settings as SettingsBag).slice(0, MAX_TEMPLATES);
}

function allTemplatesIn(settings: SettingsBag | undefined): MessageTemplate[] {
  const raw = settings?.[TEMPLATES_KEY];
  if (!Array.isArray(raw)) return [];
  const out: MessageTemplate[] = [];
  for (const item of raw) {
    const t = normalizeTemplate(item);
    if (t) out.push(t);
  }
  return out.sort(compareTemplates);
}

function compareTemplates(a: MessageTemplate, b: MessageTemplate): number {
  return a.order - b.order || a.createdAt - b.createdAt;
}

function normalizeTemplate(raw: unknown): MessageTemplate | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.id !== 'string' || !o.id || typeof o.body !== 'string') return null;
  return {
    id: o.id,
    name: typeof o.name === 'string' && o.name.trim() ? o.name : 'Untitled template',
    body: o.body,
    order: typeof o.order === 'number' ? o.order : 0,
    createdAt: typeof o.createdAt === 'number' ? o.createdAt : 0,
    ...(typeof o.updatedAt === 'number' ? { updatedAt: o.updatedAt } : {}),
    ...(typeof o.trackerId === 'string' && o.trackerId ? { trackerId: o.trackerId } : {}),
    ...normalizeVersions(o),
  };
}

function normalizeVersions(o: Record<string, unknown>): Pick<MessageTemplate, 'versions' | 'currentVersion'> {
  if (!Array.isArray(o.versions)) return {};
  const versions: TemplateVersion[] = [];
  for (const raw of o.versions) {
    if (!raw || typeof raw !== 'object') continue;
    const v = raw as Record<string, unknown>;
    if (typeof v.id !== 'string' || !v.id || typeof v.body !== 'string') continue;
    versions.push({
      id: v.id,
      body: v.body,
      createdAt: typeof v.createdAt === 'number' ? v.createdAt : 0,
      ...(typeof v.note === 'string' && v.note.trim() ? { note: v.note } : {}),
    });
  }
  if (!versions.length) return {};
  const current = typeof o.currentVersion === 'string' && versions.some((v) => v.id === o.currentVersion)
    ? o.currentVersion : versions[versions.length - 1].id;
  return { versions, currentVersion: current };
}

// ---- Revisions --------------------------------------------------------------

/**
 * Every version of a template, oldest first. A template never revised has one,
 * synthesized from its body with the id 'v1' — the id its sends are recorded
 * under, so the first real revision keeps that history attached.
 */
export function templateVersions(t: MessageTemplate): TemplateVersion[] {
  if (t.versions?.length) return t.versions;
  return [{ id: 'v1', body: t.body, createdAt: t.createdAt }];
}

/** The id of the version `body` currently holds. */
export function currentVersionId(t: MessageTemplate): string {
  return t.versions?.length ? (t.currentVersion || t.versions[t.versions.length - 1].id) : 'v1';
}

/** "v3" — a version's position, which is how people talk about them. */
export function versionLabel(t: MessageTemplate, versionId: string | undefined): string {
  const i = templateVersions(t).findIndex((v) => v.id === versionId);
  return i >= 0 ? `v${i + 1}` : 'v?';
}

/** The text of one version, or the current text when it's unknown. */
export function versionBody(t: MessageTemplate, versionId: string | undefined): string {
  return templateVersions(t).find((v) => v.id === versionId)?.body ?? t.body;
}

/**
 * "Create revision": a new version with `body`, made current. The message
 * keeps its id, its place in every flow and action, and its earlier versions.
 */
export function createRevision(t: MessageTemplate, body: string, note = '', now = Date.now()): MessageTemplate {
  const existing = templateVersions(t);
  const id = `v_${now.toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
  let versions = [...existing, { id, body, createdAt: now, ...(note.trim() ? { note: note.trim() } : {}) }];
  // Over the cap: drop the oldest version that isn't the one being replaced.
  while (versions.length > MAX_TEMPLATE_VERSIONS) versions = versions.slice(1);
  return { ...t, body, versions, currentVersion: id, updatedAt: now };
}

/** Make an earlier (or later) version the one that is sent. */
export function useVersion(t: MessageTemplate, versionId: string, now = Date.now()): MessageTemplate {
  const versions = templateVersions(t);
  const v = versions.find((x) => x.id === versionId);
  if (!v) return t;
  return { ...t, body: v.body, versions, currentVersion: v.id, updatedAt: now };
}

/**
 * A plain edit of the current text. On a revised template it edits the
 * current version in place (a typo fix is not a new version); on one never
 * revised it is just the body.
 */
export function editCurrentVersion(t: MessageTemplate, body: string, now = Date.now()): MessageTemplate {
  if (!t.versions?.length) return { ...t, body, updatedAt: now };
  const cur = currentVersionId(t);
  return { ...t, body, versions: t.versions.map((v) => (v.id === cur ? { ...v, body } : v)), updatedAt: now };
}

export const TEMPLATE_COLLECTION: SettingsCollection<MessageTemplate> = {
  key: TEMPLATES_KEY,
  deletedKey: TEMPLATES_DELETED_KEY,
  max: MAX_TEMPLATES,
  readAll: allTemplatesIn,
  id: (t) => t.id,
  compare: compareTemplates,
  revision: (t) => t.updatedAt ?? t.createdAt ?? 0,
  stamp: (t, now) => ({ ...t, updatedAt: now }),
  content: (t) => {
    const { updatedAt: _rev, ...rest } = normalizeTemplate(t) as MessageTemplate;
    return JSON.stringify(rest);
  },
  arrange: (list) => list.map((t, i) => (t.order === i ? t : { ...t, order: i })),
};

/** The only supported way to save templates. See writeCollection. */
export function writeTemplates(settings: SettingsBag | undefined, next: MessageTemplate[], now = Date.now()): SettingsBag {
  return writeCollection(TEMPLATE_COLLECTION, settings, next, now);
}

export function newTemplate(name: string, body: string, order: number, now = Date.now()): MessageTemplate {
  return {
    id: `mt_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    name: name.trim() || 'Untitled template',
    body,
    order,
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * The message a linked step or automation sends: the template's current text
 * when it still exists, otherwise the copy saved alongside the link.
 */
export function resolveMessage(store: Pick<Store, 'settings'>, templateId: string | undefined, fallback: string): string {
  if (templateId) {
    const t = readTemplates(store).find((x) => x.id === templateId);
    if (t && t.body.trim()) return t.body;
  }
  return fallback;
}

/** A template's name, for describing a step that links to it. Undefined when it's gone. */
export function templateName(store: Pick<Store, 'settings'>, templateId: string | undefined): string | undefined {
  if (!templateId) return undefined;
  return readTemplates(store).find((x) => x.id === templateId)?.name;
}
