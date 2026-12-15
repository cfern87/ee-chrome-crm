import { isInScope, contactsInScope } from '../archiveScope';
import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { Store, Conversation, Tag, TagGroup, CustomFieldDef, CustomFieldType, loadStore, peekStore, saveStore, SaveResult, EMPTY_STORE, getSyncUsage, SyncUsage, forcePullFromSync, forcePushToSync, isDriveEnabled, setDriveEnabled, removeTagsFrom, lastTaggedAt, getDriveSyncInfo, DriveSyncInfo, DRIVE_SYNC_ALARM, DRIVE_SYNC_PERIOD_MINUTES, isStoreChangeKey, isCrmSyncKey, touchDef, tagGroupMode, TagGroupMode } from '../storage';
import { getEntitlement, FREE_CONTACT_LIMIT, isSignedIn, SESSION_KEY, type Entitlement } from '../license';

import {
  QueryGroup, SavedSearch, ArchiveScope, QueryContext, SortBy, SORT_LABELS, sortContacts,
  emptyQuery, isQueryEmpty, filterByQuery, lastActivityAt, normalizeQuery, newSavedSearch, copySavedSearch, groupAsSavedSearch, sortSavedSearches, applyPresetOrder, describeQuery,
} from '../search';
import AdvancedSearch, { PinnedSearchChips, SavedSearchPicker } from './SearchBuilder';
import { SavedSearchLibrary } from './SavedSearchLibrary';
import { SearchSectionsContext } from './SavedSearchSelect';
import {
  readSearchSections, addSearchSection, renameSearchSection, moveSearchSection, deleteSearchSection,
  orderBySections, sectionOf,
} from '../searchSections';
import { searchUsage, type SearchUsage } from '../searchUsage';
import {
  Campaign, CampaignRecipient, RecipientStatus, summarize, renderTemplate, DEFAULTS,
  FailedSend, collectUnseenFailures, failureKey,
  noticeAckIn, clearedFailureKeysIn, readLegacyNoticeState, clearLegacyNoticeState,
  writeFailedNoticeAck, writeClearedFailures, type LegacyNoticeState,
  QueueState, QueueMode, defaultQueueState, activeCampaigns, queueDepth,
  pendingRecipientIndex, runnableCampaigns, resendableFailures, resendRoot, withInferredResends,
} from '../campaigns';
import { contactsOrigin, actionSource, resendRoute, readCampaignSource, viewChanged } from '../campaignSource';
import type { CampaignSourcePart, CampaignSourceView } from '../campaigns';
import {
  parseContactsCsv, applyContacts, contactsToCsv, sampleCsv,
  resolveThread, csvHeaders, detectMapping, MAPPABLE_FIELDS, Mapping, Field,
  loadImportHistory, recordImport, ImportHistoryEntry,
  normalizeProfileUrl, extractThreadFromProfileUrl,
} from '../csv';
import { mergeConversations, findDuplicateGroups, cleanStoredNames, pickPrimary, DuplicateGroup } from '../contacts';
import { applyMutations, type Mutation } from '../mutations';
import type { ReadScanState } from '../readScan';
import { notePendingEdits, overlayPendingEdits, type PendingEdits } from './pendingEdits';
import { stageEditsFor, isNoOpStageEdit, removeFromFunnelEdits, type FunnelView } from '../funnel';
import { isDriveConfigured, getDriveStatus, getDriveAuthState, connectDrive, disconnectDrive, getAuthRedirectUri, readStore as driveReadStore, writeStore as driveWriteStore, DriveStatus, DriveAuthState } from '../drive';
import { isOnline as isDeviceOnline, LEASE_TTL_MS, type DeviceInfo, type DeviceOverview } from '../devices';
import { isDisconnected, getSyncHealth, type SyncStatusView, type SendHoldReason } from '../syncHealth';
import { AppShell, type NavItem, type NavGroup } from '../ui/AppShell';
import { TrackerPanel } from './TrackerPanel';
import { readTrackers, BETA_PREF } from '../tracker';
import { WorkspaceSwitcher, WorkspaceNoticeBanner } from './TeamSettings';
import {
  Banner, Button, Card, Chip, EmptyState, Input, Option, Pager, SectionTitle, Select, Stack, Text, Toggle,
  // `Field` is already taken in this file by the CSV mapping type.
  Field as FormField,
  color, fontSize, fontWeight, radius, space,
} from '../ui/primitives';
import { elevation, layer } from '../ui/tokens';
import { ICON_DASHBOARD, ICON_CONTACTS, ICON_TASKS, ICON_CAMPAIGNS, ICON_AUTOMATIONS, ICON_TAGS, ICON_SETTINGS, ICON_FLOWS, ICON_BIRTHDAYS } from '../ui/icons';
import { BirthdaysPanel } from './BirthdaysPanel';
import { AutomationsPanel } from './AutomationsPanel';
import { MessageTemplatesPanel } from './MessageTemplates';
import { readActions, readActionButtons, readAutomations } from '../automations';
import { BlockedActionsNote, blockedButton } from './ContactExtras';
import { newTask, nextDueAt, countOpenTasks } from '../tasks';
import type { TaskHandlers } from './TasksPanel';
import { FollowUps } from './FollowUps';
import { DEFAULT_FILTERS, type FollowUpFilters } from '../followups';
import { Resizer } from '../ui/SplitPane';
import { useSyncedPref } from '../ui/prefs';
import { tint, onColor } from '../ui/contrast';
import {
  stepsFor, describePreset, isDestructive, needsConfirm, campaignSendsFor, webhookSendsFor,
  panelOpensFor, MAX_PANEL_OPENS,
  type PresetAction, type PresetWebhookSend,
} from '../presets';
import { ensureHostPermission } from './WebhookSettings';
import {
  MessagingPanel, ActiveCampaignsView, HistoryPanel, NotificationsDrawer, holdOf, OnlineDot, QueuePreview, emptyComposerDraft,
  type HistoryFocus, type ComposeSeed, type ComposerDraft,
} from './Campaigns';
import { UpcomingPanel, useUpcoming, upcomingCount } from './UpcomingPanel';
import {
  MachineView, sendBg, startWebSignIn, ensureSignedIn, downloadText, tsStamp, formatRelativeTime, previewTags, SubNav, ReadStateChip, readPace,
  formatDateTime,
} from './shared';
import { SettingsPanel, type SettingsFocus, type SettingsView } from './SettingsPanel';
import { DAILY_REPORT_SECTION_ID } from './DailyReportSettings';
import { TagFilter, ConvDetail, type TagFilterMode } from './ContactDetail';
import { BulkTagEditor } from './BulkTagEditor';
import { TagsPanel, FieldsPanel } from './SchemaPanels';
import { DashboardPanel } from './DashboardPanel';
import { DASHBOARD_TILE_ORDER_KEY, keepPendingTileOrder, readShortname, readTileOrder, writeTileOrder, type TileOrder } from '../dashboardTiles';
import { readRatioTiles, saveRatioTile, deleteRatioTile, tilesUsingSearch, type RatioTile } from '../ratioTiles';
import { PRODUCT_NAME, PRODUCT_SLUG } from '../product';
import { campaignViewOf, formatHash, isPageChange, parseHash, schemaViewOf, type CampaignView, type Route, type SchemaView, type UrlState } from './urlState';









/** A tag group and the subset of tags that fell into it. */












/**
 * Where you can be in the app. Four destinations, not six tabs.
 *
 * `campaigns` absorbed the old Messaging and History tabs — they were one job
 * split in two, and each linked to the other to get its work done. `tags`
 * absorbed the old Fields tab: both define the shape of a contact rather than
 * being places you work.
 */
// Route, and the Campaigns / Tags & fields sub-views, live in urlState.ts with
// the hash that records where you are (so a reload comes back there).


// Contact list column. The old layout pinned this at exactly 320px inside a
// container capped at 1100px, which is why the two panes felt out of
// proportion on anything wider than a laptop.
const LIST_MIN = 280;
const LIST_MAX = 560;
const LIST_DEFAULT = 340;

// --- Sending pace ---------------------------------------------------------
//
// The pace lived only inside the composer, so it was re-entered from the
// shipped defaults for every campaign and there was nowhere to say "this is
// how I always want to send". It's a standing preference, so it belongs in
// Settings; the composer still overrides it per campaign.
//
// Stored in the CRM store, so it follows you between computers — Facebook
// rate-limits the account, not the browser.

/** Pace in the units the UI uses: minutes, and a message count. */



/** The saved pace, falling back per-field so a partial or older value from
 *  another machine can't produce a NaN in a number input. */

/** One-line summary of a pace, used in both the composer and Settings. */

type DateFilter = 'all' | 'today' | 'week' | 'month';

// The query, plus the view settings a preset restores alongside it. Comparing
// this against the applied preset's own signature is what lights up "Update".
function viewSignature(query: QueryGroup, sortBy: SortBy, sortDir: 'asc' | 'desc', scope: ArchiveScope): string {
  return JSON.stringify([query, sortBy, sortDir, scope]);
}

// The date printed on a contact row is the field the active sort orders by,
// with its name, so the number on screen always explains the order. It used to
// be `updatedAt` for every sort — a write stamp that moves on bulk tag and field
// edits, which is why "Last contacted" looked out of order.
function rowDate(conv: Conversation, sortBy: SortBy): { at?: number; label: string } {
  switch (sortBy) {
    case 'lastContacted': return { at: conv.lastContactedAt, label: 'Last contacted' };
    case 'lastOpened': return { at: conv.lastOpenedAt, label: 'Last opened' };
    case 'dateAdded': return { at: conv.createdAt, label: 'Added' };
    case 'lastTagged': return { at: lastTaggedAt(conv), label: 'Last tagged' };
    case 'nextTask': return { at: nextDueAt(conv), label: 'Next task due' };
    // 'recent', 'name' and 'tagCount' have no date of their own; show the
    // last message, labelled, rather than an unrelated stamp.
    default: return { at: conv.lastMessageTime, label: 'Last message' };
  }
}

function formatRowDate(at: number | undefined): string {
  if (!at) return '';
  // Future dates (a task due later) read better as a calendar date.
  return at > Date.now() ? new Date(at).toLocaleDateString() : formatRelativeTime(at);
}

// How long a preset reorder waits for the next click before it is written.
// Long enough to swallow a burst of ↑/↓ clicks into one write, short enough
// that the reorder is durable by the time the user has looked away.
const PRESET_ORDER_WRITE_MS = 600;
// How long a tile reorder keeps being re-applied over reads that don't carry it
// yet. Far longer than a Drive round-trip; short enough that a write that
// failed outright doesn't hold the old-looking screen hostage.
const TILE_ORDER_CONFIRM_MS = 60_000;

/**
 * Progress and result for the on-demand reply check.
 *
 * Rendered outside the bulk-actions bar, because a scan outlives the selection
 * that started it: it runs for minutes in a background window, and clearing the
 * checkboxes — or reloading this tab — must not make it disappear.
 *
 * The wording says REPLIES rather than read receipts, and that is a statement
 * of what the scan can actually observe rather than modesty. Messenger's
 * conversation list marks unread rows but renders no read receipt on them, so
 * "have they opened what I sent" is not available without opening the thread —
 * which this deliberately never does. See the header of readScan.ts.
 *
 * The summary keeps three outcomes apart that it would be easy, and wrong, to
 * collapse together. Only the first is evidence of anything:
 *
 *   replied      — the row carried an unread marker.
 *   no reply     — the row was read and carried no marker, or the contact
 *                  isn't on Messenger's Unread list, which was walked to its
 *                  end (so nothing from them is waiting).
 *   not reached  — the scan never got to that conversation. The list is
 *                  ordered by recency, so these are contacts too far down to
 *                  reach inside the time budget; running it again gets further.
 *
 * Read/unread counts are shown only if something actually reported them, which
 * on the list surface means never — so they stay out of the way instead of
 * printing "0 read" and implying nobody had.
 */
function ReadScanPanel({ scan, error, onCancel, onDismiss }: {
  scan: ReadScanState | null;
  error: string | null;
  onCancel: () => void;
  onDismiss: () => void;
}) {
  if (error) {
    return <Banner tone="danger" live style={{ marginBottom: 12 }}>{error}</Banner>;
  }
  if (!scan || (!scan.running && !scan.finishedAt)) return null;

  const pct = scan.total > 0 ? Math.min(100, Math.round((scan.scanned / scan.total) * 100)) : 0;

  if (scan.running) {
    const saving = scan.phase === 'saving';
    return (
      <div style={{ background: color.surface.selected, border: '1px solid #b3d9f2', borderRadius: 8, padding: '10px 12px', marginBottom: 12 }} role="status">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
          <span style={{ fontSize: 13, fontWeight: 600, color: color.accent.base }}>
            {saving ? 'Saving results…' : `Checking for replies — ${scan.scanned} of ${scan.total}`}
            <span style={{ fontWeight: 500, color: color.text.secondary }}>
              {' '}· {scan.rowsSeen} conversation{scan.rowsSeen === 1 ? '' : 's'} looked at
            </span>
          </span>
          {!saving && (
            <button
              onClick={onCancel}
              style={{ background: 'none', color: color.text.secondary, border: 'none', fontSize: 12, fontWeight: 600, cursor: 'pointer', textDecoration: 'underline' }}
            >
              Stop
            </button>
          )}
        </div>
        <div style={{ marginTop: 8, height: 8, background: color.border.subtle, borderRadius: 5, overflow: 'hidden', display: 'flex' }}>
          <div style={{ width: `${saving ? 100 : pct}%`, background: color.accent.base }} />
        </div>
        <div style={{ marginTop: 6, fontSize: 11, color: color.text.secondary }}>
          {saving
            ? 'Writing the results to your contacts. Paced to stay inside the storage sync limits, so a large check takes a minute or two.'
            : "Reading Messenger's conversation list in a background window. No conversations are opened, so nothing is marked as read and no unread badges are cleared."}
        </div>
      </div>
    );
  }

  const t = scan.tally;
  return (
    <div style={{ background: color.surface.sunken, border: `1px solid ${color.border.subtle}`, borderRadius: 8, padding: '10px 12px', marginBottom: 12 }} role="status">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
        <span style={{ fontSize: 13, fontWeight: 600 }}>
          {scan.error
            ? <span style={{ color: color.danger.base }}>Reply check stopped: {scan.error}</span>
            : (
              <>
                Checked {scan.scanned} of {scan.total}
                {t && (
                  <span style={{ fontWeight: 500, color: color.text.secondary }}>
                    {' '}· {t.responded} need a response
                    {t.noAnswer > 0 ? ` · ${t.noAnswer} no new reply` : ''}
                    {t.read > 0 ? ` · ${t.read} read` : ''}
                    {t.unread > 0 ? ` · ${t.unread} unread` : ''}
                    {t.unreached > 0 ? ` · ${t.unreached} not reached` : ''}
                  </span>
                )}
              </>
            )}
        </span>
        <button
          onClick={onDismiss}
          style={{ background: 'none', color: color.text.secondary, border: 'none', fontSize: 12, fontWeight: 600, cursor: 'pointer', textDecoration: 'underline' }}
        >
          Dismiss
        </button>
      </div>
      {scan.unscannable > 0 && (
        <div style={{ marginTop: 6, fontSize: 11, color: color.text.secondary }}>
          {scan.unscannable} selected contact{scan.unscannable === 1 ? ' has' : 's have'} no Messenger thread id, so there was nothing to look up.
        </div>
      )}
      {!scan.error && t && t.unreached > 0 && (
        <div style={{ marginTop: 6, fontSize: 11, color: color.text.secondary }}>
          "Not reached" means Messenger's Unread list couldn't be read to the end this time (it was stopped, or ran out of time), so these couldn't be ruled in or out — not that they haven't read. Run it again.
        </div>
      )}
    </div>
  );
}

export default function DashboardApp() {
  const [store, setStore] = useState<Store>(EMPTY_STORE);
  // Ordering ticket for store reads — see `refresh` below.
  const storeSeqRef = useRef(0);
  // The newest store, reachable from a callback that runs LATER than the render
  // it was created in. `store` in a closure is frozen at that render, so a
  // deferred write — one behind a debounce, or after an await — would build its
  // next store from a snapshot that predates every edit since, and writing that
  // back undoes them. Kept in step by the effect below.
  const storeRef = useRef(store);
  // A reorder the user has made but that hasn't been written yet, as the id
  // order they asked for, and the timer that will write it. See reorderPreset.
  const pendingPresetOrderRef = useRef<string[] | null>(null);
  const presetOrderTimerRef = useRef<number | null>(null);
  // Same, for the Dashboard's tile order: the stamped value this tab chose,
  // re-applied over every read until a read comes back carrying it (or a newer
  // one). NOT cleared when the write starts: the write is a whole-store save
  // that takes seconds to reach Drive, and the onChanged refreshes it sets off
  // along the way read the old order — clearing early is what made a dropped
  // tile jump back, then reappear when the write finally landed.
  const pendingTileOrderRef = useRef<TileOrder | null>(null);
  // Whether that order still has to be sent (the debounce hasn't fired yet).
  const tileOrderUnsentRef = useRef(false);
  // The workspace the last read came from. When it changes, every "re-apply
  // my recent edit" record above belongs to the OTHER workspace and must go:
  // overlaying them is how a contact saved in Personal showed up in the team
  // after switching, and the next whole-store save then wrote it there.
  const workspaceRef = useRef<string | undefined>(undefined);
  const tileOrderTimerRef = useRef<number | null>(null);
  // Contacts written here that a read hasn't confirmed yet. See pendingEdits.ts.
  const pendingEditsRef = useRef<PendingEdits>(new Map());
  // Where the URL hash says to start — a reload, or Chrome reloading a tab it
  // discarded while asleep, comes back to the same place. See urlState.ts.
  const [initialUrl] = useState<UrlState | null>(() => (typeof window === 'undefined' ? null : parseHash(window.location.hash)));
  const [route, setRoute] = useState<Route>(initialUrl?.route ?? 'contacts');
  // Beta features (Settings → Behavior), synced across the user's computers.
  const [betaOn] = useSyncedPref<boolean>(BETA_PREF, false);
  // Beta switched off (here or on another computer) while on a beta page.
  useEffect(() => { if (!betaOn && (route === 'tracker' || route === 'birthdays')) setRoute('contacts'); }, [betaOn, route]);
  const [campaignView, setCampaignView] = useState<CampaignView>(campaignViewOf(initialUrl) ?? 'compose');
  const [schemaView, setSchemaView] = useState<SchemaView>(schemaViewOf(initialUrl) ?? 'tags');
  const [railCollapsed, setRailCollapsed] = useSyncedPref<boolean>('railCollapsed', false);
  // Whether tag lists in the Contacts workspace are split under their group
  // headings. Held here rather than inside either component so the tag filter
  // and the contact detail can't end up showing the same tags two ways.
  const [tagsGrouped, setTagsGrouped] = useSyncedPref<boolean>('tagsGrouped', true);
  const [drawerOpen, setDrawerOpen] = useState(false);
  // Only reachable when a session expires while this tab sits open, which is
  // exactly when a browser alert is least helpful.
  const [exportError, setExportError] = useState<string | null>(null);

  // Contact list column width. Held in React state during a drag (so it tracks
  // the pointer) and written to the saved preference only on release —
  // persisting every pointermove would be dozens of writes per drag.
  const [storedListWidth, setStoredListWidth] = useSyncedPref<number>('contactListWidth', LIST_DEFAULT);
  const [listWidth, setListWidth] = useState(storedListWidth);
  // The saved width can arrive after the first paint, or from another computer.
  useEffect(() => { setListWidth(storedListWidth); }, [storedListWidth]);
  const commitListWidth = useCallback((w: number) => setStoredListWidth(w), [setStoredListWidth]);

  const upcoming = useUpcoming(route === 'campaigns', store);
  /** An action to open in the Actions editor on arrival. */
  const [actionToOpen, setActionToOpen] = useState<string | null>(null);

  /** Go to a destination, optionally landing on a specific sub-view. */
  const go = useCallback((next: Route, view?: CampaignView) => {
    setRoute(next);
    if (view) setCampaignView(view);
    setDrawerOpen(false);
  }, []);

  // A recipient line in Past sends that something else asked us to show —
  // currently the failed-send notifications. Held here rather than inside
  // Campaigns because the navigation and the target are one action.
  const [historyFocus, setHistoryFocus] = useState<HistoryFocus | null>(null);

  const openFailure = useCallback((f: { campaignId: string; threadId: string }) => {
    setHistoryFocus({ campaignId: f.campaignId, threadId: f.threadId, nonce: Date.now() });
    go('campaigns', 'past');
  }, [go]);

  // A Settings section something else asked to show — the Dashboard's daily
  // report link. Same shape as historyFocus: a target plus a nonce.
  const [settingsFocus, setSettingsFocus] = useState<SettingsFocus | null>(null);
  const openSettingsSection = useCallback((view: SettingsView, sectionId: string) => {
    setSettingsFocus({ view, sectionId, nonce: Date.now() });
    go('settings');
  }, [go]);

  const [search, setSearch] = useState('');
  const [selectedConv, setSelectedConv] = useState<Conversation | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState<string | null>(null);
  const [deleteConfirm2, setDeleteConfirm2] = useState(false);
  const [newTagName, setNewTagName] = useState('');
  const [newTagColor, setNewTagColor] = useState('#FF6B6B');
  const [newTagGroup, setNewTagGroup] = useState<string>(''); // '' = ungrouped
  const [newGroupName, setNewGroupName] = useState('');
  // Annotated because the tokens are `as const`, so the inferred type would be
  // the literal '#065fd4' and no other colour could be picked.
  const [newGroupColor, setNewGroupColor] = useState<string>(color.accent.base);
  const [loading, setLoading] = useState(true);
  // The first paint may be this machine's cached copy while the real (Drive /
  // team) load is still on its way: 'syncing' until it lands, 'offline' when it
  // came back without reaching Drive.
  const [storeSync, setStoreSync] = useState<'idle' | 'syncing' | 'offline'>('idle');
  const realStoreLoadedRef = useRef(false);
  // The tag filter is a set, not a choice. "Everyone tagged Warm Lead AND
  // Houston" and "anyone tagged Warm Lead OR Referral" are both ordinary
  // questions, and answering either used to mean building an advanced query.
  const [filterTags, setFilterTags] = useState<string[]>([]);
  const [filterTagMode, setFilterTagMode] = useSyncedPref<TagFilterMode>('tagFilterMode', 'all');
  const [archiveScope, setArchiveScope] = useState<ArchiveScope>('active');
  const [dateFilter, setDateFilter] = useState<DateFilter>('all');

  // Advanced (boolean) search. `presetBaseline` is the signature of the preset
  // as it was applied, so edits since then can be offered as an update.
  const [query, setQuery] = useState<QueryGroup>(emptyQuery);
  const [showBuilder, setShowBuilder] = useState(false);
  // The Saved searches library: a sheet over Contacts, like Advanced search,
  // and never open at the same time as it.
  const [showLibrary, setShowLibrary] = useState(false);
  const [activePresetId, setActivePresetId] = useState<string | null>(null);
  const [presetBaseline, setPresetBaseline] = useState<string | null>(null);
  const [sortBy, setSortBy] = useState<SortBy>('recent');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  // The Follow-ups filters live here so a visit to Contacts doesn't lose them.
  const [followUpFilters, setFollowUpFilters] = useState<FollowUpFilters>(DEFAULT_FILTERS);
  // Contacts limited to the people handed over from Follow-ups. A list of ids
  // rather than a query: several task conditions can be met by different tasks,
  // so no query is sure to find the same people.
  // `select`: arrive with all of them ticked, so bulk actions apply at once.
  const [onlyContacts, setOnlyContacts] = useState<{ ids: Set<string>; what: string; key: number; select?: boolean } | null>(null);
  // Switching workspace: nothing selected or open in the old one carries over.
  // An open contact from the other workspace would otherwise stay on screen,
  // and editing it would write a copy of it into this one.
  const shownWorkspace = useRef<string | undefined>(undefined);
  useEffect(() => {
    const ws = store.workspace;
    if (shownWorkspace.current !== undefined && ws !== shownWorkspace.current) {
      setSelectedConv(null);
      setSelectedIds(new Set());
      setDeleteConfirm(null);
      setActivePresetId(null);
      setComposeSeed(null);
      setComposerDraft(null);
      setHistoryFocus(null);
      setReplay(null);
      setOnlyContacts(null);
      setFollowUpFilters(DEFAULT_FILTERS);
    }
    shownWorkspace.current = ws;
  }, [store.workspace]);
  // Contacts is showing a past campaign's criteria. Held with the filters it
  // applied, so the notice goes once any of them is changed.
  const [replay, setReplay] = useState<{ name: string; changed: boolean; key: string } | null>(null);
  const [bulkDeleteConfirm, setBulkDeleteConfirm] = useState(false);
  // A quick action that deletes, waiting for its confirming second click.
  const [bulkPresetArmed, setBulkPresetArmed] = useState<string | null>(null);
  // What the last bulk quick action did, shown under the buttons.
  const [bulkPresetResult, setBulkPresetResult] = useState<string | null>(null);
  // The result includes a failure (a webhook that didn't take), so it reads as a warning.
  const [bulkPresetWarn, setBulkPresetWarn] = useState(false);

  // The same, for an action pressed on the open contact's detail.
  const [detailAction, setDetailAction] = useState<{
    convId: string; armedId: string | null; running: boolean; result: { text: string; warn: boolean } | null;
  } | null>(null);
  useEffect(() => { setDetailAction(null); }, [selectedConv?.id, store.workspace]);

  // Pagination of the contact list. `pageSize === 0` means "show everything".
  const [page, setPage] = useState(0);
  // Remembered: re-picking it every visit is pure friction.
  const [pageSize, setPageSize] = useSyncedPref<number>('contactsPageSize', 50);

  const [syncUsage, setSyncUsage] = useState<SyncUsage | null>(null);

  // An account gates the whole dashboard, not just saving. `null` while the
  // first check is in flight so the tabs can't flash up and then be replaced by
  // the sign-in screen. Re-checked whenever the session key changes, so signing
  // in from the popup or the website unlocks this tab without a reload.
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  const refreshSignedIn = useCallback(() => {
    isSignedIn().then(setSignedIn).catch(() => setSignedIn(false));
  }, []);

  useEffect(() => {
    refreshSignedIn();
    try {
      if (typeof chrome === 'undefined' || !chrome.storage) return;
      const handler = (changes: Record<string, unknown>, area: string) => {
        if (area === 'local' && SESSION_KEY in changes) refreshSignedIn();
      };
      chrome.storage.onChanged.addListener(handler);
      return () => chrome.storage.onChanged.removeListener(handler);
    } catch { /* no storage events — the poll below covers it */ }
  }, [refreshSignedIn]);

  // Fallback for the case where storage events don't arrive (and to notice a
  // session that expired while this tab sat open).
  useEffect(() => {
    const interval = setInterval(refreshSignedIn, 15_000);
    return () => clearInterval(interval);
  }, [refreshSignedIn]);

  // Bulk messaging
  const [campaigns, setCampaigns] = useState<Campaign[]>([]);
  const [queue, setQueue] = useState<QueueState>(defaultQueueState);
  // What the composer should open with, when something else opened it. See
  // ComposeSeed.
  const [composeSeed, setComposeSeed] = useState<ComposeSeed | null>(null);
  // The message being written, held HERE rather than inside MessagingPanel:
  // the panel unmounts whenever the user switches to Active or Past sends, so
  // anything it owned was lost by looking at the queue. Lives as long as this
  // tab does, and is cleared when a campaign starts. See ComposerDraft.
  const [composerDraft, setComposerDraft] = useState<ComposerDraft | null>(null);

  /** The background couldn't save the send queue (campaigns.lastHistoryWriteError). */
  const [queueSaveError, setQueueSaveError] = useState<string | null>(null);
  const refreshCampaigns = useCallback(async () => {
    const res = await sendBg<{ campaigns: Campaign[]; queue?: QueueState; saveError?: string | null }>({ type: 'GET_CAMPAIGNS' });
    if (res?.campaigns) setCampaigns(res.campaigns);
    if (res?.queue) setQueue(res.queue);
    if (res) setQueueSaveError(res.saveError || null);
  }, []);

  useEffect(() => {
    refreshCampaigns();
    const interval = setInterval(refreshCampaigns, 3000);
    return () => clearInterval(interval);
  }, [refreshCampaigns]);

  // The on-demand read-state check. Polled rather than pushed for the same
  // reason the campaign queue is: the scan runs in the service worker, which is
  // killed and revived at will, so its state lives in storage and every surface
  // reads it from there. Only polled while one is actually running — a check
  // finishes and then sits there as a result, which needs no refreshing.
  const [readScan, setReadScan] = useState<ReadScanState | null>(null);
  const [readScanError, setReadScanError] = useState<string | null>(null);
  const refreshReadScan = useCallback(async () => {
    const res = await sendBg<ReadScanState>({ type: 'GET_READ_SCAN' });
    if (res) setReadScan(res);
  }, []);

  useEffect(() => { void refreshReadScan(); }, [refreshReadScan]);
  useEffect(() => {
    if (!readScan?.running) return;
    const interval = setInterval(refreshReadScan, 1500);
    return () => clearInterval(interval);
  }, [readScan?.running, refreshReadScan]);

  // Which machines have the extension, and which of them is draining the queue.
  const [machines, setMachines] = useState<MachineView | null>(null);
  const refreshMachines = useCallback(async () => {
    const res = await sendBg<MachineView>({ type: 'GET_DEVICES' });
    if (res) setMachines(res);
  }, []);

  useEffect(() => {
    refreshMachines();
    const interval = setInterval(refreshMachines, 5000);
    return () => clearInterval(interval);
  }, [refreshMachines]);

  // The background worker reconciles the shared queue on a one-minute watchdog,
  // which is the right cadence for a machine nobody is looking at. It is far too
  // slow for one somebody IS looking at — so while a queue-facing tab is open,
  // ask for a reconcile on a much shorter timer. Each pass is a small Drive read
  // and only downloads the campaign document when it has actually changed.
  useEffect(() => {
    // Campaigns is now the single queue-facing destination, so this is one
    // condition where it used to be two tabs.
    if (route !== 'campaigns') return;
    const tick = () => { void sendBg({ type: 'SYNC_QUEUE_NOW' }, 30_000); };
    tick();
    const interval = setInterval(tick, 15_000);
    return () => clearInterval(interval);
  }, [route]);

  // Failed-message notice. Campaigns run unattended in a background window, so
  // failures that happened while this dashboard was closed get surfaced here on
  // open rather than only inside an expanded campaign in History.
  //
  // Both halves of the dismissal state — the "seen everything up to here"
  // watermark and the individually-cleared keys — are DERIVED FROM THE STORE
  // rather than held in their own state. That is what makes clearing on one
  // machine clear on the others: the store is what syncs, so a dismissal
  // arriving from another machine lands here through the ordinary refresh with
  // nothing extra to wire up. Holding a private copy is precisely what left 79
  // cleared failures sitting on the second machine.
  //
  // `noticeFloor` is everything THIS machine knows has been dismissed but that
  // the store may not reflect yet. Two sources feed it, and both need the same
  // treatment:
  //
  //   * this machine's pre-sync local copy, read once on mount, so upgrading
  //     doesn't resurface what was already dismissed here;
  //   * every dismissal made in this tab, held until a read confirms it.
  //
  // The second is the same problem the pending-edit overlay solves for
  // contacts — a read that sampled the store before the write reached it would
  // otherwise put the banner straight back — and it is solved more cheaply
  // here, because both values are MONOTONIC. An ack only moves forward and a
  // dismissal is never undone, so folding by max and union can't ever be wrong
  // and needs no confirmation, no expiry and no tombstones.
  //
  // `null` while the local copy loads, which keeps the original no-flash
  // property: the banner can't appear for failures already cleared.
  const [noticeFloor, setNoticeFloor] = useState<LegacyNoticeState | null>(null);
  useEffect(() => {
    readLegacyNoticeState()
      .then(setNoticeFloor)
      .catch(() => setNoticeFloor({ ack: 0, cleared: [] }));
  }, []);

  const failedAck = useMemo(
    () => (noticeFloor === null ? null : Math.max(noticeAckIn(store), noticeFloor.ack)),
    [store, noticeFloor]
  );
  const clearedFailures = useMemo(
    () => (noticeFloor === null ? [] : Array.from(new Set([...clearedFailureKeysIn(store), ...noticeFloor.cleared]))),
    [store, noticeFloor]
  );

  const unseenFailures: FailedSend[] = useMemo(
    // Only this workspace's campaigns: the dismissals above are this workspace's.
    () => (failedAck === null ? [] : collectUnseenFailures(campaigns, failedAck, new Set(clearedFailures), store.workspace || 'personal')),
    [campaigns, failedAck, clearedFailures, store.workspace]
  );

  /**
   * Persist a dismissal: raise the local floor, write the store, then drop this
   * machine's pre-sync copies.
   *
   * The legacy keys go only AFTER the write, and what gets written already
   * includes them, so both interruptible states are safe: crash before the
   * write and the local copy still holds the dismissal, crash after and the
   * store does.
   */
  const writeNoticeSettings = async (settings: Record<string, unknown>, floor: LegacyNoticeState) => {
    setNoticeFloor(floor);
    await updateStore({ ...storeRef.current, settings });
    await clearLegacyNoticeState();
  };

  // Dismiss every current failure at once (bumps the ack watermark).
  const dismissFailures = async () => {
    const ts = Date.now();
    await writeNoticeSettings(
      writeFailedNoticeAck(storeRef.current.settings, ts),
      { ack: Math.max(failedAck ?? 0, ts), cleared: clearedFailures }
    );
  };

  // Clear a single person's failure from the notice, leaving the rest.
  // writeClearedFailures does the bounding (by age, and by the collection's own
  // cap) as well as the stamping the cross-machine merge needs.
  const clearFailure = async (f: FailedSend) => {
    const next = Array.from(new Set([...clearedFailures, failureKey(f)]));
    await writeNoticeSettings(
      writeClearedFailures(storeRef.current.settings, next),
      { ack: failedAck ?? 0, cleared: next }
    );
  };

  const refresh = useCallback(async (fresh = false) => {
    // `fresh` bypasses loadStore's freshness window. Used when something has
    // told us the store changed — otherwise the refresh could serve the cached
    // snapshot from just before the change and visibly undo what just happened.
    //
    // The sequence guard covers the OTHER half of that problem: ordering. Reads
    // and writes are both async and several are routinely in flight at once
    // (the onChanged handler, the 3s fallback poll, and every optimistic
    // updateStore), and nothing makes them come back in the order they were
    // started. A read that began BEFORE a write can land AFTER it and put the
    // pre-write snapshot back on screen.
    //
    // That is visible, not theoretical: adding a preset action made the new row
    // appear, vanish when a slower in-flight read landed, then reappear when the
    // next read caught up. Anything being typed into the row at the time was
    // unmounted along with it (see DraftInput, which now commits on unmount).
    //
    // So every read takes a ticket, and a read whose ticket has been superseded
    // — by a newer read, or by a local write — throws its result away.
    const seq = ++storeSeqRef.current;
    let s: Store;
    try {
      s = await loadStore(fresh ? { maxAgeMs: 0 } : {});
    } catch (e) {
      // Never leave the page on "Loading..." because one read failed: show
      // whatever is already on screen (the cached first paint, or empty) and
      // let the next refresh try again.
      console.warn('[CRM] store load failed:', e);
      setLoading(false);
      setStoreSync((cur) => (cur === 'syncing' ? 'offline' : cur));
      return;
    }
    realStoreLoadedRef.current = true;
    setLoading(false);
    // The first real load settles the "Syncing…" pill. Drive mode serves the
    // local copy when Drive can't be reached, so say so rather than imply the
    // screen is current.
    // Team workspaces never touch Drive, so only the personal one can be "offline".
    const personal = !s.workspace || s.workspace === 'personal';
    setStoreSync((cur) => {
      if (cur !== 'syncing') return cur;
      if (!personal) return 'idle';
      void Promise.all([getSyncHealth(), isDriveEnabled()])
        .then(([h, on]) => setStoreSync(on && !h.ok ? 'offline' : 'idle'))
        .catch(() => setStoreSync('idle'));
      return cur;
    });
    if (seq !== storeSeqRef.current) return; // superseded while in flight
    applyLoaded(s);
  }, []);

  /** Put a loaded store on screen, re-applying this tab's unwritten edits. */
  const applyLoaded = useCallback((s: Store) => {
    if (workspaceRef.current !== undefined && s.workspace !== workspaceRef.current) {
      pendingEditsRef.current.clear();
      pendingPresetOrderRef.current = null;
      pendingTileOrderRef.current = null;
      tileOrderUnsentRef.current = false;
    }
    workspaceRef.current = s.workspace;
    // An unwritten reorder is re-applied on top of whatever arrives, so a store
    // that predates it can't put the old order back under the cursor. The
    // ticket above can't cover this: the read may be legitimately newer than
    // the reorder and still not contain it, because it hasn't been written yet.
    const presetsReordered = pendingPresetOrderRef.current
      ? { ...s, savedSearches: applyPresetOrder(s.savedSearches, pendingPresetOrderRef.current) }
      : s;
    // Same for a Dashboard tile reorder that no read has confirmed yet. Once a
    // read carries it — or a newer order from another machine — it has done
    // its job; and one that never shows up (the write failed) stops being
    // forced after a while rather than pinning the screen forever.
    const pendingTile = pendingTileOrderRef.current;
    if (pendingTile && !keepPendingTileOrder(
      pendingTile, readTileOrder(presetsReordered.settings), tileOrderUnsentRef.current, Date.now(), TILE_ORDER_CONFIRM_MS,
    )) {
      pendingTileOrderRef.current = null;
    }
    const reordered = pendingTileOrderRef.current
      ? { ...presetsReordered, settings: { ...presetsReordered.settings, [DASHBOARD_TILE_ORDER_KEY]: pendingTileOrderRef.current } }
      : presetsReordered;
    // Same argument, applied to contacts: a read that sampled the canonical
    // layer before this tab's write reached it must not paint the edit away.
    const next = overlayPendingEdits(reordered, pendingEditsRef.current, Date.now());
    storeRef.current = next;
    setStore(next);
    getSyncUsage().then(setSyncUsage).catch(() => setSyncUsage(null));
  }, []);

  // Keep the deferred-write snapshot in step with what's on screen.
  useEffect(() => { storeRef.current = store; }, [store]);

  useEffect(() => {
    // First paint from this machine's saved copy — no network — so the page is
    // usable at once; the reconciled store replaces it when refresh lands. Only
    // while nothing real has arrived: a peek can never overwrite a real load.
    const peekSeq = storeSeqRef.current + 1; // the ticket refresh() takes below
    void peekStore().then((cached) => {
      if (!cached || realStoreLoadedRef.current) return;
      // Any later read or local write has moved the ticket on.
      if (storeSeqRef.current !== peekSeq) return;
      applyLoaded(cached);
      setLoading(false);
      setStoreSync((cur) => (cur === 'idle' ? 'syncing' : cur));
    });
    void refresh();

    try {
      if (typeof chrome !== 'undefined' && chrome.storage) {
        // Only react to real store changes. This used to refresh on ANY key in
        // any area — including the Drive last-sync stamp and the local cache,
        // both of which are written by a store *read*. That made every refresh
        // schedule another one.
        const handler = (changes: Record<string, unknown>, area: string) => {
          const relevant =
            (area === 'local' && Object.keys(changes).some(isStoreChangeKey)) ||
            (area === 'sync' && Object.keys(changes).some(isCrmSyncKey));
          if (relevant) refresh(true);
        };
        chrome.storage.onChanged.addListener(handler);
        return () => chrome.storage.onChanged.removeListener(handler);
      }
    } catch {}

    // Fallback polling when chrome.storage events are unavailable
    const interval = setInterval(() => refresh(true), 3000);
    return () => clearInterval(interval);
  }, [refresh]);

  // Writes still on their way to the background. The screen already shows the
  // result (both write paths below are optimistic), so without this nothing
  // says a big bulk edit is still being saved — and closing the tab then is
  // how it gets lost. Drives the "Saving…" pill and the leave-page prompt.
  const [savesInFlight, setSavesInFlight] = useState(0);
  const savesInFlightRef = useRef(0);
  const beginSave = () => { savesInFlightRef.current++; setSavesInFlight(savesInFlightRef.current); };
  const endSave = () => {
    savesInFlightRef.current = Math.max(0, savesInFlightRef.current - 1);
    setSavesInFlight(savesInFlightRef.current);
  };
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (savesInFlightRef.current === 0) return;
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, []);

  // Writes go through the background worker, which serializes every store write
  // in the extension behind one lock. Writing straight from here would race the
  // content scripts: both sides load, both save the whole store, and the later
  // save silently discards the earlier one's edits.
  const updateStore = async (next: Store): Promise<SaveResult> => {
    // Invalidate every read already in flight before showing the new state: one
    // of them is older than this edit, and letting it land would undo the edit
    // on screen. The write below triggers an onChanged refresh of its own,
    // which takes a fresh ticket and applies normally.
    storeSeqRef.current++;
    // Remember what this write made of each contact it touched, so a read that
    // sampled the canonical layer too early is patched rather than believed.
    notePendingEdits(storeRef.current, next, pendingEditsRef.current, Date.now());
    storeRef.current = next;
    setStore(next); // optimistic — the write is confirmed below
    beginSave();
    try {
      const res = await new Promise<{ success?: boolean; result?: SaveResult } | null>((resolve) => {
        try {
          chrome.runtime.sendMessage({ type: 'SET_STORE', payload: next }, (r) => {
            if (chrome.runtime.lastError) { resolve(null); return; }
            resolve(r ?? null);
          });
        } catch { resolve(null); }
      });
      // Background unreachable (worker restarting). The dashboard is an extension
      // page with its own Drive access, so it can still write directly — unlike a
      // content script, it holds a snapshot it loaded itself moments ago.
      if (!res?.success) return await saveStore(next);
      return res.result ?? { ok: true, pending: 0, itemLimitReached: false };
    } finally {
      endSave();
    }
  };

  /**
   * Write a batch of typed edits, rather than a whole store.
   *
   * WHY THIS EXISTS ALONGSIDE updateStore: `SET_STORE` replaces the entire
   * store with a snapshot this tab built. The background serializes the WRITES
   * behind its lock, but it cannot rescue the PAYLOADS — a second bulk action
   * started before the first resolved carries a full store assembled from a
   * base that predates it, and replacing with that silently reverts the first.
   * Bulk-tagging ten contacts, then ten more before the round-trip finished,
   * lost the first ten. This is the failure mutations.ts was written to end;
   * content scripts stopped writing whole stores years ago and the dashboard
   * never did.
   *
   * A mutation says only what changed, so the background applies it against a
   * store it has just loaded and there is no stale base to overwrite with. It
   * answers with the resulting store, which is authoritative — so unlike
   * updateStore, this doesn't have to guess and then be corrected by a refresh.
   */
  const mutateStore = async (mutations: Mutation[]): Promise<Store> => {
    if (!mutations.length) return storeRef.current;

    // Optimistic first, applying the SAME code the background will run so the
    // preview can't disagree with the result. Built from storeRef, not the
    // render closure's `store`, which is frozen at the render this handler was
    // created in — the whole reason storeRef exists.
    const now = Date.now();
    const base = storeRef.current;
    const { store: predicted } = applyMutations(base, mutations, now);
    const ticket = ++storeSeqRef.current;
    notePendingEdits(base, predicted, pendingEditsRef.current, now);
    storeRef.current = predicted;
    setStore(predicted);

    beginSave();
    const res = await sendBg<{ success?: boolean; store?: Store; result?: { ok: boolean } }>({
      type: 'MUTATE_STORE',
      // The workspace on screen, so a switch elsewhere can't divert it (N10).
      payload: { mutations, workspace: base.workspace || 'personal' },
    }, 30_000).finally(endSave);

    // Refused (read-only team, signed out, plan limit): the answer is the store
    // as it really is. Put that back rather than keep showing an edit that
    // never landed (N1).
    if (res && res.success === false && res.result && res.result.ok === false && res.store && ticket === storeSeqRef.current) {
      pendingEditsRef.current.clear();
      storeRef.current = res.store;
      setStore(res.store);
      return res.store;
    }

    // Worker asleep or too slow. The optimistic state stands and the pending
    // overlay keeps it on screen; the next refresh reconciles it. Deliberately
    // NOT falling back to a whole-store write here — that would reintroduce
    // exactly the clobber this function exists to avoid.
    if (!res?.success || !res.store) {
      console.warn('[CRM] Mutation batch got no answer from the background — keeping the local result.');
      return storeRef.current;
    }

    // The background's answer is the post-write truth AS OF THIS BATCH — which
    // is not the same as "current" if another batch has been sent since. The
    // background serializes writes but nothing serializes the replies, so a
    // slow answer to an earlier batch can arrive after a fast answer to a later
    // one, and taking it would put the earlier state back on screen. The ticket
    // says whether anything has been written here in the meantime.
    if (ticket !== storeSeqRef.current) return storeRef.current;

    const settled = overlayPendingEdits(res.store, pendingEditsRef.current, Date.now());
    storeRef.current = settled;
    setStore(settled);
    return settled;
  };

  // Write a debounced preset reorder now. Writes the CURRENT store rather than
  // one captured when the timer was set, so a preset renamed or added during
  // the burst survives the reorder's write — and clears the pending order only
  // once it is on its way, so a refresh racing the write still re-applies it.
  const flushPresetOrder = useCallback(() => {
    if (presetOrderTimerRef.current !== null) {
      window.clearTimeout(presetOrderTimerRef.current);
      presetOrderTimerRef.current = null;
    }
    if (!pendingPresetOrderRef.current) return;
    pendingPresetOrderRef.current = null;
    void updateStore(storeRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- updateStore closes over refs only
  }, []);

  // Don't lose a reorder that is still sitting in the debounce when the tab
  // goes away. Neither hook can await the write, but both start it, and the
  // background worker outlives this page.
  // The tile-order twin of flushPresetOrder.
  const flushTileOrder = useCallback(() => {
    if (tileOrderTimerRef.current !== null) {
      window.clearTimeout(tileOrderTimerRef.current);
      tileOrderTimerRef.current = null;
    }
    if (!tileOrderUnsentRef.current) return;
    tileOrderUnsentRef.current = false;
    // pendingTileOrderRef stays set: applyLoaded drops it once a read confirms it.
    void updateStore(storeRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- updateStore closes over refs only
  }, []);

  useEffect(() => {
    const onHide = () => { flushPresetOrder(); flushTileOrder(); };
    window.addEventListener('beforeunload', onHide);
    return () => {
      window.removeEventListener('beforeunload', onHide);
      onHide();
    };
  }, [flushPresetOrder, flushTileOrder]);

  // --- Conversations ---
  const conversations = Object.values(store.conversations);
  const now = Date.now();
  const DAY = 24 * 60 * 60 * 1000;

  // Quick filters first (cheap), then the advanced query. The two compose:
  // whatever the query says, the quick search box and tag chip still narrow it.
  const quickFiltered = conversations.filter((c) => {
    if (onlyContacts && !onlyContacts.ids.has(c.id)) return false;
    // Search filter
    const matchesSearch =
      !search ||
      c.participantName.toLowerCase().includes(search.toLowerCase()) ||
      c.lastMessage.toLowerCase().includes(search.toLowerCase());

    // Tag filter. No selection matches everything; the mode only bites once
    // there are two, but applying it uniformly keeps this a single expression.
    const matchesTag =
      filterTags.length === 0 ||
      (filterTagMode === 'all'
        ? filterTags.every((id) => c.tags.includes(id))
        : filterTags.some((id) => c.tags.includes(id)));

    // Archive filter
    const matchesArchived = isInScope(c, archiveScope);

    // Date filter
    let matchesDate = true;
    if (dateFilter !== 'all') {
      const daysAgo = (now - (lastActivityAt(c, store.history?.[c.id]) || 0)) / DAY;
      if (dateFilter === 'today') matchesDate = daysAgo < 1;
      else if (dateFilter === 'week') matchesDate = daysAgo < 7;
      else if (dateFilter === 'month') matchesDate = daysAgo < 30;
    }

    return matchesSearch && matchesTag && matchesArchived && matchesDate;
  });

  const queryCtx: QueryContext = {
    now,
    tags: store.tags,
    tagGroups: store.tagGroups,
    fieldDefs: store.fieldDefs,
    history: store.history,
    savedSearches: store.savedSearches,
  };
  const filtered = filterByQuery(quickFiltered, query, queryCtx);

  // Sort — the same function a saved search is run with (see matchSavedSearch).
  sortContacts(filtered, sortBy, sortDir, store.tags);

  const archived = contactsInScope(conversations, 'archived');

  // --- Pagination ---
  // Bulk actions run on whatever is checked, so paging is also how you scope a
  // bulk operation: "select this page" checks exactly the visible slice, and
  // nothing outside it is touched.
  const pageCount = pageSize === 0 ? 1 : Math.max(1, Math.ceil(filtered.length / pageSize));
  const currentPage = Math.min(page, pageCount - 1);
  const pageStart = pageSize === 0 ? 0 : currentPage * pageSize;
  const pageEnd = pageSize === 0 ? filtered.length : Math.min(pageStart + pageSize, filtered.length);
  const paged = filtered.slice(pageStart, pageEnd);
  const pageIds = paged.map((c) => c.id);
  const pageSelectedCount = pageIds.reduce((n, id) => (selectedIds.has(id) ? n + 1 : n), 0);
  const offPageSelected = selectedIds.size - pageSelectedCount;

  // --- Collapsing the list filters on scroll ---
  //
  // Filters get set once and read many times, so the header holding them open
  // permanently costs three or four contact rows on every screen. It collapses
  // to just the search box as soon as the list moves, and comes back at the
  // top. A prominent toggle button can also close it manually.
  //
  // `filtersClosed` is sticky: unlike the scroll-driven `listScrolled`, it is
  // never reset by a scroll event, including the scroll-to-top that used to
  // silently reopen it. Without that, a list with just enough rows to skirt
  // the fit/overflow boundary would hide the header, gain enough room to fit
  // without scrolling, get its scrollTop clamped to 0 by the browser, and
  // reopen the header on that synthetic event — reintroducing the overflow
  // and looping. A manual close now overrides scroll position entirely, so
  // there's nothing left to loop.
  const listScrollRef = useRef<HTMLDivElement>(null);
  const [listScrolled, setListScrolled] = useState(false);
  const [filtersClosed, setFiltersClosed] = useState(false);
  const filtersVisible = !filtersClosed && !listScrolled;

  const listHeaderRef = useRef<HTMLDivElement>(null);

  const onListScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    const top = el.scrollTop;
    // Hiding the filters makes the list taller by the header's height. If the
    // rows only just overflowed, they'd then fit (or nearly), the browser
    // would clamp scrollTop back toward 0, the filters would reopen, and the
    // list would shrink again: the scroll never gets anywhere, and the sticky
    // selection row snaps back each time. So only collapse when the list will
    // still be scrolled past the reopen threshold with the whole header gone
    // (an over-estimate: the search row stays). Lists near that size just
    // scroll with the filters open.
    const spareAfterCollapse = el.scrollHeight - el.clientHeight - (listHeaderRef.current?.offsetHeight ?? 0);
    // Different thresholds each way, or a header that changes height would
    // change the scroll position and flap against its own boundary.
    setListScrolled((was) => (was ? top > 8 : top > 48 && spareAfterCollapse > 48));
  };

  const toggleFilters = () => {
    if (filtersVisible) {
      setFiltersClosed(true);
    } else {
      // Reopening shows immediately even mid-scroll; the next scroll event
      // still governs from there, so it can auto-hide again on its own.
      setFiltersClosed(false);
      setListScrolled(false);
    }
  };

  const activeFilterCount =
    (archiveScope !== 'active' ? 1 : 0) +
    (dateFilter !== 'all' ? 1 : 0) +
    (onlyContacts ? 1 : 0) +
    (filterTags.length > 0 ? 1 : 0) +
    (isQueryEmpty(query) ? 0 : 1);

  // How many contacts carry each tag, in one pass rather than a scan per tag —
  // the filter ranks by this on every render, and the naive version is
  // tags × contacts.
  const tagUsage = useMemo(() => {
    const counts = new Map<string, number>();
    for (const c of conversations) {
      for (const id of c.tags) counts.set(id, (counts.get(id) || 0) + 1);
    }
    return counts;
  }, [conversations]);

  // --- Keyboard navigation of the contact list ---
  //
  // The rows are a listbox of buttons, so one row holds the tab stop and the
  // arrows move between them (roving tabindex). Without this the list would be
  // reachable but tedious: every contact its own tab stop.
  const rowRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const [focusedRow, setFocusedRow] = useState(0);
  // Mirrors focusedRow, but updates synchronously. Held-down arrow keys can
  // deliver two keydowns before React re-renders, and reading the state
  // variable there would move one row for two presses.
  const focusedRowRef = useRef(0);
  const setRow = (i: number) => { focusedRowRef.current = i; setFocusedRow(i); };

  const onListKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const last = paged.length - 1;
    if (last < 0) return;
    const from = focusedRowRef.current;
    let next: number | null = null;
    if (e.key === 'ArrowDown') next = Math.min(last, from + 1);
    else if (e.key === 'ArrowUp') next = Math.max(0, from - 1);
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = last;
    if (next === null) return;
    e.preventDefault();
    setRow(next);
    rowRefs.current[next]?.focus();
  };

  // A changed page or filter can leave the roving index past the end.
  useEffect(() => {
    if (focusedRowRef.current > paged.length - 1) setRow(0);
  }, [paged.length]);

  // Any change to the result set sends you back to page 1 — otherwise a
  // narrower filter can leave you stranded on a page that no longer exists.
  const pageResetKey = JSON.stringify([search, filterTags, filterTagMode, archiveScope, dateFilter, query, sortBy, sortDir, pageSize, onlyContacts?.key]);
  useEffect(() => { setPage(0); }, [pageResetKey]);
  // A different search is a different view, so it starts with nothing
  // selected. Bulk actions act on every selected id, including ones the new
  // search no longer shows — carrying a selection across searches meant a
  // bulk tag/remove/delete could land on contacts that weren't on screen.
  // Sort and page size only reorder the same set, so they keep the selection.
  const selectionResetKey = JSON.stringify([search, filterTags, filterTagMode, archiveScope, dateFilter, query, ...(onlyContacts ? [onlyContacts.key] : [])]);
  const firstSelectionKey = useRef(true);
  const clearBulkSelection = () => {
    setSelectedIds(new Set());
    setBulkDeleteConfirm(false);
    setBulkPresetArmed(null);
    setBulkPresetResult(null);
  };
  useEffect(() => {
    if (firstSelectionKey.current) { firstSelectionKey.current = false; if (!onlyContacts?.select) return; }
    clearBulkSelection();
    // "N sent" on a campaign: those people, already selected. The stale-id
    // pass below trims any the list doesn't show (deleted since).
    if (onlyContacts?.select) setSelectedIds(new Set(onlyContacts.ids));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectionResetKey]);
  // Same search, but a selected contact stopped matching it (a tag or field
  // edit moved it out). Deselect it, so the "N selected" count and every bulk
  // action cover exactly the contacts still in the results. Before this the
  // count kept the stale ids while some actions (Open) skipped them and others
  // (tag, delete, message) still acted on them, off screen.
  useEffect(() => {
    if (selectedIds.size === 0) return;
    const visible = new Set(filtered.map((c) => c.id));
    let stale = false;
    for (const id of selectedIds) if (!visible.has(id)) { stale = true; break; }
    if (!stale) return;
    const kept = Array.from(selectedIds).filter((id) => visible.has(id));
    if (kept.length === 0) clearBulkSelection();
    else setSelectedIds(new Set(kept));
  });
  // Clamp when the list shrinks underneath us (e.g. after a bulk delete).
  useEffect(() => { if (page !== currentPage) setPage(currentPage); }, [page, currentPage]);

  // Export the current filtered/sorted view as a re-importable CSV.
  const exportFilteredCsv = async () => {
    if (filtered.length === 0) return;
    const blocked = await ensureSignedIn('export contacts');
    if (blocked) { setExportError(blocked); return; }
    setExportError(null);
    const exportFields = Object.values(store.fieldDefs).sort((a, b) => a.order - b.order || a.createdAt - b.createdAt);
    const csv = contactsToCsv(filtered, store.tags, exportFields);
    downloadText(`${PRODUCT_SLUG}-contacts-${tsStamp()}.csv`, 'text/csv', csv);
    console.info(`[CRM][export] Exported ${filtered.length} contacts to CSV`);
  };

  // Mark conversations as opened (tracks lastOpenedAt for sort-by-last-opened)
  const markOpened = async (ids: string[]) => {
    const ts = Date.now();
    const nextConvs = { ...store.conversations };
    for (const id of ids) {
      if (nextConvs[id]) nextConvs[id] = { ...nextConvs[id], lastOpenedAt: ts };
    }
    await updateStore({ ...store, conversations: nextConvs });
  };

  // Bulk actions
  const selectedConvs = filtered.filter((c) => selectedIds.has(c.id));
  const bulkPresets = readActionButtons(store);

  // The filters behind the current selection, in words, for a campaign's record.
  const contactsSelection = (ids: string[]) => {
    const preset = activePresetId ? store.savedSearches[activePresetId] : undefined;
    return contactsOrigin({
      search, filterTags, filterTagMode, archiveScope, dateFilter, query, sortBy, sortDir,
      ...(preset ? { preset: { name: preset.name, edited: presetDirty } } : {}),
      ...(onlyContacts ? { only: onlyContacts.what } : {}),
    }, store, ids, filtered.length);
  };

  // Check/uncheck exactly the contacts on the current page, leaving any
  // selection made on other pages alone.
  // The selection banner is one toggle: anywhere on it (checkbox included)
  // selects this page when nothing is selected, and clears the WHOLE selection
  // when anything is — so undoing a selection is as easy as making it.
  const handleSelectionBanner = () => {
    if (selectedIds.size > 0) clearBulkSelection();
    else handleSelectPage();
  };

  const handleSelectPage = () => {
    const next = new Set(selectedIds);
    if (pageIds.length > 0 && pageSelectedCount === pageIds.length) {
      pageIds.forEach((id) => next.delete(id));
    } else {
      pageIds.forEach((id) => next.add(id));
    }
    setSelectedIds(next);
  };

  // Escape hatch for acting on the whole filtered set, not just this page.
  const handleSelectAllMatching = () => setSelectedIds(new Set(filtered.map((c) => c.id)));

  const handleToggleSelect = (id: string) => {
    const next = new Set(selectedIds);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelectedIds(next);
  };

  const handleOpenAll = () => {
    const toOpen = selectedConvs.filter((c) => c.chatUrl);
    toOpen.forEach((c) => window.open(c.chatUrl, '_blank'));
    if (toOpen.length > 0) markOpened(toOpen.map((c) => c.id));
  };

  // Refresh read state for the selection without opening anything. The work
  // happens in the service worker and a background Messenger window; this only
  // starts it and then watches chrome.storage — so closing this tab, or the
  // dashboard being reloaded mid-scan, costs nothing.
  const handleCheckReadStatus = async () => {
    setReadScanError(null);
    const res = await sendBg<{ success: boolean; error?: string }>({
      type: 'START_READ_SCAN',
      // The workspace the selection was made in: the results go back there.
      payload: { conversationIds: Array.from(selectedIds), workspace: storeRef.current.workspace || 'personal' },
    });
    if (!res?.success) { setReadScanError(res?.error || 'Could not start the check.'); return; }
    await refreshReadScan();
  };

  const handleCancelReadScan = async () => {
    await sendBg({ type: 'CANCEL_READ_SCAN' });
    await refreshReadScan();
  };

  // Cleared in the worker too, or the last result would reappear every time the
  // dashboard was opened.
  const handleDismissReadScan = async () => {
    setReadScan(null);
    setReadScanError(null);
    await sendBg({ type: 'DISMISS_READ_SCAN' });
  };

  // The three bulk writes go through mutateStore rather than assembling a whole
  // store, so two of them overlapping can't discard each other — see the
  // comment on mutateStore. `selectedIds` is read straight through: an id that
  // no longer names a contact is a no-op mutation, not an error.
  // The bulk tag editor stages its changes and hands over one batch on Apply.
  const selectedContacts = Array.from(selectedIds, (id) => store.conversations[id]).filter((c): c is Conversation => !!c);
  const handleBulkApplyTags = async (mutations: Mutation[]) => {
    if (mutations.length) await mutateStore(mutations);
  };

  const handleBulkDelete = async () => {
    // `deleteContact` tombstones as it removes, so the delete survives a merge
    // against a replica that still has the contact. The whole-store write this
    // replaced relied on saveStore inferring the tombstones from a diff.
    await mutateStore(
      Array.from(selectedIds, (id): Mutation => ({ op: 'deleteContact', conversationId: id }))
    );
    if (selectedConv && selectedIds.has(selectedConv.id)) setSelectedConv(null);
    setSelectedIds(new Set());
    setBulkDeleteConfirm(false);
  };

  // Quick actions (presets.ts) on a set of contacts: the bulk selection, or the
  // one open in the detail pane. Each contact gets its own stepsFor — the same
  // mutations one press in the Messenger panel would produce for them — so
  // "only if" conditions are checked per contact and a funnel step follows each
  // contact's own tags. Built from storeRef, the freshest store, then sent as
  // ONE batch.
  const runPreset = async (
    preset: PresetAction, ids: Iterable<string>, chosenBy: Omit<CampaignSourcePart, 'count'>,
    onSendingWebhook: () => void, onWarn: () => void,
  ): Promise<{ changed: number; skipped: number; notes: string[] }> => {
    const targets = Array.from(ids);
    // Asked first, while this click still counts as a user gesture — Chrome
    // only shows the host-permission prompt from one.
    const hookUrls = [...new Set(preset.steps.flatMap((s) => (s.kind === 'sendWebhook' && s.url.trim() ? [s.url.trim()] : [])))];
    await Promise.all(hookUrls.map((u) => ensureHostPermission(u)));
    const current = storeRef.current;
    const now = Date.now();
    const mutations: Mutation[] = [];
    const convs: Conversation[] = [];
    let changed = 0;
    let skipped = 0;
    for (const id of targets) {
      const conv = current.conversations[id];
      if (!conv) continue;
      convs.push(conv);
      const m = stepsFor(preset, conv, current, now);
      if (m.length) { mutations.push(...m); changed++; } else skipped++;
    }
    // "Add to campaign" steps: ONE campaign per step for all of them, built
    // from the same pre-press snapshot the edits were, so a condition reads the
    // same contact for both. Started before the edits land so a preset that
    // also deletes still has everyone to message.
    const campaignNotes = await startPresetCampaigns(preset, convs, current, now, chosenBy);
    // Webhooks go after the edits so the edits show at once rather than after
    // every POST — except when the preset deletes, where the contacts have to
    // still exist to be sent and to have the outcome logged on them.
    const hooks = webhookSendsFor(preset, convs, current, now);
    // "Open the CRM panel": worked out from the same snapshot, before a
    // delete in this preset can take the contacts away.
    const panelOpens = panelOpensFor(preset, convs, current, now);
    const deletes = isDestructive(preset);
    if (hooks.length) onSendingWebhook();
    let webhookNotes: string[] = [];
    if (deletes) webhookNotes = await sendPresetWebhooks(preset, hooks, onWarn);
    if (mutations.length) await mutateStore(mutations);
    if (!deletes) webhookNotes = await sendPresetWebhooks(preset, hooks, onWarn);
    const panelNotes = deletes ? [] : await openPresetPanels(panelOpens, onWarn);
    console.info(`[CRM] Applied preset "${preset.label}" to ${changed} contacts (${skipped} unchanged)`);
    return { changed, skipped, notes: [...campaignNotes, ...webhookNotes, ...panelNotes] };
  };

  // "Open the CRM panel" steps: each contact's chat in a new tab, with the
  // panel opened there by the content script (background OPEN_CRM_PANEL).
  // Capped, since a bulk press on a big selection must not open hundreds of tabs.
  const openPresetPanels = async (convs: Conversation[], onWarn: () => void): Promise<string[]> => {
    if (!convs.length) return [];
    const toOpen = convs.slice(0, MAX_PANEL_OPENS);
    const res = await sendBg<{ success: boolean; opened?: number; error?: string }>({
      type: 'OPEN_CRM_PANEL',
      payload: { chatUrls: toOpen.map((c) => c.chatUrl) },
    });
    if (!res?.success) {
      onWarn();
      return [`CRM panel not opened: ${res?.error || 'the background is not responding'}`];
    }
    void markOpened(toOpen.map((c) => c.id));
    const n = res.opened ?? toOpen.length;
    const rest = convs.length - toOpen.length;
    if (rest > 0) onWarn();
    return [`CRM panel opened for ${n} contact${n === 1 ? '' : 's'}${rest > 0 ? ` · ${rest} more not opened (at most ${MAX_PANEL_OPENS} at a time)` : ''}`];
  };

  const hasEditSteps = (preset: PresetAction) =>
    preset.steps.some((s) => s.kind !== 'addToCampaign' && s.kind !== 'sendWebhook' && s.kind !== 'openPanel');

  const handleBulkPreset = async (presetId: string) => {
    const preset = readActionButtons(storeRef.current).find((p) => p.id === presetId);
    setBulkPresetArmed(null);
    if (!preset) return;
    // Blocked since the button was drawn: say so rather than "applied to 0".
    if (preset.blocked) {
      setBulkPresetWarn(true);
      setBulkPresetResult(`“${preset.label}” didn’t run. ${preset.blocked}`);
      return;
    }
    setBulkPresetWarn(false);
    const { ids: _ids, ...chosenBy } = contactsSelection(Array.from(selectedIds));
    const { changed, skipped, notes } = await runPreset(
      preset, selectedIds, chosenBy, () => setBulkPresetResult('Sending to webhook…'), () => setBulkPresetWarn(true),
    );
    setBulkPresetResult(
      [
        hasEditSteps(preset)
          ? `“${preset.label}” applied to ${changed} contact${changed === 1 ? '' : 's'}` +
            (skipped ? ` · ${skipped} left unchanged (conditions not met, or nothing to change)` : '')
          : '',
        ...notes,
      ].filter(Boolean).join(' · '),
    );
    if (isDestructive(preset)) {
      if (selectedConv && selectedIds.has(selectedConv.id)) setSelectedConv(null);
      setSelectedIds(new Set());
    }
  };

  const handleDetailPreset = async (convId: string, pressed: PresetAction) => {
    // Read again, as the bulk press does: what it filters on may be gone since the button was drawn.
    const preset = readActionButtons(storeRef.current).find((p) => p.id === pressed.id);
    if (!preset) return;
    // Dropped if another contact has been opened since the press.
    const show = (running: boolean, result: { text: string; warn: boolean } | null) =>
      setDetailAction((cur) => (cur?.convId === convId ? { ...cur, running, result } : cur));
    if (preset.blocked) {
      setDetailAction({ convId, armedId: null, running: false, result: { text: `“${preset.label}” didn’t run. ${preset.blocked}`, warn: true } });
      return;
    }
    setDetailAction({ convId, armedId: null, running: true, result: null });
    let warn = false;
    const { changed, notes } = await runPreset(
      preset, [convId],
      { title: 'Pressed on one contact', criteria: [`Contact: ${storeRef.current.conversations[convId]?.participantName || 'Unknown'}`] },
      () => show(true, { text: 'Sending to webhook…', warn: false }),
      () => { warn = true; },
    );
    const edit = !hasEditSteps(preset) ? ''
      : changed ? `“${preset.label}” applied`
      : `“${preset.label}” changed nothing (conditions not met, or nothing to change)`;
    const text = [edit, ...notes].filter(Boolean).join(' · ');
    show(false, text ? { text, warn } : null);
    if (isDestructive(preset)) setSelectedConv((cur) => (cur?.id === convId ? null : cur));
  };

  // Queue the campaigns a preset's "Add to campaign" steps call for, returning
  // one line per step for the result notice.
  const startPresetCampaigns = async (
    preset: PresetAction, convs: Conversation[], current: Store, now: number,
    chosenBy: Omit<CampaignSourcePart, 'count'>,
  ): Promise<string[]> => {
    const notes: string[] = [];
    for (const send of campaignSendsFor(preset, convs, current, now)) {
      const noLink = send.noChatLink ? `, ${send.noChatLink} without a chat link skipped` : '';
      if (!send.recipients.length) { notes.push(`nobody messaged${noLink}`); continue; }
      const res = await sendBg<{ success: boolean; error?: string; queued?: number; alreadyQueued?: number }>({
        type: 'START_CAMPAIGN',
        payload: {
          workspace: current.workspace || 'personal',
          template: send.template,
          recipients: send.recipients,
          source: actionSource(preset.label, chosenBy, send, current),
          skipIfUnread: send.skipIfUnread,
          dryRun: send.dryRun,
          sendAs: send.sendAs,
          sendAsPageId: send.sendAsPageId,
          skipAlreadyQueued: true,
        },
      });
      const already = res?.alreadyQueued ? `, ${res.alreadyQueued} already waiting for it` : '';
      if (res?.success) {
        const n = res.queued ?? send.recipients.length;
        notes.push(`${n} contact${n === 1 ? '' : 's'} added to one campaign${send.dryRun ? ' (dry run)' : ''}${already}${noLink}`);
      } else {
        notes.push(`campaign not started: ${res?.error || 'the background is not responding'}${noLink}`);
      }
    }
    if (notes.length) void refreshCampaigns();
    return notes;
  };

  // POST each "Send to webhook" step's contacts. The background never throws
  // and logs every outcome on the contact; a failure here only ever becomes a
  // line in the notice, never an error that stops the rest of the preset.
  const sendPresetWebhooks = async (preset: PresetAction, sends: PresetWebhookSend[], onWarn: () => void): Promise<string[]> => {
    const notes: string[] = [];
    for (const send of sends) {
      let host = send.url;
      try { host = new URL(send.url).host; } catch { /* shown as typed */ }
      // Generous: one POST per contact, four at a time, each up to 10s — or a
      // single POST for a "one request for all" step.
      const timeout = send.batch ? 60_000 : 30_000 + send.conversationIds.length * 3_000;
      const res = await sendBg<{ success: boolean; sent: number; failed: number; error?: string }>({
        type: 'SEND_PRESET_WEBHOOK',
        payload: { url: send.url, presetLabel: preset.label, conversationIds: send.conversationIds, batch: !!send.batch },
      }, timeout);
      if (!res) {
        onWarn();
        notes.push(`webhook ${host}: no answer from the background yet — results will appear in each contact's history`);
        continue;
      }
      if (res.failed) onWarn();
      notes.push(
        `webhook ${host}: ${res.sent} sent` +
        (res.failed ? `, ${res.failed} failed${res.error ? ` (${res.error})` : ''} — logged in each contact's history` : ''),
      );
    }
    return notes;
  };

  const handleBulkMerge = async () => {
    if (selectedIds.size < 2) return;
    const ids = Array.from(selectedIds);
    const { store: next, mergedInto, removed } = mergeConversations(store, ids);
    await updateStore(next);
    console.info(`[CRM][merge] Merged ${removed + 1} contacts into ${mergedInto}`);
    setSelectedIds(new Set());
    setSelectedConv(next.conversations[mergedInto] || null);
  };

  const deleteConversation = async (id: string) => {
    const next = { ...store, conversations: { ...store.conversations } };
    delete next.conversations[id];
    await updateStore(next);
    setSelectedConv(null);
    setDeleteConfirm(null);
    setDeleteConfirm2(false);
  };

  const toggleArchive = async (conv: Conversation) => {
    const next = {
      ...store,
      conversations: {
        ...store.conversations,
        [conv.id]: { ...conv, archived: !conv.archived, updatedAt: Date.now() },
      },
    };
    await updateStore(next);
    if (selectedConv?.id === conv.id) setSelectedConv({ ...conv, archived: !conv.archived });
  };

  const removeTagFromConv = async (conv: Conversation, tagId: string) => {
    const next = await mutateStore([{ op: 'removeTags', conversationId: conv.id, tagIds: [tagId] }]);
    if (selectedConv?.id === conv.id) setSelectedConv(next.conversations[conv.id] ?? null);
  };

  const renameConversation = async (conv: Conversation, newName: string) => {
    const name = newName.trim();
    if (!name || name === conv.participantName) return;
    const updated = { ...conv, participantName: name, nameManual: true, updatedAt: Date.now() };
    const next = { ...store, conversations: { ...store.conversations, [conv.id]: updated } };
    await updateStore(next);
    if (selectedConv?.id === conv.id) setSelectedConv(updated);
    console.info(`[CRM] Renamed contact ${conv.id} → "${name}"`);
  };

  // Edit a contact's Facebook profile URL. Because the Messenger chat URL the
  // messaging queue navigates to is derived from the profile URL, this also
  // re-derives chatUrl so a corrected URL flows straight through to sending
  // (the send/retry path reads the contact's current chatUrl from the store).
  // Returns an error string to show inline, or null on success.
  const setContactProfileUrl = async (conv: Conversation, rawUrl: string): Promise<string | null> => {
    const trimmed = rawUrl.trim();

    // Clearing the field removes the profile URL but leaves the existing chat
    // URL alone — there's nothing to re-derive from, and blowing away a working
    // chat link would be worse than keeping a now-orphaned one.
    if (!trimmed) {
      if (!conv.profileUrl) return null;
      const updated = { ...conv, profileUrl: undefined, updatedAt: Date.now() };
      const next = { ...store, conversations: { ...store.conversations, [conv.id]: updated } };
      await updateStore(next);
      if (selectedConv?.id === conv.id) setSelectedConv(updated);
      return null;
    }

    const norm = normalizeProfileUrl(trimmed);
    if (!norm) return "That doesn't look like a valid URL.";
    if (norm === conv.profileUrl) return null; // no change

    const thread = extractThreadFromProfileUrl(norm);
    const updated: Conversation = {
      ...conv,
      profileUrl: norm,
      // Re-derive the Messenger chat URL. If the new URL isn't a messageable
      // profile (a page/group/etc.), keep the previous chat URL rather than
      // wiping a link that may still work.
      chatUrl: thread?.chatUrl ?? conv.chatUrl,
      updatedAt: Date.now(),
    };
    // When the corrected URL points at a different thread than this contact was
    // saved under, record it as the resolved thread id. The send path validates
    // the thread it lands on against threadId OR resolvedThreadId, so without
    // this a retry to the new URL would be rejected as a "thread mismatch".
    if (thread && thread.threadId !== conv.id && thread.threadId !== conv.resolvedThreadId) {
      updated.resolvedThreadId = thread.threadId;
    }

    const next = { ...store, conversations: { ...store.conversations, [conv.id]: updated } };
    await updateStore(next);
    if (selectedConv?.id === conv.id) setSelectedConv(updated);
    console.info(`[CRM] Updated profile URL for ${conv.id} → ${norm}`);
    return null;
  };

  // Edit a queued recipient's profile URL straight from the messaging history.
  // Recipients are keyed by the contact's id, so this edits the underlying
  // contact — the same source of truth the send/retry path reads.
  const editRecipientProfileUrl = async (threadId: string, raw: string): Promise<string | null> => {
    const conv = store.conversations[threadId];
    if (!conv) return "This contact is no longer in your CRM, so its URL can't be edited here.";
    return setContactProfileUrl(conv, raw);
  };

  /**
   * "Resend to failed" on a past campaign.
   *
   * Routes through the COMPOSER rather than requeueing in place, because a
   * failed send usually failed for a reason that hasn't changed — blocked,
   * deactivated, no chat URL, held back as unread — and firing the whole list
   * off again unread is how you message the same dead thread nine more times.
   * The composer already is the review step: the same message, those people
   * ticked, and a picker narrowed to them so unticking somebody is one click.
   *
   * It starts a new RUN of the original campaign (Campaign.resendOf): its own
   * record, so "failed, then retried" stays distinguishable from "failed
   * twice", but shown in Past sends under the original. Only failures not
   * already resent by a later run are offered — that run owns them now.
   */
  const resendFailed = useCallback((c: Campaign, only?: CampaignRecipient[]) => {
    // Older resends are linked to their original here too (withInferredResends),
    // so what's offered matches what Past sends shows.
    const all = withInferredResends(campaigns);
    c = all.find((o) => o.id === c.id) || c;
    // `only`: the whole campaign's "not reached yet" (familyUnreached), from
    // the campaign's card rather than one run's.
    const failed = only || resendableFailures(c, all);
    const rootId = resendRoot(c);
    const rootName = all.find((o) => o.id === rootId)?.name || c.name.replace(/ \(resend\)$/, '');
    // Only people still in the CRM can be shown in the picker at all. The rest
    // are counted in the note rather than silently dropped.
    const known = failed.filter((r) => store.conversations[r.threadId]);
    const missing = failed.length - known.length;
    setComposeSeed({
      threadIds: known.map((r) => r.threadId),
      template: c.template,
      restrict: true,
      origin: resendRoute({ name: c.name, sentOn: formatDateTime(c.startedAt || c.createdAt), source: readCampaignSource(c.source) }),
      note: (only ? `${known.length} ${known.length !== 1 ? 'people' : 'person'} “${rootName}” hasn't reached in any run` : `${known.length} failed send${known.length !== 1 ? 's' : ''} from “${c.name}”`)
        + (missing > 0 ? ` · ${missing} no longer in your CRM, so they can't be re-sent from here` : ''),
      resendOf: { id: rootId, name: rootName },
    });
    go('campaigns', 'compose');
  }, [store, go, campaigns]);

  const addTagToConv = async (conv: Conversation, tagId: string) => {
    if (conv.tags.includes(tagId)) return;
    const next = await mutateStore([{ op: 'addTags', conversationId: conv.id, tagIds: [tagId] }]);
    if (selectedConv?.id === conv.id) setSelectedConv(next.conversations[conv.id] ?? null);
  };

  // A single-choice group's dropdown. Picking a tag is a plain addTags — the
  // mutation clears the group's other tags — and the blank option clears the
  // group. Unlike addTagToConv, re-picking a tag the contact already holds
  // still writes when they hold others from the group too, so the pick tidies
  // up a contact tagged before the group became single choice.
  const setChoiceOnConv = async (conv: Conversation, groupId: string, tagId: string) => {
    const held = conv.tags.filter((t) => storeRef.current.tags[t]?.groupId === groupId);
    let mutation: Mutation | null = null;
    if (tagId && (!held.includes(tagId) || held.length > 1)) mutation = { op: 'addTags', conversationId: conv.id, tagIds: [tagId] };
    if (!tagId && held.length) mutation = { op: 'removeTags', conversationId: conv.id, tagIds: held };
    if (!mutation) return;
    const next = await mutateStore([mutation]);
    if (selectedConv?.id === conv.id) setSelectedConv(next.conversations[conv.id] ?? null);
  };

  // Move a contact along a funnel. The remove goes FIRST and both ops travel in
  // one batch, so the contact is never momentarily at two stages of the same
  // group — a state the dashboard's funnel counts would double-count and the
  // bar itself would render as a jump forwards and back.
  const setConvStage = async (conv: Conversation, view: FunnelView, index: number) => {
    const edits = stageEditsFor(view, conv, index);
    if (isNoOpStageEdit(edits)) return;
    const mutations: Mutation[] = [];
    if (edits.remove.length) mutations.push({ op: 'removeTags', conversationId: conv.id, tagIds: edits.remove });
    if (edits.add.length) mutations.push({ op: 'addTags', conversationId: conv.id, tagIds: edits.add });
    const next = await mutateStore(mutations);
    if (selectedConv?.id === conv.id) setSelectedConv(next.conversations[conv.id] ?? null);
  };

  // --- Saved searches ---
  const currentSignature = viewSignature(query, sortBy, sortDir, archiveScope);
  const presetDirty = presetBaseline !== null && presetBaseline !== currentSignature;

  // `openBuilder: false` is for the quick picker beside the Advanced search
  // button: its whole point is applying a search without the builder sheet
  // covering the list.
  const applyPreset = (preset: SavedSearch, { openBuilder = true }: { openBuilder?: boolean } = {}) => {
    // Re-parse rather than trusting the stored shape: a preset can arrive from
    // another machine, a restored backup, or a future version of the builder.
    const q = normalizeQuery(preset.query);
    const nextSort = (preset.sortBy as SortBy) || sortBy;
    const nextDir = preset.sortDir || sortDir;
    const nextScope = preset.archiveScope || 'active';
    setQuery(q);
    setSortBy(nextSort);
    setSortDir(nextDir);
    setArchiveScope(nextScope);
    setActivePresetId(preset.id);
    setOnlyContacts(null);
    setPresetBaseline(viewSignature(q, nextSort, nextDir, nextScope));
    if (openBuilder) { setShowBuilder(true); setShowLibrary(false); }
    // Switching presets always starts with nothing selected — even when the
    // new preset has the same filter and only sorts differently, which the
    // selectionResetKey effect deliberately lets through.
    clearBulkSelection();
  };

  const clearPreset = () => {
    setQuery(emptyQuery());
    setActivePresetId(null);
    setPresetBaseline(null);
    clearBulkSelection();
  };

  const withViewSettings = (base: SavedSearch): SavedSearch => ({
    ...base,
    query: JSON.parse(JSON.stringify(query)),
    sortBy,
    sortDir,
    archiveScope,
    updatedAt: Date.now(),
  });

  const saveNewPreset = async (name: string, description?: string) => {
    // After the last one. Orders can be fractions (see applyPresetOrder), so
    // the count of searches is not a free slot.
    const order = Object.values(store.savedSearches).reduce((m, s) => Math.max(m, Math.floor(s.order) + 1), 0);
    const base = newSavedSearch(name, query, order);
    const preset = withViewSettings(description ? { ...base, description } : base);
    await updateStore({ ...store, savedSearches: { ...store.savedSearches, [preset.id]: preset } });
    setActivePresetId(preset.id);
    setPresetBaseline(currentSignature);
  };

  const updateActivePreset = async () => {
    const existing = activePresetId ? store.savedSearches[activePresetId] : null;
    if (!existing) return;
    const preset = withViewSettings(existing);
    await updateStore({ ...store, savedSearches: { ...store.savedSearches, [preset.id]: preset } });
    setPresetBaseline(currentSignature);
  };

  const patchPreset = async (id: string, patch: Partial<SavedSearch>) => {
    const existing = store.savedSearches[id];
    if (!existing) return;
    const next = { ...existing, ...patch, updatedAt: Date.now() };
    await updateStore({ ...store, savedSearches: { ...store.savedSearches, [id]: next } });
  };

  // "Show in Contacts" on a past campaign: its criteria as the current filters,
  // replacing whatever was narrowing the list.
  const showCriteriaInContacts = (view: CampaignSourceView, campaignName: string) => {
    const tagIds = view.filterTags || [];
    // The all/any choice is a saved preference: only changed when it matters.
    const mode = tagIds.length > 1 ? view.filterTagMode || filterTagMode : filterTagMode;
    const text = view.search || '';
    const dates: DateFilter = view.dateFilter || 'all';
    const q = normalizeQuery(view.query);
    setOnlyContacts(null);
    setSearch(text);
    setFilterTags(tagIds);
    setFilterTagMode(mode);
    setArchiveScope(view.archiveScope);
    setDateFilter(dates);
    setQuery(q);
    if (view.sortBy) setSortBy(view.sortBy as SortBy);
    if (view.sortDir) setSortDir(view.sortDir);
    setActivePresetId(null);
    setPresetBaseline(null);
    setShowBuilder(false);
    setFiltersClosed(false);
    setListScrolled(false);
    clearBulkSelection();
    setPage(0);
    setReplay({
      name: campaignName,
      changed: viewChanged(view, store),
      key: JSON.stringify([text, tagIds, mode, view.archiveScope, dates, q]),
    });
    go('contacts');
  };

  // --- Dashboard tiles ---
  //
  // A tile IS a saved search carrying `onDashboard`, so these are thin wrappers
  // over the preset handlers above rather than a parallel set of writes. The
  // only thing that would justify a second write path is a second kind of
  // record, and deliberately there isn't one.
  const dashboardTiles = useMemo(
    () => sortSavedSearches(store.savedSearches).filter((s) => s.onDashboard),
    [store.savedSearches]
  );

  const createDashboardTile = async (name: string, q: QueryGroup, shortname?: string) => {
    const short = readShortname(shortname);
    const order = Object.keys(store.savedSearches).length;
    // Saved with the scope the workspace is currently on, matching what
    // saveNewPreset captures — a tile counting archived contacts is a real
    // thing to want, and it has to be recorded or the count means something
    // different from the list behind it.
    const preset: SavedSearch = {
      ...newSavedSearch(name, q, order),
      archiveScope,
      onDashboard: true,
      ...(short ? { shortname: short } : {}),
    };
    await updateStore({ ...store, savedSearches: { ...store.savedSearches, [preset.id]: preset } });
  };

  const updateDashboardTile = async (id: string, q: QueryGroup, shortname?: string) => {
    const existing = store.savedSearches[id];
    if (!existing) return;
    // Rebuilt rather than patched, so clearing the short name removes the key.
    const { shortname: _old, ...rest } = existing;
    const short = readShortname(shortname);
    const next: SavedSearch = {
      ...rest, query: JSON.parse(JSON.stringify(q)), ...(short ? { shortname: short } : {}), updatedAt: Date.now(),
    };
    await updateStore({ ...store, savedSearches: { ...store.savedSearches, [id]: next } });
  };

  // Takes the tile off the Dashboard WITHOUT deleting the query — it stays a
  // preset in the contact list. Deleting a query you spent ten minutes building
  // because you wanted one fewer tile would be a bad trade, and the preset bar
  // already has a delete for when you really mean it.
  const removeDashboardTile = async (id: string) => {
    await patchPreset(id, { onDashboard: false });
  };

  // Rearrange the Dashboard's tiles (an empty list resets to the default
  // order). Applied at once and written on a debounce, for the same reasons as
  // reorderPreset: arrow-key moves come in bursts.
  const reorderTiles = (ids: string[]) => {
    const current = storeRef.current;
    const settings = writeTileOrder(current.settings, ids);
    const next = { ...current, settings };
    storeSeqRef.current++;
    pendingTileOrderRef.current = readTileOrder(settings);
    tileOrderUnsentRef.current = true;
    storeRef.current = next;
    setStore(next);

    if (tileOrderTimerRef.current !== null) window.clearTimeout(tileOrderTimerRef.current);
    tileOrderTimerRef.current = window.setTimeout(flushTileOrder, PRESET_ORDER_WRITE_MS);
  };

  // Open a tile's query in the contact list. Same path as applying any preset,
  // so the list, the sort and the scope all match what the tile counted.
  const openTileInContacts = (preset: SavedSearch) => {
    applyPreset(preset);
    setPage(0);
    go('contacts');
  };

  // Ratio tiles live in settings as a synced collection (see ratioTiles.ts).
  // Read from storeRef so a save straight after another write builds on it.
  const ratioTiles = useMemo(() => readRatioTiles(store.settings), [store.settings]);

  const saveRatioTileDef = async (tile: RatioTile) => {
    const current = storeRef.current;
    await updateStore({ ...current, settings: saveRatioTile(current.settings, tile) });
  };

  const deleteRatioTileDef = async (id: string) => {
    const current = storeRef.current;
    await updateStore({ ...current, settings: deleteRatioTile(current.settings, id) });
  };

  // A ratio tile's count that covers several searches at once ("in both A and
  // B") has no preset of its own, so it opens as an unsaved query — the same
  // state as building that query by hand in the contact list.
  const openQueryInContacts = (view: { query: QueryGroup; archiveScope: ArchiveScope }) => {
    const q = normalizeQuery(view.query);
    setOnlyContacts(null);
    setQuery(q);
    setArchiveScope(view.archiveScope);
    setActivePresetId(null);
    setPresetBaseline(null);
    setShowBuilder(true);
    clearBulkSelection();
    setPage(0);
    go('contacts');
  };

  // Copies are made to be changed, so the copy becomes the active preset —
  // edits made next can be saved straight into it with "Update".
  // One group of the query, saved as its own search for "is in saved search".
  // The current search and its baseline are left alone: nothing in the view changes.
  const saveGroupAsSearch = async (group: QueryGroup, name: string) => {
    const current = storeRef.current;
    const preset = groupAsSavedSearch(group, name, current.savedSearches, archiveScope);
    await updateStore({ ...current, savedSearches: { ...current.savedSearches, [preset.id]: preset } });
    return preset.name;
  };

  const copyPreset = async (id: string, { apply = true }: { apply?: boolean } = {}) => {
    const result = copySavedSearch(store.savedSearches, id);
    if (!result) return;
    await updateStore({ ...store, savedSearches: result.searches });
    if (apply) applyPreset(result.searches[result.id]);
  };

  const deletePreset = async (id: string) => {
    const next = { ...store.savedSearches };
    delete next[id];
    await updateStore({ ...store, savedSearches: next });
    if (activePresetId === id) { setActivePresetId(null); setPresetBaseline(null); }
  };

  // Move a preset one slot up or down, renumbering the whole list so the orders
  // stay dense even after deletions.
  //
  // Reordering is the one preset edit that arrives in bursts — moving a preset
  // three places is three clicks in about a second — and it used to write the
  // whole store on each click. Two things went wrong with that.
  //
  // The write storm: every click was a background save, a Drive upload, a
  // storage event and a full reload, five or six of them racing each other for
  // one drag's worth of intent.
  //
  // The revert: each click planned its move from the `store` its own render had
  // closed over. A click made before the previous write's reload came back
  // therefore planned from the PRE-move list and wrote that order straight back
  // over the newer one — and a reload landing between two clicks put the old
  // order under the cursor just as the user aimed at it. Same shape as the
  // write-back loop the settings collections and DraftInput already fix, and
  // fixed the same three ways:
  //
  //   * every click computes from storeRef, so each one stacks on the last
  //     rather than on whatever the last render happened to hold;
  //   * the order the user asked for is remembered until it is written, and
  //     re-applied on top of any store that arrives in the meantime (refresh);
  //   * the write itself is debounced, so a burst costs one write.
  const movePreset = (id: string, beforeId: string | null, sectionId: string | null) => {
    const current = storeRef.current;
    const moving = current.savedSearches[id];
    if (!moving) return;
    const sections = readSearchSections(current.settings);
    // Planned on the order the user SEES — section by section — so a drop
    // lands exactly where the line was drawn.
    const list = orderBySections(current.savedSearches, sections).filter((p) => p.id !== id);
    let at = beforeId ? list.findIndex((p) => p.id === beforeId) : -1;
    if (at < 0) {
      // End of the target section (or of the whole list when it is empty).
      let last = -1;
      list.forEach((p, i) => { if (sectionOf(p, sections) === sectionId) last = i; });
      at = last >= 0 ? last + 1 : list.length;
    }
    list.splice(at, 0, moving);
    const wanted = list.map((p) => p.id);
    let savedSearches = applyPresetOrder(current.savedSearches, wanted);
    const changesSection = sectionOf(moving, sections) !== sectionId;
    if (changesSection) {
      const { section: _old, ...rest } = savedSearches[id];
      savedSearches = { ...savedSearches, [id]: { ...rest, ...(sectionId ? { section: sectionId } : {}), updatedAt: Date.now() } };
    }
    const next = { ...current, savedSearches };

    if (changesSection) {
      // A move into another section is one deliberate drop, and the section
      // is a field the pending-order replay doesn't carry, so write it now —
      // with any reorder still in the debounce, which storeRef already holds.
      if (presetOrderTimerRef.current !== null) window.clearTimeout(presetOrderTimerRef.current);
      presetOrderTimerRef.current = null;
      pendingPresetOrderRef.current = null;
      void updateStore(next);
      return;
    }
    // Optimistic: the list has to keep up with the cursor. Invalidating the
    // read tickets is what stops a load already in flight from undoing it —
    // the same guard updateStore applies to every other edit.
    storeSeqRef.current++;
    pendingPresetOrderRef.current = wanted;
    storeRef.current = next;
    setStore(next);

    if (presetOrderTimerRef.current !== null) window.clearTimeout(presetOrderTimerRef.current);
    presetOrderTimerRef.current = window.setTimeout(flushPresetOrder, PRESET_ORDER_WRITE_MS);
  };

  // Sections of the Saved searches library (searchSections.ts). Each edit is a
  // settings write, built from storeRef so quick successive edits stack.
  const searchSections = useMemo(() => readSearchSections(store.settings), [store.settings]);
  const editSections = (fn: (settings: Store['settings']) => Store['settings']) => {
    const current = storeRef.current;
    void updateStore({ ...current, settings: fn(current.settings) });
  };
  const addSection = (name: string): string => {
    const current = storeRef.current;
    const { settings, id } = addSearchSection(current.settings, name);
    void updateStore({ ...current, settings });
    return id;
  };
  // Several renames in one write: dropping the "8.5 " numbers from names.
  const renameManyPresets = (names: Record<string, string>) => {
    const current = storeRef.current;
    const now = Date.now();
    const savedSearches = { ...current.savedSearches };
    for (const [id, name] of Object.entries(names)) {
      const s = savedSearches[id];
      if (s && name.trim() && name !== s.name) savedSearches[id] = { ...s, name: name.trim(), updatedAt: now };
    }
    void updateStore({ ...current, savedSearches });
  };

  // What uses each search and how many it matches — only worked out while the
  // library is open, since that is the only screen that shows them.
  const searchUsageMap = useMemo(() => {
    const map = new Map<string, SearchUsage[]>();
    if (!showLibrary) return map;
    const src = {
      savedSearches: store.savedSearches,
      automations: readAutomations(store),
      ratioTiles,
      campaigns,
    };
    for (const id of Object.keys(store.savedSearches)) map.set(id, searchUsage(id, src));
    return map;
  // eslint-disable-next-line react-hooks/exhaustive-deps -- recomputed when the store, tiles or campaigns change
  }, [showLibrary, store, ratioTiles, campaigns]);
  const searchCounts = useMemo(() => {
    const map = new Map<string, number>();
    if (!showLibrary) return map;
    const ctx = { ...queryCtx, now: Date.now() };
    for (const s of Object.values(store.savedSearches)) {
      map.set(s.id, filterByQuery(contactsInScope(conversations, s.archiveScope), normalizeQuery(s.query), ctx).length);
    }
    return map;
  // eslint-disable-next-line react-hooks/exhaustive-deps -- queryCtx is rebuilt from store each render
  }, [showLibrary, store, conversations]);

  // --- Tags ---
  const tags = Object.values(store.tags);

  const addTag = async () => {
    const name = newTagName.trim();
    if (!name) return;
    const ts = Date.now();
    const tag: Tag = {
      id: ts.toString(),
      name,
      color: newTagColor,
      ...(newTagGroup ? { groupId: newTagGroup } : {}),
      createdAt: ts,
      updatedAt: ts,
    };
    const next = { ...store, tags: { ...store.tags, [tag.id]: tag } };
    await updateStore(next);
    setNewTagName('');
  };

  const deleteTag = async (tagId: string) => {
    const nextTags = { ...store.tags };
    delete nextTags[tagId];
    const nextConvs = { ...store.conversations };
    const ts = Date.now();
    for (const id in nextConvs) {
      nextConvs[id] = removeTagsFrom(nextConvs[id], [tagId], ts);
    }
    await updateStore({ ...store, tags: nextTags, conversations: nextConvs });
  };

  // Every one of these stamps updatedAt (via touchDef). That stamp is what
  // carries the edit to the user's other machines — see Tag.updatedAt in
  // storage.ts and the merge in drive.ts.
  const renameTag = async (tagId: string, name: string) => {
    const tag = store.tags[tagId];
    const trimmed = name.trim();
    if (!tag || !trimmed || trimmed === tag.name) return;
    await updateStore({ ...store, tags: { ...store.tags, [tagId]: touchDef({ ...tag, name: trimmed }) } });
  };

  // Change a tag's color.
  const recolorTag = async (tagId: string, color: string) => {
    const tag = store.tags[tagId];
    if (!tag || color === tag.color) return;
    await updateStore({ ...store, tags: { ...store.tags, [tagId]: touchDef({ ...tag, color }) } });
  };

  // Move a tag into a group (or out of one when groupId is '').
  const setTagGroup = async (tagId: string, groupId: string) => {
    const tag = store.tags[tagId];
    if (!tag) return;
    const nextTag: Tag = { ...tag };
    if (groupId) nextTag.groupId = groupId;
    else delete nextTag.groupId;
    await updateStore({ ...store, tags: { ...store.tags, [tagId]: touchDef(nextTag) } });
  };

  // Keep a tag out of Messenger's conversation rows without deleting it. The
  // tag stays fully usable in the CRM panel, the dashboard and search.
  const setTagHidden = async (tagId: string, hidden: boolean) => {
    const tag = store.tags[tagId];
    if (!tag || !!tag.hideInSidebar === hidden) return;
    const nextTag: Tag = { ...tag };
    if (hidden) nextTag.hideInSidebar = true;
    else delete nextTag.hideInSidebar;
    await updateStore({ ...store, tags: { ...store.tags, [tagId]: touchDef(nextTag) } });
  };

  // Persist a new relative order for every tag in one group (or the
  // ungrouped bucket) after a drag-and-drop reorder in the Tags panel.
  // `orderedIds` is the group's FULL tag list in its new order, and every one
  // of those tags is rewritten with its index — not just the tag that moved.
  // A group nobody has reordered yet has no explicit order on any of its
  // tags (see Tag.order), so giving only the dropped tag one would leave it
  // sorting against untouched siblings by creation time, which is not the
  // position it was just dropped at. Writing the whole list makes the group
  // explicitly and stably ordered from this point on.
  const reorderTags = async (orderedIds: string[]) => {
    const nextTags = { ...store.tags };
    let changed = false;
    orderedIds.forEach((id, index) => {
      const t = nextTags[id];
      if (t && t.order !== index) { nextTags[id] = touchDef({ ...t, order: index }); changed = true; }
    });
    if (!changed) return;
    await updateStore({ ...store, tags: nextTags });
  };

  // --- Tag groups ---
  const tagGroups = Object.values(store.tagGroups).sort((a, b) => a.order - b.order || a.createdAt - b.createdAt);

  const addTagGroup = async () => {
    const name = newGroupName.trim();
    if (!name) return;
    const ts = Date.now();
    const id = `grp_${ts.toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const group: TagGroup = { id, name, color: newGroupColor, order: tagGroups.length, createdAt: ts, updatedAt: ts };
    await updateStore({ ...store, tagGroups: { ...store.tagGroups, [id]: group } });
    setNewGroupName('');
  };

  const renameTagGroup = async (groupId: string, name: string) => {
    const g = store.tagGroups[groupId];
    if (!g || !name.trim() || name.trim() === g.name) return;
    await updateStore({ ...store, tagGroups: { ...store.tagGroups, [groupId]: touchDef({ ...g, name: name.trim() }) } });
  };

  // The group's accent: its header dot, and the colour of its funnel bar and
  // dropdown label on contacts. The tags inside keep their own colours.
  const recolorTagGroup = async (groupId: string, color: string) => {
    const g = store.tagGroups[groupId];
    if (!g || color === g.color) return;
    await updateStore({ ...store, tagGroups: { ...store.tagGroups, [groupId]: touchDef({ ...g, color }) } });
  };

  // Turn funnel mode on or off for a group. Purely a change of reading — no
  // tag is added, removed or reordered, so a group switched on and straight
  // back off is exactly where it started, and a contact holding two of its
  // tags keeps holding both until someone picks a stage (see funnel.ts).
  //
  // Same for single choice, with one difference: once it's on, the NEXT tag
  // added to a contact from this group clears the group's others (mutations.ts).
  // Contacts already holding several keep them until then.
  const setTagGroupMode = async (groupId: string, mode: TagGroupMode) => {
    const g = store.tagGroups[groupId];
    if (!g || tagGroupMode(g) === mode) return;
    const nextGroup: TagGroup = { ...g };
    delete nextGroup.funnel;
    delete nextGroup.singleChoice;
    if (mode === 'funnel') nextGroup.funnel = true;
    if (mode === 'single') nextGroup.singleChoice = true;
    await updateStore({ ...store, tagGroups: { ...store.tagGroups, [groupId]: touchDef(nextGroup) } });
  };

  // "One tag from this group only". Like the funnel switch, a change of reading
  // only: contacts already holding several stages keep them until a stage is
  // next picked.
  const setTagGroupFunnelExclusive = async (groupId: string, exclusive: boolean) => {
    const g = store.tagGroups[groupId];
    if (!g || !!g.funnelExclusive === exclusive) return;
    const nextGroup: TagGroup = { ...g };
    if (exclusive) nextGroup.funnelExclusive = true;
    else delete nextGroup.funnelExclusive;
    await updateStore({ ...store, tagGroups: { ...store.tagGroups, [groupId]: touchDef(nextGroup) } });
  };

  // "Only show the furthest tag in this group". Display only (tagGrouping.ts
  // collapseToFurthestStage), read at render time — no per-contact writes.
  const setTagGroupFunnelFurthestOnly = async (groupId: string, on: boolean) => {
    const g = store.tagGroups[groupId];
    if (!g || !!g.funnelFurthestOnly === on) return;
    const nextGroup: TagGroup = { ...g };
    if (on) nextGroup.funnelFurthestOnly = true;
    else delete nextGroup.funnelFurthestOnly;
    await updateStore({ ...store, tagGroups: { ...store.tagGroups, [groupId]: touchDef(nextGroup) } });
  };

  // "Hidden by default on profile cards". Read at render time (funnel.ts
  // isFunnelHiddenFor), so it reaches every contact without a manual
  // hide/unhide at once — no per-contact writes.
  const setTagGroupFunnelHiddenByDefault = async (groupId: string, hidden: boolean) => {
    const g = store.tagGroups[groupId];
    if (!g || !!g.funnelHiddenByDefault === hidden) return;
    const nextGroup: TagGroup = { ...g };
    if (hidden) nextGroup.funnelHiddenByDefault = true;
    else delete nextGroup.funnelHiddenByDefault;
    await updateStore({ ...store, tagGroups: { ...store.tagGroups, [groupId]: touchDef(nextGroup) } });
  };

  // Deleting a group leaves its tags intact but ungrouped.
  const deleteTagGroup = async (groupId: string) => {
    const ts = Date.now();
    const nextGroups = { ...store.tagGroups };
    delete nextGroups[groupId];
    const nextTags = { ...store.tags };
    for (const id in nextTags) {
      if (nextTags[id].groupId === groupId) {
        const t = { ...nextTags[id] };
        delete t.groupId;
        // Stamped, or the ungrouping wouldn't survive a merge against a machine
        // that still has the tag inside the group.
        nextTags[id] = touchDef(t, ts);
      }
    }
    await updateStore({ ...store, tagGroups: nextGroups, tags: nextTags });
  };

  // --- Custom fields ---
  const fieldDefs = Object.values(store.fieldDefs).sort((a, b) => a.order - b.order || a.createdAt - b.createdAt);

  const addField = async (name: string, type: CustomFieldType, options: string[], showInPanel: boolean) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    const ts = Date.now();
    const id = `fld_${ts.toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const def: CustomFieldDef = {
      id,
      name: trimmed,
      type,
      ...(type === 'select' ? { options } : {}),
      order: fieldDefs.length,
      ...(showInPanel ? { showInPanel: true } : {}),
      createdAt: ts,
      updatedAt: ts,
    };
    await updateStore({ ...store, fieldDefs: { ...store.fieldDefs, [id]: def } });
  };

  // Show/hide a field in the in-page CRM panel. The updatedAt stamp is what
  // carries the toggle to the user's other machines.
  const setFieldInPanel = async (fieldId: string, showInPanel: boolean) => {
    const def = store.fieldDefs[fieldId];
    if (!def) return;
    const next = { ...def };
    if (showInPanel) next.showInPanel = true;
    else delete next.showInPanel;
    await updateStore({ ...store, fieldDefs: { ...store.fieldDefs, [fieldId]: touchDef(next) } });
  };

  const deleteField = async (fieldId: string) => {
    const nextDefs = { ...store.fieldDefs };
    delete nextDefs[fieldId];
    // Drop the stored value from every contact so we don't leave orphans.
    const nextConvs = { ...store.conversations };
    for (const id in nextConvs) {
      const cf = nextConvs[id].customFields;
      if (cf && fieldId in cf) {
        const nextCf = { ...cf };
        delete nextCf[fieldId];
        nextConvs[id] = { ...nextConvs[id], customFields: nextCf };
      }
    }
    await updateStore({ ...store, fieldDefs: nextDefs, conversations: nextConvs });
  };

  // Follow-up tasks. Typed mutations, never whole-store writes: ticking two
  // checkboxes in quick succession is exactly the overlapping-writes case
  // mutateStore exists for. The task object is built HERE, id included, so the
  // optimistic preview and the background's result name the same task.
  const taskHandlers: TaskHandlers = {
    onAddTask: (conversationId, input) => {
      const task = newTask(input);
      if (task) void mutateStore([{ op: 'addTask', conversationId, task }]);
    },
    onUpdateTask: (conversationId, taskId, patch) => {
      void mutateStore([{ op: 'updateTask', conversationId, taskId, patch }]);
    },
    onDeleteTask: (conversationId, taskId) => {
      void mutateStore([{ op: 'deleteTask', conversationId, taskId }]);
    },
  };

  // "View matching contacts" on Follow-ups: exactly those people, with whatever
  // was narrowing the list set aside so none of them is hidden.
  const viewContactsFromTasks = (ids: string[], what: string) => {
    setSearch('');
    setFilterTags([]);
    setDateFilter('all');
    clearPreset();
    setArchiveScope('all');
    setReplay(null);
    setShowBuilder(false);
    setSelectedConv(null);
    setFiltersClosed(false);
    setListScrolled(false);
    setOnlyContacts({ ids: new Set(ids), what: `Follow-ups: ${what}`, key: Date.now() });
    setPage(0);
    go('contacts');
  };

  // "N sent" on a campaign card: exactly the people it reached, all selected,
  // so a bulk tag / message / funnel move is one step away.
  const showSentInContacts = (ids: string[], what: string) => {
    viewContactsFromTasks(ids, what);
    setOnlyContacts({ ids: new Set(ids), what, key: Date.now(), select: true });
  };

  // A contact card on the Conversation flows page: open them in Contacts.
  const openContactById = (id: string) => {
    const conv = store.conversations[id];
    if (!conv) return;
    setSelectedConv(conv);
    go('contacts');
  };

  // --- Where you are, in the URL ---
  //
  // The page and sub-view are restored straight from the hash (see the route
  // state above). The saved search and open contact need the store, so they
  // wait here until a load holds them — the cached first paint if it does, the
  // real load otherwise — and are dropped once the real load doesn't (deleted,
  // or another workspace).
  const pendingUrlRef = useRef<{ search?: string; contact?: string }>({
    search: initialUrl?.search, contact: initialUrl?.contact,
  });
  const [, bumpUrl] = useState(0);
  /** Show the saved search and contact a hash names (back/forward, or the first load). */
  const applyUrlItems = (want: { search?: string; contact?: string }, final: boolean) => {
    const pending: { search?: string; contact?: string } = {};
    if (want.search !== undefined) {
      const preset = store.savedSearches[want.search];
      if (preset) { if (activePresetId !== preset.id) applyPreset(preset, { openBuilder: false }); }
      else if (!final) pending.search = want.search;
    }
    if (want.contact !== undefined) {
      const conv = store.conversations[want.contact];
      if (conv) setSelectedConv(conv);
      else if (!final) pending.contact = want.contact;
    }
    const was = pendingUrlRef.current;
    pendingUrlRef.current = pending;
    // A ref, so nothing re-renders by itself: without this, the hash written
    // below would keep naming a search or contact that was just dropped.
    if (was.search !== pending.search || was.contact !== pending.contact) bumpUrl((n) => n + 1);
  };
  useEffect(() => {
    const want = pendingUrlRef.current;
    if (want.search === undefined && want.contact === undefined) return;
    if (loading) return;
    applyUrlItems(want, realStoreLoadedRef.current);
  }); // every render: cheap, and it must see the store the moment it lands

  // Write where we are back to the hash. A new page or sub-view is a history
  // entry, so Back works; a search or contact change replaces the entry.
  const urlHash = formatHash({
    route,
    view: route === 'campaigns' ? campaignView : route === 'tags' ? schemaView : undefined,
    // Still waiting to restore: keep what the URL asked for, so a reload
    // before the store arrives doesn't lose it.
    search: activePresetId ?? pendingUrlRef.current.search,
    contact: selectedConv?.id ?? pendingUrlRef.current.contact,
  });
  useEffect(() => {
    const cur = window.location.hash;
    if (cur === urlHash) return;
    const first = parseHash(cur) === null;
    if (!first && isPageChange(cur, urlHash)) window.history.pushState(null, '', urlHash);
    else window.history.replaceState(null, '', urlHash);
  }, [urlHash]);

  // Back / forward, or a hash typed into the address bar.
  const onUrlRef = useRef<() => void>(() => {});
  onUrlRef.current = () => {
    const s = parseHash(window.location.hash);
    if (!s) return;
    setRoute(s.route);
    const cv = campaignViewOf(s);
    if (cv) setCampaignView(cv);
    const sv = schemaViewOf(s);
    if (sv) setSchemaView(sv);
    if (s.route !== 'contacts') return;
    if (!s.search && activePresetId) clearPreset();
    if (!s.contact && selectedConv) setSelectedConv(null);
    applyUrlItems({ search: s.search, contact: s.contact }, realStoreLoadedRef.current);
  };
  useEffect(() => {
    const on = () => onUrlRef.current();
    window.addEventListener('popstate', on);
    return () => window.removeEventListener('popstate', on);
  }, []);

  const messageFromTasks =(ids: string[], what: string) => {
    setComposeSeed({
      threadIds: ids,
      origin: { title: 'Selected in Follow-ups', criteria: [`Follow-ups: ${what}`], matched: ids.length },
    });
    go('campaigns', 'compose');
  };

  const openChatsFromTasks = (convs: Conversation[]) => {
    const toOpen = convs.filter((c) => c.chatUrl);
    toOpen.forEach((c) => window.open(c.chatUrl, '_blank'));
    if (toOpen.length > 0) void markOpened(toOpen.map((c) => c.id));
  };

  // Set (or clear, when value is '') a custom field value on a contact.
  const setCustomField = async (conv: Conversation, fieldId: string, value: string) => {
    const nextCf = { ...(conv.customFields || {}) };
    if (value === '') delete nextCf[fieldId];
    else nextCf[fieldId] = value;
    const updated = { ...conv, customFields: nextCf, updatedAt: Date.now() };
    const next = { ...store, conversations: { ...store.conversations, [conv.id]: updated } };
    await updateStore(next);
    if (selectedConv?.id === conv.id) setSelectedConv(updated);
  };

  // The open contact as it is NOW. `selectedConv` is the snapshot taken when it
  // was clicked: an edit built from it would write that old copy back, dropping
  // whatever has been added since (a follow-up or tag from the Messenger panel).
  const openConv = selectedConv ? store.conversations[selectedConv.id] ?? selectedConv : null;

  // One contact's full profile, wired up. Contacts shows it beside the list;
  // Follow-ups in its side panel.
  const renderContactDetail = (conv: Conversation, onClose: () => void) => (
    <ConvDetail
      conv={conv}
      store={store}
      tags={tags}
      fieldDefs={fieldDefs}
      grouped={tagsGrouped}
      taskHandlers={taskHandlers}
      quickActions={{
        actions: bulkPresets,
        armedId: detailAction?.convId === conv.id ? detailAction.armedId : null,
        running: detailAction?.convId === conv.id && detailAction.running,
        result: detailAction?.convId === conv.id ? detailAction.result : null,
        onAction: (p) => {
          const armed = detailAction?.convId === conv.id && detailAction.armedId === p.id;
          if (needsConfirm(p) && !armed) {
            setDetailAction({ convId: conv.id, armedId: p.id, running: false, result: null });
            return;
          }
          void handleDetailPreset(conv.id, p);
        },
        onCancel: () => setDetailAction(null),
      }}
      mutate={mutateStore}
      onSetFunnelHidden={(groupId, hidden) => void mutateStore([{ op: 'setFunnelHidden', conversationId: conv.id, groupId, hidden }])}
      onRemoveFromFunnel={(groupId) => void mutateStore(removeFromFunnelEdits(conv, groupId, store.tags, store.tagGroups))}
      onCreateTag={(name, tagColor) => {
        const ts = Date.now();
        const tag: Tag = { id: ts.toString(36) + Math.random().toString(36).slice(2, 8), name, color: tagColor, createdAt: ts, updatedAt: ts };
        void mutateStore([{ op: 'createTag', tag, attachTo: conv.id }]);
      }}
      onMoved={(id) => {
        pendingEditsRef.current.delete(id);
        setSelectedConv(null);
        void refresh(true);
      }}
      deleteConfirm={deleteConfirm}
      deleteConfirm2={deleteConfirm2}
      onClose={onClose}
      onDelete={() => deleteConversation(conv.id)}
      onArchive={() => toggleArchive(conv)}
      onOpen={() => markOpened([conv.id])}
      onRemoveTag={(tagId) => removeTagFromConv(conv, tagId)}
      onAddTag={(tagId) => addTagToConv(conv, tagId)}
      onSetChoice={(groupId, tagId) => setChoiceOnConv(conv, groupId, tagId)}
      onSetStage={(view, index) => setConvStage(conv, view, index)}
      onSetCustomField={(fieldId, value) => setCustomField(conv, fieldId, value)}
      onRename={(name) => renameConversation(conv, name)}
      onSetProfileUrl={(raw) => setContactProfileUrl(conv, raw)}
      onStartDelete={() => { setDeleteConfirm(conv.id); setDeleteConfirm2(false); }}
      onConfirmDelete1={() => setDeleteConfirm2(true)}
      onCancelDelete={() => { setDeleteConfirm(null); setDeleteConfirm2(false); }}
    />
  );

  // --- Stats ---
  const totalConvs = conversations.length;
  const totalTagged = conversations.filter((c) => c.tags.length > 0).length;
  const totalTags = tags.length;
  const recentConvs = conversations.filter(
    (c) => Date.now() - (lastActivityAt(c, store.history?.[c.id]) || 0) < 7 * 24 * 60 * 60 * 1000
  ).length;
  const taskCounts = countOpenTasks(store);

  if (loading || signedIn === null) {
    return (
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100vh', fontFamily: 'system-ui, sans-serif', color: color.text.secondary }}>
        Loading...
      </div>
    );
  }

  // Locked: the sign-in prompt is the entire dashboard. Nothing else is
  // rendered — not the contact list, not export, not settings — because none of
  // it can read or write without an account.
  if (!signedIn) return <SignInGate onRecheck={refreshSignedIn} />;

  // The three places you work. Settings is not one of them — it's config you
  // visit and leave, so it's pinned to the foot of the rail instead of sitting
  // in the list as a fourth peer.
  const NAV: NavItem<Route>[] = [
    { id: 'dashboard', label: 'Dashboard', icon: ICON_DASHBOARD, count: dashboardTiles.length },
    { id: 'contacts', label: 'Contacts', icon: ICON_CONTACTS, count: totalConvs },
    { id: 'tasks', label: 'Follow-ups', icon: ICON_TASKS, count: taskCounts.open || undefined },
    { id: 'campaigns', label: 'Campaigns', icon: ICON_CAMPAIGNS, count: campaigns.length },
    { id: 'automations', label: 'Actions', icon: ICON_AUTOMATIONS, count: readActions(store).length || undefined },
    { id: 'tags', label: 'Tags & fields', icon: ICON_TAGS, count: totalTags + fieldDefs.length },
  ];

  // Beta features get their own labelled group, below the finished ones, and
  // only while beta features are switched on (Settings → Behavior).
  const BETA_NAV: NavGroup<Route>[] = betaOn ? [{
    label: 'Beta',
    items: [
      { id: 'tracker', label: 'Conversation flows', icon: ICON_FLOWS, count: readTrackers(store).length || undefined },
      { id: 'birthdays', label: 'Birthdays', icon: ICON_BIRTHDAYS },
    ],
  }] : [];

  const FOOTER_NAV: NavItem<Route>[] = [
    { id: 'settings', label: 'Settings', icon: ICON_SETTINGS },
  ];

  const ROUTE_TITLE: Record<Route, string> = {
    dashboard: 'Dashboard',
    contacts: 'Contacts',
    tasks: 'Follow-ups',
    campaigns: 'Campaigns',
    automations: 'Actions',
    tags: 'Tags & fields',
    settings: 'Settings',
    tracker: 'Conversation flows',
    birthdays: 'Birthdays',
  };

  // The counts that used to occupy four stat tiles above the workspace. They
  // were read once and then cost ~90px of vertical space on every visit.
  // Drives the bell badge. Kept next to the drawer's own reading of the same
  // state (holdOf) so the count and the contents can't disagree.
  const holdReason = holdOf(machines);

  const contactsMeta = route === 'contacts' && (
    <>
      <Text size="small" tone="muted">
        {filtered.length === totalConvs
          ? `${totalConvs} contacts`
          : `${filtered.length} of ${totalConvs} contacts`}
      </Text>
      <Text size="small" tone="muted">{totalTagged} tagged</Text>
      <Text size="small" tone="muted">{recentConvs} active this week</Text>
      {archived.length > 0 && <Text size="small" tone="muted">{archived.length} archived</Text>}
    </>
  );

  return (
    <SearchSectionsContext.Provider value={searchSections}>
    <AppShell<Route>
      nav={NAV}
      navGroups={BETA_NAV}
      footerNav={FOOTER_NAV}
      navExtra={{ campaigns: <QueuePreview campaigns={campaigns} queue={queue} onOpen={() => go('campaigns', 'active')} /> }}
      activeId={route}
      onNavigate={(id) => go(id)}
      railCollapsed={railCollapsed}
      onToggleRail={() => setRailCollapsed((v) => !v)}
      title={ROUTE_TITLE[route]}
      meta={contactsMeta || undefined}
      actions={<><WorkspaceSwitcher /><Text size="small" tone="muted">v{chrome.runtime.getManifest().version}</Text></>}
      contentScroll={route !== 'contacts' && route !== 'tasks' && route !== 'tracker'}
      drawerOpen={drawerOpen}
      onDrawerOpenChange={setDrawerOpen}
      notificationCount={unseenFailures.length + (holdReason ? 1 : 0)}
      notifications={
        <NotificationsDrawer
          failures={unseenFailures}
          machines={machines}
          queue={queue}
          campaigns={campaigns}
          onDismissFailures={dismissFailures}
          onClearFailure={clearFailure}
          onReview={() => go('campaigns', 'past')}
          onOpenFailure={openFailure}
          onViewQueue={() => go('campaigns', 'active')}
        />
      }
    >
      <SavingPill active={savesInFlight > 0} />
      {savesInFlight === 0 && <StoreSyncPill state={storeSync} onDismiss={() => setStoreSync('idle')} />}
      <WorkspaceNoticeBanner />
      {/* Contacts owns the full viewport and scrolls its two columns
          independently. Every other route is a document, so it keeps the
          centred, page-scrolling wrapper. */}
      {route === 'contacts' ? (
        <div style={{ display: 'flex', height: '100%', minHeight: 0, position: 'relative' }}>

          {/* ---- List column ---------------------------------------------
              A flex column, not a sticky block: the controls and the pager
              stay put while only the rows scroll. Previously the whole list
              scrolled the *page*, which dragged the filters out of reach and
              fought the sticky detail pane for the same gesture. */}
          <div
            style={{
              width: listWidth,
              flex: '0 0 auto',
              display: 'flex',
              flexDirection: 'column',
              minHeight: 0,
              background: color.surface.raised,
              borderRight: `1px solid ${color.border.subtle}`,
            }}
          >
            {/* The header keeps the search box and nothing else once the list
                is scrolled or the filters are closed manually: they're set
                once and then read many times, so holding ~150px of them open
                costs three or four contacts on every screen. The toggle
                button below is always present so filters are reachable
                without scrolling to the top. */}
            <div ref={listHeaderRef} style={{ flex: '0 0 auto', padding: space.md, borderBottom: `1px solid ${color.border.subtle}`, display: 'flex', flexDirection: 'column', gap: space.sm }}>
              <div style={{ display: 'flex', gap: space.xs, alignItems: 'center' }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <FormField label="Search contacts" hideLabel>
                    {(p) => (
                      <Input
                        {...p}
                        type="search"
                        placeholder="Search contacts…"
                        value={search}
                        onChange={(e) => setSearch(e.target.value)}
                      />
                    )}
                  </FormField>
                </div>
                {/* Always present — this is the only manual control for
                    showing/hiding filters, so it can't be conditionally
                    hidden along with the thing it toggles. */}
                <Button
                  size="sm"
                  variant={activeFilterCount > 0 ? 'primary' : 'secondary'}
                  aria-expanded={filtersVisible}
                  onClick={toggleFilters}
                  title={filtersVisible ? 'Hide filters and sorting' : 'Show filters and sorting'}
                >
                  {filtersVisible ? '▾' : '▸'} Filters{activeFilterCount > 0 ? ` · ${activeFilterCount}` : ''}
                </Button>
              </div>

              {filtersVisible && (
              <>
              <div style={{ display: 'flex', gap: space.sm }}>
                <FormField label="Archived" hideLabel>
                  {(p) => (
                    <Select {...p} value={archiveScope} onChange={(e) => setArchiveScope(e.target.value as ArchiveScope)}>
                      <option value="active">Active only</option>
                      <option value="archived">Archived only</option>
                      <option value="all">Active + archived</option>
                    </Select>
                  )}
                </FormField>
                <FormField label="Time range" hideLabel>
                  {(p) => (
                    <Select {...p} value={dateFilter} onChange={(e) => setDateFilter(e.target.value as DateFilter)}>
                      <option value="all">Any time</option>
                      <option value="today">Last 24h</option>
                      <option value="week">Last 7 days</option>
                      <option value="month">Last 30 days</option>
                    </Select>
                  )}
                </FormField>
              </div>

              <div style={{ display: 'flex', gap: space.xs, alignItems: 'center' }}>
                <FormField label="Sort by" hideLabel>
                  {(p) => (
                    <Select {...p} value={sortBy} onChange={(e) => setSortBy(e.target.value as SortBy)}>
                      {Object.entries(SORT_LABELS).map(([value, text]) => <option key={value} value={value}>{text}</option>)}
                    </Select>
                  )}
                </FormField>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => setSortDir(sortDir === 'asc' ? 'desc' : 'asc')}
                  aria-label={`Sort ${sortDir === 'asc' ? 'ascending' : 'descending'}. Activate to reverse.`}
                  title={sortDir === 'asc' ? 'Ascending' : 'Descending'}
                >
                  {sortBy === 'name' ? (sortDir === 'asc' ? 'A→Z' : 'Z→A') : (sortDir === 'asc' ? '↑' : '↓')}
                </Button>
              </div>

              {/* Advanced search moved out of the page flow. It needs more room
                  than this column, so it opens as a sheet over the workspace
                  instead of permanently displacing it. */}
              {/* Saved searches are picked right here, without opening
                  Advanced search; the dropdown also names the one in use. */}
              <div style={{ display: 'flex', alignItems: 'center', gap: space.sm, minWidth: 0 }}>
                <Button
                  size="sm"
                  variant={showBuilder || !isQueryEmpty(query) ? 'primary' : 'secondary'}
                  aria-expanded={showBuilder}
                  onClick={() => { setShowBuilder(!showBuilder); setShowLibrary(false); }}
                  style={{ flexShrink: 0 }}
                >
                  Advanced search{!isQueryEmpty(query) && ' · on'}
                </Button>
                <SavedSearchPicker
                  savedSearches={store.savedSearches}
                  activeId={activePresetId && store.savedSearches[activePresetId] ? activePresetId : null}
                  dirty={presetDirty}
                  onApply={(p) => applyPreset(p, { openBuilder: false })}
                  onClear={clearPreset}
                  onManage={() => { setShowLibrary(true); setShowBuilder(false); }}
                  ctx={queryCtx}
                  style={{ flex: 1 }}
                />
                {presetDirty && activePresetId && store.savedSearches[activePresetId] && (
                  <Button
                    size="sm"
                    variant="link"
                    onClick={() => void updateActivePreset()}
                    title={`Save the current filters and sort into “${store.savedSearches[activePresetId].name}”`}
                    style={{ flexShrink: 0 }}
                  >
                    Update
                  </Button>
                )}
                {!isQueryEmpty(query) && (
                  <Button size="sm" variant="link" onClick={clearPreset} style={{ flexShrink: 0 }}>Clear</Button>
                )}
              </div>

              {!isQueryEmpty(query) && !showBuilder && (
                <Text size="micro" tone="muted" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {describeQuery(query, queryCtx)}
                </Text>
              )}

              <PinnedSearchChips
                savedSearches={store.savedSearches}
                activeId={activePresetId}
                onApply={applyPreset}
                onClear={clearPreset}
                ctx={queryCtx}
              />

              </>
              )}
            </div>

            {/* Only this scrolls. */}
            <div
              ref={listScrollRef}
              onScroll={onListScroll}
              style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: space.md }}
            >
              {exportError && (
                <div style={{ marginBottom: space.md }}>
                  <Banner tone="danger" live>{exportError}</Banner>
                </div>
              )}
              <TagFilter
                tags={tags}
                tagGroups={store.tagGroups}
                usage={tagUsage}
                active={filterTags}
                mode={filterTagMode}
                onChangeMode={setFilterTagMode}
                grouped={tagsGrouped}
                onToggleGrouped={() => setTagsGrouped((v) => !v)}
                onChange={setFilterTags}
              />

              {onlyContacts && (
                <div style={{ marginBottom: space.md }}>
                  <Banner tone="info" live>
                    Showing {filtered.length} of {onlyContacts.ids.size} contact{onlyContacts.ids.size === 1 ? '' : 's'} from {onlyContacts.what}.{' '}
                    <Button size="sm" variant="link" onClick={() => go('tasks')}>Back to Follow-ups</Button>{' '}
                    <Button size="sm" variant="link" onClick={() => { setOnlyContacts(null); setArchiveScope('active'); }}>Show all contacts</Button>
                  </Banner>
                </div>
              )}

              {replay?.key === selectionResetKey && (
                <div style={{ marginBottom: space.md }}>
                  <Banner tone={replay.changed ? 'warning' : 'info'} live>
                    Showing the criteria from “{replay.name}”: {filtered.length} contact{filtered.length === 1 ? '' : 's'} match
                    {filtered.length === 1 ? 'es' : ''} now, which may not be who it went to.
                    {replay.changed && ' A tag, field or saved search it used has since been renamed, changed or deleted, so compare with the criteria on the campaign.'}
                    {' '}
                    <Button size="sm" variant="link" onClick={() => setReplay(null)}>Dismiss</Button>
                  </Banner>
                </div>
              )}

              {/* Read-status check — outside the bulk bar, because a scan
                  outlives the selection that started it. */}
              <ReadScanPanel
                scan={readScan}
                error={readScanError}
                onCancel={handleCancelReadScan}
                onDismiss={handleDismissReadScan}
              />

              {/* Selection row: one fixed-height row above the list. The bulk
                  actions live in the right-hand pane (see "Bulk pane" below):
                  a bar that appeared above the list on the first tick pushed
                  every contact down under the pointer, and a single row was
                  too narrow for them. Sticky, so it stays in reach. */}
              {filtered.length > 0 && (
                <div
                  onClick={handleSelectionBanner}
                  title={selectedIds.size > 0 ? 'Click to clear the selection' : undefined}
                  style={{
                    position: 'sticky', top: 0, zIndex: layer.sticky, display: 'flex', alignItems: 'center', gap: 8,
                    padding: '6px 10px', minHeight: 40, boxSizing: 'border-box', cursor: 'pointer', userSelect: 'none',
                    background: selectedIds.size > 0 ? color.surface.selected : color.surface.sunken,
                    border: `1px solid ${selectedIds.size > 0 ? '#b3d9f2' : 'transparent'}`, borderRadius: 6, marginBottom: 6, fontSize: 12,
                  }}
                >
                  <input
                    type="checkbox"
                    aria-label={selectedIds.size > 0 ? 'Clear selection' : pageCount > 1 ? 'Select this page' : 'Select all'}
                    ref={(el) => {
                      if (el) el.indeterminate = pageSelectedCount > 0 && pageSelectedCount < pageIds.length;
                    }}
                    checked={pageIds.length > 0 && pageSelectedCount === pageIds.length}
                    // The banner's click does the work; this only stops the
                    // browser toggling the box on its own in between.
                    onChange={() => {}}
                    style={{ cursor: 'pointer' }}
                  />
                  {selectedIds.size > 0 ? (
                    <span style={{ flex: 1, fontWeight: 600, color: color.accent.base, minWidth: 0 }}>
                      {selectedIds.size} selected
                      {offPageSelected > 0 && <span style={{ fontWeight: 500, color: color.text.secondary }}> · {offPageSelected} on other pages</span>}
                    </span>
                  ) : (
                    <label style={{ flex: 1, cursor: 'pointer', fontWeight: 500, color: color.text.secondary }}>
                      {pageCount > 1 ? `Select this page (${pageIds.length})` : 'Select all'}
                    </label>
                  )}
                  {pageCount > 1 && selectedIds.size < filtered.length && (
                    <button
                      onClick={(e) => { e.stopPropagation(); handleSelectAllMatching(); }}
                      title="Select every contact matching the current filters, across all pages"
                      style={{ background: 'none', border: 'none', color: color.accent.base, fontSize: 11, fontWeight: 600, cursor: 'pointer', textDecoration: 'underline', padding: 0, whiteSpace: 'nowrap' }}
                    >
                      Select all {filtered.length}
                    </button>
                  )}
                  {selectedIds.size > 0 && (
                    <button
                      onClick={(e) => { e.stopPropagation(); clearBulkSelection(); }}
                      style={{ background: 'none', color: color.text.secondary, border: 'none', fontSize: 12, fontWeight: 600, cursor: 'pointer', textDecoration: 'underline', padding: 0 }}
                    >
                      Clear
                    </button>
                  )}
                </div>
              )}

              {/* List header with count + CSV export of the current view */}
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: space.sm, marginBottom: space.sm, paddingBottom: space.sm, borderBottom: `1px solid ${color.border.subtle}` }}>
                <Text size="small" tone="muted" weight="medium">
                  {filtered.length === 0
                    ? '0 contacts'
                    : pageCount > 1
                      ? `${pageStart + 1}–${pageEnd} of ${filtered.length}`
                      : `${filtered.length} ${filtered.length === 1 ? 'contact' : 'contacts'}`}
                </Text>
                <div style={{ display: 'flex', alignItems: 'center', gap: space.xs }}>
                  <label className="crm-sr-only" htmlFor="crm-page-size">Contacts per page</label>
                  <Select
                    id="crm-page-size"
                    value={pageSize}
                    onChange={(e) => setPageSize(Number(e.target.value))}
                    title="Contacts per page"
                    style={{ width: 'auto', minHeight: 28, fontSize: fontSize.micro, padding: '2px 6px' }}
                  >
                    {[10, 25, 50, 100, 250].map((n) => (
                      <option key={n} value={n}>{n} / page</option>
                    ))}
                    <option value={0}>All</option>
                  </Select>
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={exportFilteredCsv}
                    disabled={filtered.length === 0}
                    title="Export the contacts currently shown (matching your advanced search, plus the search box, tag, date and archive filters) as a CSV"
                  >
                    ⤓ CSV
                  </Button>
                </div>
              </div>

              {/* List. Real buttons in a listbox — these were <div onClick>,
                  so selecting a contact was impossible without a mouse. Arrow
                  keys move between rows; the bulk checkbox stays its own
                  control so it can be reached separately. */}
              {filtered.length === 0 ? (
                <EmptyState
                  title={conversations.length === 0 ? 'No contacts yet' : 'No contacts match these filters'}
                  hint={conversations.length === 0
                    ? 'Open Messenger and visit a chat — the CRM panel saves whoever you talk to. You can also import a CSV from Settings.'
                    : 'Try clearing the search box, the tag filter, or the time range.'}
                  action={conversations.length > 0 ? (
                    <Button size="sm" variant="secondary" onClick={() => { setSearch(''); setFilterTags([]); setDateFilter('all'); clearPreset(); }}>
                      Clear all filters
                    </Button>
                  ) : undefined}
                />
              ) : (
                <div
                  role="listbox"
                  aria-label="Contacts"
                  onKeyDown={onListKeyDown}
                  style={{ display: 'flex', flexDirection: 'column', gap: space.xs }}
                >
                  {paged.map((conv, i) => {
                    const isDetailSelected = selectedConv?.id === conv.id;
                    const isBulkSelected = selectedIds.has(conv.id);
                    return (
                      <div key={conv.id} style={{ display: 'flex', gap: space.xs, alignItems: 'stretch' }}>
                        <label
                          style={{ display: 'flex', alignItems: 'flex-start', paddingTop: 10, cursor: 'pointer' }}
                          title={`Select ${conv.participantName || 'contact'} for bulk actions`}
                        >
                          <span className="crm-sr-only">Select {conv.participantName || 'contact'}</span>
                          <input
                            type="checkbox"
                            checked={isBulkSelected}
                            onChange={() => handleToggleSelect(conv.id)}
                            style={{ cursor: 'pointer' }}
                          />
                        </label>
                        <Option
                          ref={(el) => { rowRefs.current[i] = el; }}
                          selected={isDetailSelected}
                          tabIndex={i === focusedRow ? 0 : -1}
                          onFocus={() => setRow(i)}
                          onClick={() => setSelectedConv(isDetailSelected ? null : conv)}
                          style={{ flex: 1, minWidth: 0, flexDirection: 'column', gap: 2 }}
                        >
                          <span style={{ display: 'flex', width: '100%', justifyContent: 'space-between', alignItems: 'baseline', gap: space.xs }}>
                            <Text size="small" weight="semibold" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {conv.participantName || 'Unknown'}
                            </Text>
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: space.xxs, flexShrink: 0 }}>
                              {/* Compact: a tick pair in the row, the full
                                  wording on hover and in the detail pane. A
                                  contact nobody has observed shows the muted
                                  dot rather than nothing, so "not checked yet"
                                  and "checked, not read" stay distinguishable. */}
                              <ReadStateChip conv={conv} compact />
                              {(() => {
                                const d = rowDate(conv, sortBy);
                                return (
                                  <Text size="micro" tone="muted" title={d.at ? `${d.label}: ${formatDateTime(d.at)}` : `${d.label}: never`}>
                                    {d.at ? formatRowDate(d.at) : (d.label === 'Last message' ? '' : 'never')}
                                  </Text>
                                );
                              })()}
                            </span>
                          </span>
                          <Text as="span" size="micro" tone="muted" style={{ display: 'block', width: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {conv.lastMessage || ''}
                          </Text>
                          {/* Chips are a preview, so tags marked "hide in
                              previews" are left out. They still count for the
                              tag filter, the sort options and the advanced
                              query — those read conv.tags, not this list. */}
                          {(() => {
                            const chips = previewTags(conv.tags, store.tags, store.tagGroups);
                            if (chips.length === 0) return null;
                            return (
                              <span style={{ display: 'flex', flexWrap: 'wrap', gap: space.xxs, marginTop: space.xxs }}>
                                {chips.map((tag) => (
                                  <Chip key={tag.id} label={tag.name} fill={tag.color} />
                                ))}
                              </span>
                            );
                          })()}
                        </Option>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Pager sits below the scroll area, so it never scrolls away. */}
            {pageCount > 1 && (
              <div style={{ flex: '0 0 auto', padding: `0 ${space.md}px ${space.md}px` }}>
                <Pager page={currentPage} pageCount={pageCount} onChange={setPage} itemLabel="Contacts" />
              </div>
            )}
          </div>

          <Resizer
            width={listWidth}
            onResize={setListWidth}
            onCommit={commitListWidth}
            min={LIST_MIN}
            max={LIST_MAX}
            label="Contact list width"
          />

          {/* ---- Detail column -------------------------------------------
              Its own scroll container. The old version was `position: sticky`
              inside a page that the list was scrolling, so the two fought over
              the same gesture. The inner max-width keeps the reading measure
              sane on a wide monitor without leaving a grey gutter. */}
          <div style={{ flex: 1, minWidth: 0, overflowY: 'auto' }}>
            <div style={{ maxWidth: 840, padding: space.xl }}>
              {selectedIds.size > 0 ? (
                <BulkPane
                  count={selectedIds.size}
                  offPage={offPageSelected}
                  busy={savesInFlight > 0}
                  selectedContacts={selectedContacts}
                  actions={bulkPresets}
                  store={store}
                  readScanRunning={!!readScan?.running}
                  armedId={bulkPresetArmed}
                  result={bulkPresetResult}
                  resultWarn={bulkPresetWarn}
                  deleteConfirm={bulkDeleteConfirm}
                  onMessage={() => {
                    const ids = Array.from(selectedIds);
                    const { ids: _ids, ...origin } = contactsSelection(ids);
                    setComposeSeed({ threadIds: ids, origin });
                    go('campaigns', 'compose');
                  }}
                  onCheckReplies={handleCheckReadStatus}
                  onApplyTags={handleBulkApplyTags}
                  onAction={(p) => {
                    setBulkDeleteConfirm(false);
                    if (needsConfirm(p) && bulkPresetArmed !== p.id) { setBulkPresetArmed(p.id); setBulkPresetResult(null); return; }
                    void handleBulkPreset(p.id);
                  }}
                  onCancelArmed={() => setBulkPresetArmed(null)}
                  onOpenAll={handleOpenAll}
                  onMerge={handleBulkMerge}
                  onAskDelete={() => { setBulkDeleteConfirm(true); setBulkPresetArmed(null); }}
                  onConfirmDelete={handleBulkDelete}
                  onCancelDelete={() => setBulkDeleteConfirm(false)}
                  onClear={clearBulkSelection}
                  onManageActions={() => go('automations')}
                />
              ) : openConv ? (
                renderContactDetail(openConv, () => setSelectedConv(null))
              ) : (
                <Card>
                  <EmptyState
                    title="No contact selected"
                    hint="Pick someone from the list to see their tags, custom fields, last message and profile links."
                  />
                </Card>
              )}
            </div>
          </div>

          {/* Advanced search opens over the workspace rather than pushing it
              down. It needs far more width than the list column, which is why
              it used to sit full-width above everything and cost that space
              even when closed. */}
          {showBuilder && (
            <div
              role="dialog"
              aria-label="Advanced search"
              style={{
                position: 'absolute', top: space.md, left: space.md, zIndex: layer.overlay,
                // As wide as its widest condition row (fit-content = one line
                // per row when there is room), from 680px up to the screen
                // edge. A fixed 680px wrapped longer conditions such as
                // "Last activity / not in the last / 30 / days" onto a second
                // line each, and the panel grew tall fast.
                width: 'fit-content',
                minWidth: `min(680px, calc(100% - ${space.xxl}px))`,
                maxWidth: `calc(100% - ${space.xxl}px)`,
                maxHeight: `calc(100% - ${space.xxl}px)`, overflowY: 'auto',
                background: color.surface.raised,
                border: `1px solid ${color.border.subtle}`,
                borderRadius: radius.md, boxShadow: elevation.lg, padding: space.lg,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', marginBottom: space.md }}>
                <Text size="strong" weight="bold">Advanced search</Text>
                <div style={{ marginLeft: 'auto' }}>
                  <Button size="sm" variant="secondary" onClick={() => setShowBuilder(false)}>Done</Button>
                </div>
              </div>
              <AdvancedSearch
                query={query}
                onQueryChange={setQuery}
                tags={store.tags}
                tagGroups={store.tagGroups}
                fieldDefs={store.fieldDefs}
                savedSearches={store.savedSearches}
                activePresetId={activePresetId}
                dirty={presetDirty}
                matchCount={filtered.length}
                totalCount={conversations.length}
                onApplyPreset={applyPreset}
                sort={{ by: sortBy, dir: sortDir, onChange: (by, dir) => { setSortBy(by); setSortDir(dir); } }}
                onSaveNewPreset={saveNewPreset}
                onUpdateActivePreset={updateActivePreset}
                onManagePresets={() => { setShowBuilder(false); setShowLibrary(true); }}
                onSaveGroupAsSearch={saveGroupAsSearch}
              />
            </div>
          )}
          {showLibrary && (
            <div
              role="dialog"
              aria-label="Saved searches"
              style={{
                position: 'absolute', top: space.md, left: space.md, right: space.md, zIndex: layer.overlay,
                maxWidth: 1080, maxHeight: `calc(100% - ${space.xxl}px)`, overflowY: 'auto',
                background: color.surface.raised,
                border: `1px solid ${color.border.subtle}`,
                borderRadius: radius.md, boxShadow: elevation.lg, padding: space.lg,
              }}
            >
              <SavedSearchLibrary
                savedSearches={store.savedSearches}
                sections={searchSections}
                ctx={queryCtx}
                activeId={activePresetId && store.savedSearches[activePresetId] ? activePresetId : null}
                countFor={(s) => searchCounts.get(s.id) ?? 0}
                usageFor={(id) => searchUsageMap.get(id) ?? []}
                onOpen={(p) => { applyPreset(p, { openBuilder: false }); setShowLibrary(false); setPage(0); }}
                onEditConditions={(p) => { setShowLibrary(false); applyPreset(p); }}
                onRename={(id, name, description) => patchPreset(id, { name, description: description || undefined })}
                onTogglePin={(id) => patchPreset(id, { pinned: !store.savedSearches[id]?.pinned })}
                onToggleDashboard={(id) => patchPreset(id, { onDashboard: !store.savedSearches[id]?.onDashboard })}
                onCopy={(id) => void copyPreset(id, { apply: false })}
                onDelete={deletePreset}
                onMove={movePreset}
                onAddSection={addSection}
                onRenameSection={(id, name) => editSections((st) => renameSearchSection(st, id, name))}
                onMoveSection={(id, delta) => editSections((st) => moveSearchSection(st, id, delta))}
                onDeleteSection={(id) => editSections((st) => deleteSearchSection(st, id))}
                onRenameMany={renameManyPresets}
                onNewSearch={() => { setShowLibrary(false); clearPreset(); setShowBuilder(true); }}
                onClose={() => setShowLibrary(false)}
              />
            </div>
          )}
        </div>
      ) : route === 'birthdays' && betaOn ? (
        <BirthdaysPanel store={store} updateStore={updateStore} onOpenContact={openContactById} />
      ) : route === 'tracker' && betaOn ? (
        // Conversation flows — full width and height, like Contacts: the canvas
        // scrolls inside itself. In the centred 1100px column it left an empty
        // band down the left and scrolled the inspector over the canvas.
        <TrackerPanel store={store} mutate={mutateStore} onOpenContact={openContactById} />
      ) : route === 'tasks' ? (
        // Follow-ups — every task on every contact. Full height, like Contacts:
        // the list and the profile panel scroll on their own.
        <FollowUps
          conversations={conversations}
          tags={tags}
          tagGroups={store.tagGroups}
          handlers={taskHandlers}
          onApply={(mutations) => void mutateStore(mutations)}
          filters={followUpFilters}
          onFiltersChange={setFollowUpFilters}
          renderContact={renderContactDetail}
          onViewContacts={viewContactsFromTasks}
          onMessage={messageFromTasks}
          onOpenChats={openChatsFromTasks}
        />
      ) : (
      <div style={{ maxWidth: 1100, margin: '0 auto', padding: `${space.xl}px ${space.lg}px` }}>

        {/* Dashboard — saved queries as live counts. Reads the same store and
            runs the same filterByQuery the contact list does, so a tile can
            never report a number the list behind it disagrees with. */}
        {route === 'dashboard' && (
          <DashboardPanel
            conversations={conversations}
            savedSearches={store.savedSearches}
            tags={store.tags}
            ctx={queryCtx}
            onOpenInContacts={openTileInContacts}
            onCreateTile={createDashboardTile}
            onUpdateTile={updateDashboardTile}
            onRemoveTile={removeDashboardTile}
            tileOrder={readTileOrder(store.settings)?.ids ?? null}
            onReorderTiles={reorderTiles}
            ratioTiles={ratioTiles}
            onSaveRatioTile={saveRatioTileDef}
            onDeleteRatioTile={deleteRatioTileDef}
            onOpenQueryInContacts={openQueryInContacts}
            settings={store.settings}
            onConfigureReport={() => openSettingsSection('data', DAILY_REPORT_SECTION_ID)}
          />
        )}

        {/* Automations — saved jobs that tag contacts from what Messenger shows. */}
        {route === 'automations' && (
          <AutomationsPanel
            store={store}
            updateStore={updateStore}
            openId={actionToOpen}
            onOpened={() => setActionToOpen(null)}
            onOpenTags={() => { setSchemaView('tags'); go('tags'); }}
            onOpenSearch={openTileInContacts}
          />
        )}

        {/* Tags & fields — one destination, two sections. Both define the
            shape of a contact, so splitting them across two tabs meant setting
            up "Stage" as a tag group and "Budget" as a field were unrelated
            errands. */}
        {route === 'tags' && (
          <Stack gap="lg">
            <SubNav<SchemaView>
              label="Tags and fields views"
              current={schemaView}
              onChange={setSchemaView}
              items={[
                { id: 'tags', label: 'Tags', count: totalTags || undefined },
                { id: 'fields', label: 'Custom fields', count: fieldDefs.length || undefined },
              ]}
            />

            {schemaView === 'tags' && (
              <TagsPanel
                tags={tags}
                tagGroups={tagGroups}
                conversations={conversations}
                newTagName={newTagName}
                setNewTagName={setNewTagName}
                newTagColor={newTagColor}
                setNewTagColor={setNewTagColor}
                newTagGroup={newTagGroup}
                setNewTagGroup={setNewTagGroup}
                newGroupName={newGroupName}
                setNewGroupName={setNewGroupName}
                newGroupColor={newGroupColor}
                setNewGroupColor={setNewGroupColor}
                onAddTag={addTag}
                onDeleteTag={deleteTag}
                onRenameTag={renameTag}
                onRecolorTag={recolorTag}
                onSetTagGroup={setTagGroup}
                onSetTagHidden={setTagHidden}
                onReorderTags={reorderTags}
                onAddGroup={addTagGroup}
                onRenameGroup={renameTagGroup}
                onRecolorGroup={recolorTagGroup}
                onSetGroupMode={setTagGroupMode}
                onSetGroupFunnelExclusive={setTagGroupFunnelExclusive}
                onSetGroupFunnelFurthestOnly={setTagGroupFunnelFurthestOnly}
                onSetGroupFunnelHiddenByDefault={setTagGroupFunnelHiddenByDefault}
                onDeleteGroup={deleteTagGroup}
              />
            )}

            {schemaView === 'fields' && (
              <FieldsPanel
                fieldDefs={fieldDefs}
                conversations={conversations}
                onAddField={addField}
                onDeleteField={deleteField}
                onSetFieldInPanel={setFieldInPanel}
              />
            )}
          </Stack>
        )}

        {/* Campaigns — the old Messaging and History tabs. They were one job
            split in two: Messaging linked to History twice, and History told
            you to "compose one in the Messaging tab". */}
        {route === 'campaigns' && (
          <Stack gap="lg">
            {queueSaveError && <Banner tone="danger" live>{queueSaveError}</Banner>}
            <SubNav<CampaignView>
              label="Campaign views"
              current={campaignView}
              onChange={setCampaignView}
              items={[
                { id: 'compose', label: 'Compose' },
                // Everything set to send later, campaigns and repeating actions alike.
                { id: 'upcoming', label: 'Upcoming', count: upcomingCount(campaigns, upcoming.view) || undefined },
                { id: 'active', label: 'Sending', count: activeCampaigns(campaigns).length || undefined },
                // Archived campaigns are absent from the list by default, so
                // counting them here would contradict what the tab opens.
                { id: 'past', label: 'Past sends', count: campaigns.filter((c) => !c.archived && c.status !== 'scheduled').length || undefined },
                { id: 'templates', label: 'Templates' },
              ]}
            />

            {campaignView === 'templates' && (
              <MessageTemplatesPanel
                store={store}
                updateStore={updateStore}
                onUse={(body) => {
                  setComposerDraft({ ...(composerDraft ?? emptyComposerDraft(readPace(store))), template: body });
                  setCampaignView('compose');
                }}
              />
            )}

            {campaignView === 'compose' && (
              <MessagingPanel
                conversations={conversations}
                tags={tags}
                store={store}
                campaigns={campaigns}
                queue={queue}
                machines={machines}
                seed={composeSeed}
                onConsumeSeed={() => setComposeSeed(null)}
                draft={composerDraft}
                onDraftChange={setComposerDraft}
                onChanged={refreshCampaigns}
                onViewHistory={() => setCampaignView('past')}
                showQueue={false}
                updateStore={updateStore}
                onOpenAction={(id) => { setActionToOpen(id); go('automations'); }}
              />
            )}

            {campaignView === 'upcoming' && (
              <UpcomingPanel
                campaigns={campaigns}
                store={store}
                machines={machines}
                view={upcoming.view}
                failed={upcoming.failed}
                updateStore={updateStore}
                onChanged={refreshCampaigns}
                onRefresh={upcoming.refresh}
                onOpenActions={(id) => { setActionToOpen(id ?? null); go('automations'); }}
                onCompose={() => setCampaignView('compose')}
              />
            )}

            {campaignView === 'active' && (
              <ActiveCampaignsView
                campaigns={campaigns}
                queue={queue}
                pace={readPace(store)}
                store={store}
                machines={machines}
                onChanged={refreshCampaigns}
                onViewHistory={() => setCampaignView('past')}
                onCompose={() => setCampaignView('compose')}
                onOpenFailure={openFailure}
                onShowSent={showSentInContacts}
              />
            )}

            {campaignView === 'past' && (
              <HistoryPanel
                campaigns={campaigns}
                onChanged={refreshCampaigns}
                store={store}
                focus={historyFocus}
                onEditProfileUrl={editRecipientProfileUrl}
                onCompose={() => setCampaignView('compose')}
                onResendFailed={resendFailed}
                onShowSent={showSentInContacts}
                onShowInContacts={showCriteriaInContacts}
                onViewProfile={(threadId) => {
                  const conv = store.conversations[threadId];
                  if (!conv) return;
                  setSelectedConv(conv);
                  go('contacts');
                }}
              />
            )}
          </Stack>
        )}

        {route === 'settings' && (
          <SettingsPanel store={store} updateStore={updateStore} conversations={conversations} tags={tags} syncUsage={syncUsage} onStoreReplaced={async (s) => { setStore(s); getSyncUsage().then(setSyncUsage).catch(() => {}); }} focus={settingsFocus} />
        )}
      </div>
      )}
    </AppShell>
    </SearchSectionsContext.Provider>
  );
}

// --- Tag filter -----------------------------------------------------------

/** How many tags to show before collapsing behind "Show all". */


// --- Sub-navigation -------------------------------------------------------



// Inline editor for a contact's Facebook profile URL. Shows the URL as a link
// with an edit pencil; clicking swaps to an input with Save/Cancel. onSave
// returns an error string to display inline, or null on success. Reused in the
// contact detail pane and in the messaging queue so a wrong/changed URL can be
// fixed right where a send failed, then requeued.
/**
 * The whole dashboard while no account is signed in. Sign-in happens on the
 * website (it owns the Google OAuth flow and hands the session back to the
 * extension), so this is a prompt and a link rather than a form.
 *
 * Nothing about the CRM is shown here — no counts, no contact list — since the
 * point is that the extension is locked, not merely read-only. Local data is
 * untouched and comes straight back on sign-in.
 */
function SignInGate({ onRecheck }: { onRecheck: () => void }) {
  const [checking, setChecking] = useState(false);

  // Sign-in completes in the other tab, which writes the session to
  // chrome.storage.local — the watcher in DashboardApp picks that up on its own.
  // This button is for the case where the person got back here first.
  const recheck = () => {
    setChecking(true);
    onRecheck();
    setTimeout(() => setChecking(false), 1200);
  };

  return (
    <div style={{ fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif', minHeight: '100vh', background: color.surface.sunken, color: color.text.primary, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 }}>
      <div style={{ background: color.surface.raised, borderRadius: 12, padding: '32px 36px', boxShadow: '0 2px 12px rgba(0,0,0,0.1)', maxWidth: 460, textAlign: 'center' }}>
        <div style={{ fontSize: 40, marginBottom: 12 }}>🏷️</div>
        <h1 style={{ margin: '0 0 8px', fontSize: 22, fontWeight: 700 }}>Sign in to {PRODUCT_NAME}</h1>
        <p style={{ margin: '0 0 20px', fontSize: 14, color: color.text.secondary, lineHeight: 1.6 }}>
          An account is required to use the extension. Free accounts store up to {FREE_CONTACT_LIMIT} contacts;
          Pro adds unlimited contacts and Google Drive sync.
        </p>
        <a
          href="#"
          // Through the background, so it knows a website sign-in is expected (security review A3).
          onClick={(e) => { e.preventDefault(); void startWebSignIn(); }}
          style={{ display: 'inline-block', background: color.accent.base, color: color.surface.raised, textDecoration: 'none', padding: '11px 22px', borderRadius: 8, fontWeight: 600, fontSize: 14 }}
        >
          Sign in or create an account
        </a>
        <div style={{ marginTop: 16 }}>
          <button
            onClick={recheck}
            disabled={checking}
            style={{ background: 'none', border: 'none', color: color.accent.base, fontSize: 13, fontWeight: 600, cursor: checking ? 'default' : 'pointer', padding: 0 }}
          >
            {checking ? 'Checking…' : 'Already signed in? Check again'}
          </button>
        </div>
        <p style={{ margin: '20px 0 0', fontSize: 12, color: color.text.muted, lineHeight: 1.6 }}>
          Your existing contacts and tags are still stored on this machine — they come straight back when you sign in.
        </p>
      </div>
    </div>
  );
}




























// =====================================================================
//  Bulk messaging
// =====================================================================








// ---- which machine is doing the sending ----
//
// The queue is shared across machines but only one of them sends from it (see
// devices.ts). That is invisible unless we say so — and "why has nothing gone
// out for an hour?" is exactly the question this row exists to answer, whether
// the reason is that the sending machine is asleep or simply that it's a
// different one from the machine you're looking at.




/**
 * Shown when this machine has stopped sending because it can't reach Drive.
 *
 * Worth its own banner rather than a line of grey text: from the user's side an
 * automatic hold is indistinguishable from the queue silently dying, and the
 * previous behaviour in this situation — carrying on and messaging people twice
 * — at least looked like it was working.
 */






// =====================================================================
//  Campaign history
// =====================================================================


function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);

  const copy = async (e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      return;
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <button
      onClick={copy}
      title="Copy template"
      style={{
        background: copied ? color.success.subtle : color.surface.raised,
        color: copied ? color.success.base : color.text.secondary,
        border: `1px solid ${color.border.subtle}`,
        borderRadius: 6,
        padding: '3px 10px',
        fontSize: 11,
        fontWeight: 600,
        cursor: 'pointer',
      }}
    >
      {copied ? 'Copied ✓' : 'Copy'}
    </button>
  );
}



/**
 * "Saving…" in the bottom corner while a write is on its way to the background.
 * Appears only after 150ms, so a save that lands at once doesn't flash. Fixed
 * rather than in the header because the slow writes — bulk tagging, deleting,
 * merging — are started from all over the page.
 */
/**
 * Bulk pane: what you can do to the ticked contacts, in the right-hand column
 * where the open contact normally shows. Everything is stacked here, so the
 * list never moves while you tick and nothing scrolls sideways. Unticking
 * everyone brings the open contact back.
 */
function BulkPane(p: {
  count: number;
  offPage: number;
  /** A bulk save is in flight: actions pause so a second press can't hit the same selection. */
  busy: boolean;
  /** The selected contacts, for who holds which tag. */
  selectedContacts: Conversation[];
  /** Actions with a button (readActionButtons). */
  actions: PresetAction[];
  store: Store;
  readScanRunning: boolean;
  armedId: string | null;
  result: string | null;
  resultWarn: boolean;
  deleteConfirm: boolean;
  onMessage: () => void;
  onCheckReplies: () => void;
  onApplyTags: (mutations: Mutation[]) => void | Promise<void>;
  onAction: (a: PresetAction) => void;
  onCancelArmed: () => void;
  onOpenAll: () => void;
  onMerge: () => void;
  onAskDelete: () => void;
  onConfirmDelete: () => void;
  onCancelDelete: () => void;
  onClear: () => void;
  onManageActions: () => void;
}) {
  const btn = (extra: React.CSSProperties = {}): React.CSSProperties => ({
    background: color.surface.raised, color: color.accent.base, border: `1px solid ${color.accent.base}`,
    padding: '6px 12px', borderRadius: 6, fontSize: 12, fontWeight: 600, cursor: 'pointer', ...extra,
  });
  const heading: React.CSSProperties = { fontSize: 11, fontWeight: 700, color: color.text.secondary, textTransform: 'uppercase', letterSpacing: 0.4, margin: `${space.md}px 0 ${space.xs}px` };
  const armed = p.armedId ? p.actions.find((a) => a.id === p.armedId && !a.blocked) : undefined;
  return (
    <Card>
      <div aria-busy={p.busy} style={p.busy ? { pointerEvents: 'none', opacity: 0.6, cursor: 'progress' } : undefined}>
        <div style={{ display: 'flex', alignItems: 'baseline', gap: space.sm }}>
          <Text size="strong" weight="bold" style={{ flex: 1 }}>
            Bulk Actions for {p.count} {p.count === 1 ? 'Contact' : 'Contacts'}
            {p.offPage > 0 && <span style={{ fontWeight: 500, fontSize: 12, color: color.text.secondary }}> · {p.offPage} on other pages</span>}
          </Text>
          <Button size="sm" variant="link" onClick={p.onClear}>Clear selection</Button>
        </div>

        <div style={heading}>Message & replies</div>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {/* The everyday action gets the prominent slot; messaging is in More. */}
          <button onClick={p.onOpenAll} style={btn({ background: color.success.base, color: color.surface.raised, border: `1px solid ${color.success.base}` })}>
            Open all in Messenger
          </button>
          <button
            onClick={p.onCheckReplies}
            disabled={p.readScanRunning}
            title="Find which of these contacts have replied and are waiting on you, by reading Messenger's conversation list. Nothing is opened, so nothing gets marked as read."
            style={btn({ cursor: p.readScanRunning ? 'not-allowed' : 'pointer', opacity: p.readScanRunning ? 0.55 : 1 })}
          >
            🔄 Check for replies
          </button>
        </div>

        <div style={heading}>Actions</div>
        {p.actions.length === 0 ? (
          <Text size="small" tone="muted">
            No action buttons yet. <Button size="sm" variant="link" onClick={p.onManageActions}>Make one in Actions</Button>
          </Text>
        ) : (
          <>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {p.actions.map((a) => {
                const destructive = isDestructive(a);
                const isArmed = armed?.id === a.id;
                const bg = isArmed || destructive ? color.danger.base : a.color || color.surface.raised;
                return (
                  <button
                    key={a.id}
                    disabled={!!a.blocked}
                    title={a.blocked || a.description || describePreset(a, p.store)}
                    onClick={() => p.onAction(a)}
                    style={{
                      background: bg,
                      color: isArmed || destructive || a.color ? onColor(bg) : color.text.primary,
                      border: `1px solid ${isArmed || destructive ? color.danger.base : a.color || color.border.control}`,
                      padding: '5px 11px', borderRadius: 6, fontSize: 12, fontWeight: 600, cursor: 'pointer',
                      ...(a.blocked ? blockedButton : {}),
                    }}
                  >
                    {a.blocked ? `⚠ ${a.label}` : isArmed ? `Yes, “${a.label}” ${p.count} contacts` : a.label}
                  </button>
                );
              })}
              {armed && <button onClick={p.onCancelArmed} style={btn({ color: color.text.secondary, border: `1px solid ${color.border.control}` })}>Cancel</button>}
            </div>
            <BlockedActionsNote actions={p.actions} onFix={p.onManageActions} />
            {armed && (
              <div style={{ fontSize: 12, color: color.danger.base, fontWeight: 600, marginTop: 6 }}>
                {isDestructive(armed)
                  ? 'This action deletes contacts — click it again to confirm. This cannot be undone.'
                  : 'This action messages people: everyone selected goes into one campaign. Click it again to queue it.'}
              </div>
            )}
            {p.result && !armed && (
              <div role="status" style={{ fontSize: 12, color: p.resultWarn ? color.danger.base : color.success.base, marginTop: 6 }}>
                {p.resultWarn ? '⚠' : '✓'} {p.result}
              </div>
            )}
          </>
        )}

        <div style={heading}>Tags</div>
        {Object.keys(p.store.tags).length === 0 ? (
          <Text size="small" tone="muted">No tags exist yet.</Text>
        ) : (
          <BulkTagEditor tags={p.store.tags} groups={p.store.tagGroups} contacts={p.selectedContacts} onApply={p.onApplyTags} />
        )}

        <div style={heading}>More</div>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          <button onClick={p.onMessage} style={btn()}>💬 Message {p.count}</button>
          {p.count >= 2 && (
            <button onClick={p.onMerge} title="Combine the selected contacts into one (unions tags, keeps the best identity/thread id)" style={btn()}>
              Merge {p.count} into one
            </button>
          )}
          {!p.deleteConfirm && (
            <button onClick={p.onAskDelete} style={btn({ background: color.danger.subtle, color: color.danger.base, border: `1px solid ${color.danger.base}` })}>
              Delete {p.count}…
            </button>
          )}
        </div>
        {p.deleteConfirm && (
          <div style={{ marginTop: space.sm }}>
            <div style={{ fontSize: 13, color: color.danger.base, fontWeight: 600, marginBottom: 8 }}>
              Delete {p.count} contact{p.count !== 1 ? 's' : ''}? Their tags, custom fields and message history go too. This cannot be undone.
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <button onClick={p.onConfirmDelete} style={btn({ background: color.danger.base, color: color.surface.raised, border: 'none' })}>Yes, delete {p.count}</button>
              <button onClick={p.onCancelDelete} style={btn({ color: color.text.secondary, border: `1px solid ${color.border.control}` })}>Cancel</button>
            </div>
          </div>
        )}
      </div>
    </Card>
  );
}

/**
 * Bottom-corner note while the screen shows the cached first paint: "Syncing…"
 * until the reconciled store arrives, then — only if Drive couldn't be reached —
 * an offline note the user can dismiss. Same 150ms delay as SavingPill, so a
 * fast sync never flashes it.
 */
function StoreSyncPill({ state, onDismiss }: { state: 'idle' | 'syncing' | 'offline'; onDismiss: () => void }) {
  if (state === 'idle') return null;
  const offline = state === 'offline';
  return (
    <div
      role="status"
      aria-live="polite"
      style={{
        position: 'fixed', right: 20, bottom: 20, zIndex: layer.toast,
        display: 'flex', alignItems: 'center', gap: 8,
        padding: '8px 14px', borderRadius: 999,
        background: offline ? color.surface.raised : color.text.primary,
        color: offline ? color.text.primary : color.surface.raised,
        border: offline ? `1px solid ${color.border.control}` : 'none',
        fontSize: 13, fontWeight: 600, boxShadow: '0 4px 14px rgba(0,0,0,0.2)',
        opacity: 0, animation: 'crm-sync-show 0s linear 150ms forwards',
      }}
    >
      <style>{`
        @keyframes crm-sync-show { to { opacity: 1; } }
        @keyframes crm-sync-spin { to { transform: rotate(360deg); } }
      `}</style>
      {offline ? (
        <>
          Can’t reach Google Drive — showing this machine’s saved copy
          <button
            type="button"
            onClick={onDismiss}
            aria-label="Dismiss"
            style={{ border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 15, lineHeight: 1, padding: 0 }}
          >
            ×
          </button>
        </>
      ) : (
        <>
          <span
            aria-hidden="true"
            style={{
              width: 12, height: 12, borderRadius: '50%',
              border: '2px solid currentColor', borderTopColor: 'transparent',
              animation: 'crm-sync-spin 0.8s linear infinite',
            }}
          />
          Syncing latest changes…
        </>
      )}
    </div>
  );
}

function SavingPill({ active }: { active: boolean }) {
  if (!active) return null;
  return (
    <div
      role="status"
      aria-live="polite"
      style={{
        position: 'fixed', right: 20, bottom: 20, zIndex: layer.toast,
        display: 'flex', alignItems: 'center', gap: 8,
        padding: '8px 14px', borderRadius: 999,
        background: color.text.primary, color: color.surface.raised,
        fontSize: 13, fontWeight: 600, boxShadow: '0 4px 14px rgba(0,0,0,0.2)',
        opacity: 0, animation: 'crm-saving-show 0s linear 150ms forwards',
      }}
    >
      <style>{`
        @keyframes crm-saving-show { to { opacity: 1; } }
        @keyframes crm-saving-spin { to { transform: rotate(360deg); } }
      `}</style>
      <span
        aria-hidden="true"
        style={{
          width: 12, height: 12, borderRadius: '50%',
          border: '2px solid currentColor', borderTopColor: 'transparent',
          animation: 'crm-saving-spin 0.8s linear infinite',
        }}
      />
      Saving… don’t close this tab
    </div>
  );
}
