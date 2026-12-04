// The Saved searches library: the one place saved searches are ORGANISED —
// ordered, grouped into sections, pinned to the quick bar, put on the
// Dashboard, renamed, duplicated and deleted.
//
// It replaces the "Manage" list that lived inside Advanced search, where one
// cramped row carried ten buttons at equal weight, moved one step per click,
// and wrapped so that nothing lined up. Here:
//
//   * every row is the same grid, so ★ and ▦ sit in columns you can scan;
//   * order is set by dragging (or Alt+↑/↓, or "Move to…" in the row menu),
//     and sections replace the numbers people put in names to force an order;
//   * occasional actions live in one ⋯ menu, delete last, and a delete names
//     every action, tile, scheduled send and search it would break;
//   * clicking a row opens its details: conditions in words, sort, what uses
//     it, and rename in place.
//
// USING a search (pick it, change it, save it) stays in the Contacts toolbar
// and Advanced search; this component never edits a query.

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Button, color, radius, space } from '../ui/primitives';
import { elevation, layer } from '../ui/tokens';
import { useSyncedPref } from '../ui/prefs';
import { describeQuery, describeSort, type QueryContext, type SavedSearch } from '../search';
import {
  groupBySection, numberedSearches, sectionOf, stripNumberPrefix, SECTION_NAME_MAX,
  type SearchSection, type SectionGroup,
} from '../searchSections';
import { usageLine, usageSummary, type SearchUsage } from '../searchUsage';

export interface SavedSearchLibraryProps {
  savedSearches: Record<string, SavedSearch>;
  sections: SearchSection[];
  ctx: QueryContext;
  /** The search applied in Contacts right now, marked in the list. */
  activeId: string | null;
  /** How many contacts the search matches now. */
  countFor: (search: SavedSearch) => number;
  usageFor: (id: string) => SearchUsage[];
  onOpen: (search: SavedSearch) => void;
  onEditConditions: (search: SavedSearch) => void;
  onRename: (id: string, name: string, description: string) => void;
  onTogglePin: (id: string) => void;
  onToggleDashboard: (id: string) => void;
  onCopy: (id: string) => void;
  onDelete: (id: string) => void;
  /**
   * Put a search before `beforeId` (null = at the end of the section) in
   * section `sectionId` (null = not in a section).
   */
  onMove: (id: string, beforeId: string | null, sectionId: string | null) => void;
  /** Add a section; returns its id so it can be renamed straight away. */
  onAddSection: (name: string) => string;
  onRenameSection: (id: string, name: string) => void;
  onMoveSection: (id: string, delta: number) => void;
  onDeleteSection: (id: string) => void;
  /** Rename several searches in one write (dropping number prefixes). */
  onRenameMany: (names: Record<string, string>) => void;
  onNewSearch: () => void;
  onClose: () => void;
}

const GRID = '22px minmax(0,1fr) 60px 32px 32px minmax(0,150px) 32px';
const NO_SECTION = 'Not in a section';

const iconBtn = (on = false, tone: string = color.text.muted): React.CSSProperties => ({
  width: 30, height: 30, display: 'grid', placeItems: 'center', border: 'none', borderRadius: radius.sm,
  background: 'transparent', cursor: 'pointer', fontSize: 15, lineHeight: 1, color: on ? tone : color.text.muted,
  fontWeight: on ? 700 : 400,
});
const menuItem: React.CSSProperties = {
  display: 'block', width: '100%', textAlign: 'left', border: 'none', background: 'none',
  padding: '6px 10px', borderRadius: 4, fontSize: 13, cursor: 'pointer', color: color.text.primary, whiteSpace: 'nowrap',
};
const input: React.CSSProperties = {
  width: '100%', padding: '6px 8px', border: `1px solid ${color.border.control}`, borderRadius: radius.sm,
  fontSize: 13, background: color.surface.raised, color: color.text.primary,
};
const label: React.CSSProperties = { fontSize: 11, fontWeight: 600, color: color.text.muted, margin: `${space.md}px 0 ${space.xs}px` };

export function SavedSearchLibrary(props: SavedSearchLibraryProps) {
  const { savedSearches, sections, ctx, activeId, countFor, usageFor } = props;
  const [filter, setFilter] = useState('');
  const [selected, setSelected] = useState<string | null>(activeId && savedSearches[activeId] ? activeId : null);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [sectionMenu, setSectionMenu] = useState<string | null>(null);
  const [renamingSection, setRenamingSection] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [focusName, setFocusName] = useState(0);
  const [drag, setDrag] = useState<{ id: string; target: string; where: 'above' | 'below' | 'into' } | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [prefixOfferDismissed, setPrefixOfferDismissed] = useSyncedPref<boolean>('savedSearchPrefixOfferDismissed', false);

  const total = Object.keys(savedSearches).length;
  const groups = useMemo(() => groupBySection(savedSearches, sections), [savedSearches, sections]);
  const query = filter.trim().toLowerCase();
  const describe = (s: SavedSearch) => describeQuery(s.query, ctx);
  const matchesFilter = (s: SavedSearch) =>
    !query || `${s.name} ${s.description || ''} ${describe(s)}`.toLowerCase().includes(query);
  const numbered = useMemo(() => numberedSearches(savedSearches), [savedSearches]);
  const showPrefixOffer = sections.length > 0 && numbered.length > 0 && !prefixOfferDismissed;

  // A selection whose search went away (deleted here or elsewhere) closes the pane.
  useEffect(() => { if (selected && !savedSearches[selected]) setSelected(null); }, [selected, savedSearches]);

  // Menus close on Escape and on a click anywhere else.
  useEffect(() => {
    if (!menuFor && !sectionMenu) return;
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent && e.key !== 'Escape') return;
      if (e instanceof MouseEvent && (e.target as Element | null)?.closest?.('[data-library-menu]')) return;
      setMenuFor(null); setSectionMenu(null);
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', close);
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', close); };
  }, [menuFor, sectionMenu]);

  const groupKey = (g: SectionGroup) => g.section?.id ?? '';
  const sectionIdOf = (s: SavedSearch) => sectionOf(s, sections);

  // Alt+↑/↓: one place up or down, crossing into the neighbouring section at the edges.
  const nudge = (s: SavedSearch, delta: -1 | 1) => {
    const gi = groups.findIndex((g) => g.searches.some((x) => x.id === s.id));
    if (gi < 0) return;
    const list = groups[gi].searches;
    const i = list.findIndex((x) => x.id === s.id);
    const here = groups[gi].section?.id ?? null;
    if (delta < 0) {
      if (i > 0) props.onMove(s.id, list[i - 1].id, here);
      else if (gi > 0) props.onMove(s.id, null, groups[gi - 1].section?.id ?? null);
    } else if (i < list.length - 1) {
      props.onMove(s.id, list[i + 2]?.id ?? null, here);
    } else if (gi < groups.length - 1) {
      const next = groups[gi + 1];
      props.onMove(s.id, next.searches[0]?.id ?? null, next.section?.id ?? null);
    }
    requestAnimationFrame(() => listRef.current?.querySelector<HTMLElement>(`[data-search-row="${CSS.escape(s.id)}"]`)?.focus());
  };

  const onDrop = () => {
    if (!drag) return;
    const { id, target, where } = drag;
    setDrag(null);
    if (where === 'into') { props.onMove(id, null, target || null); return; }
    const t = savedSearches[target];
    if (!t || t.id === id) return;
    const sec = sectionIdOf(t);
    let before: string | null = t.id;
    if (where === 'below') {
      const list = (groups.find((g) => (g.section?.id ?? null) === sec)?.searches ?? []).filter((x) => x.id !== id);
      before = list[list.findIndex((x) => x.id === t.id) + 1]?.id ?? null;
    }
    props.onMove(id, before, sec);
  };

  const addSection = () => {
    const id = props.onAddSection('New section');
    setRenamingSection(id);
  };

  const selectedSearch = selected ? savedSearches[selected] : undefined;

  return (
    <div data-saved-search-library style={{ display: 'flex', flexDirection: 'column', minHeight: 0, fontSize: 13 }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: space.sm, marginBottom: space.md }}>
        <span style={{ fontSize: 15, fontWeight: 700, color: color.text.primary }}>Saved searches</span>
        <span style={{ color: color.text.muted }}>{total}</span>
        <input
          type="search"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="Filter by name or condition"
          aria-label="Filter saved searches"
          style={{ ...input, flex: '1 1 180px', maxWidth: 280, marginLeft: 'auto' }}
        />
        <Button size="sm" variant="secondary" onClick={addSection}>+ Section</Button>
        <Button size="sm" variant="secondary" onClick={props.onNewSearch}>+ New search</Button>
        <Button size="sm" variant="primary" onClick={props.onClose}>Done</Button>
      </div>

      {showPrefixOffer && (
        <div role="note" data-prefix-offer style={{
          display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: space.sm, marginBottom: space.md,
          padding: `${space.sm}px ${space.md}px`, borderRadius: radius.sm, background: color.accent.subtle, color: color.text.primary,
        }}>
          <span style={{ flex: '1 1 260px' }}>
            {numbered.length} search name{numbered.length === 1 ? ' starts' : 's start'} with a number, like “{numbered[0].name}”.
            Sections and dragging keep the order now. Remove the numbers?
          </span>
          <Button size="sm" variant="primary" onClick={() => {
            props.onRenameMany(Object.fromEntries(numbered.map((s) => [s.id, stripNumberPrefix(s.name)])));
            setPrefixOfferDismissed(true);
          }}>Remove numbers</Button>
          <Button size="sm" variant="ghost" onClick={() => setPrefixOfferDismissed(true)}>Keep them</Button>
        </div>
      )}

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: space.md, alignItems: 'flex-start', minHeight: 0 }}>
        <div style={{
          flex: '999 1 520px', minWidth: 0, border: `1px solid ${color.border.subtle}`, borderRadius: radius.md,
          background: color.surface.raised, overflow: 'hidden',
        }}>
          <div aria-hidden="true" style={{
            display: 'grid', gridTemplateColumns: GRID, columnGap: space.sm, alignItems: 'center',
            padding: `6px ${space.md}px`, fontSize: 11, fontWeight: 600, color: color.text.muted,
            background: color.surface.sunken, borderBottom: `1px solid ${color.border.subtle}`,
          }}>
            <span />
            <span>Name and conditions</span>
            <span style={{ textAlign: 'right' }}>Matches</span>
            <span style={{ textAlign: 'center' }} title="On the quick bar above the contact list">★</span>
            <span style={{ textAlign: 'center' }} title="Count tile on the Dashboard">▦</span>
            <span>Used by</span>
            <span />
          </div>

          <div ref={listRef} role="list" aria-label="Saved searches" onDragEnd={() => setDrag(null)}>
            {total === 0 && (
              <div style={{ padding: space.lg, color: color.text.muted }}>
                No saved searches yet. Build a search in Advanced search and save it, and it appears here.
              </div>
            )}
            {groups.map((g, gi) => {
              const key = groupKey(g);
              const rows = g.searches.filter(matchesFilter);
              if (query && rows.length === 0) return null;
              const isCollapsed = !query && collapsed.has(key);
              const showHeader = sections.length > 0;
              const dropInto = drag?.where === 'into' && drag.target === key;
              return (
                <div key={key || '-'} data-section-group={key}>
                  {showHeader && (
                    <div
                      data-section-header={key}
                      onDragOver={(e) => { if (!drag || query) return; e.preventDefault(); setDrag({ ...drag, target: key, where: 'into' }); }}
                      onDrop={(e) => { e.preventDefault(); onDrop(); }}
                      style={{
                        display: 'flex', alignItems: 'center', gap: space.xs, position: 'relative',
                        padding: `${space.sm}px ${space.md}px ${space.xs}px`, fontSize: 12, fontWeight: 700,
                        color: color.text.secondary, background: dropInto ? color.accent.subtle : undefined,
                        borderTop: gi > 0 ? `1px solid ${color.border.subtle}` : undefined,
                      }}
                    >
                      <button
                        type="button"
                        aria-expanded={!isCollapsed}
                        aria-label={`${isCollapsed ? 'Expand' : 'Collapse'} ${g.section?.name ?? NO_SECTION}`}
                        onClick={() => setCollapsed((prev) => {
                          const next = new Set(prev);
                          if (next.has(key)) next.delete(key); else next.add(key);
                          return next;
                        })}
                        style={{ ...iconBtn(), width: 22, height: 22, fontSize: 11 }}
                      >
                        {isCollapsed ? '▸' : '▾'}
                      </button>
                      {g.section && renamingSection === g.section.id ? (
                        <SectionNameInput
                          initial={g.section.name}
                          onDone={(name) => {
                            if (name !== null && g.section) props.onRenameSection(g.section.id, name);
                            setRenamingSection(null);
                          }}
                        />
                      ) : (
                        <span
                          onDoubleClick={() => g.section && setRenamingSection(g.section.id)}
                          style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                        >
                          {g.section?.name ?? NO_SECTION}
                        </span>
                      )}
                      <span style={{ fontWeight: 400, color: color.text.muted, marginLeft: space.xs }}>{g.searches.length}</span>
                      {g.section && (
                        <span style={{ marginLeft: 'auto', position: 'relative' }} data-library-menu>
                          <button
                            type="button"
                            aria-haspopup="menu"
                            aria-expanded={sectionMenu === g.section.id}
                            aria-label={`Section actions for ${g.section.name}`}
                            onClick={() => { setSectionMenu(sectionMenu === g.section!.id ? null : g.section!.id); setMenuFor(null); }}
                            style={{ ...iconBtn(), width: 26, height: 26 }}
                          >
                            ⋯
                          </button>
                          {sectionMenu === g.section.id && (
                            <Menu>
                              <button type="button" role="menuitem" style={menuItem}
                                onClick={() => { setRenamingSection(g.section!.id); setSectionMenu(null); }}>Rename section</button>
                              {gi > 0 && (
                                <button type="button" role="menuitem" style={menuItem}
                                  onClick={() => { props.onMoveSection(g.section!.id, -1); setSectionMenu(null); }}>Move section up</button>
                              )}
                              {gi < sections.length - 1 && (
                                <button type="button" role="menuitem" style={menuItem}
                                  onClick={() => { props.onMoveSection(g.section!.id, 1); setSectionMenu(null); }}>Move section down</button>
                              )}
                              <hr style={{ border: 0, borderTop: `1px solid ${color.border.subtle}`, margin: '4px 0' }} />
                              <button type="button" role="menuitem" style={{ ...menuItem, color: color.danger.base }}
                                title="Its searches are kept and move to “Not in a section”"
                                onClick={() => { props.onDeleteSection(g.section!.id); setSectionMenu(null); }}>
                                Delete section (keeps its searches)
                              </button>
                            </Menu>
                          )}
                        </span>
                      )}
                    </div>
                  )}
                  {!isCollapsed && showHeader && rows.length === 0 && (
                    <div
                      onDragOver={(e) => { if (!drag) return; e.preventDefault(); setDrag({ ...drag, target: key, where: 'into' }); }}
                      onDrop={(e) => { e.preventDefault(); onDrop(); }}
                      style={{ padding: `${space.xs}px ${space.md}px ${space.sm}px 42px`, fontSize: 12, color: color.text.muted }}
                    >
                      Empty. Drag searches here, or use “Move to…” in a search's ⋯ menu.
                    </div>
                  )}
                  {!isCollapsed && rows.map((s) => (
                    <Row
                      key={s.id}
                      search={s}
                      description={describe(s)}
                      count={countFor(s)}
                      usage={usageFor(s.id)}
                      selected={s.id === selected}
                      active={s.id === activeId}
                      menuOpen={menuFor === s.id}
                      draggable={!query}
                      dropMark={drag && drag.target === s.id && drag.id !== s.id && drag.where !== 'into' ? drag.where : null}
                      dragging={drag?.id === s.id}
                      sections={sections}
                      currentSection={g.section?.id ?? null}
                      onSelect={() => { setSelected(s.id); setConfirmDelete(null); }}
                      onMenu={() => { setMenuFor(menuFor === s.id ? null : s.id); setSectionMenu(null); }}
                      onCloseMenu={() => setMenuFor(null)}
                      onNudge={(d) => nudge(s, d)}
                      onDragStart={() => setDrag({ id: s.id, target: s.id, where: 'above' })}
                      onDragOverRow={(where) => drag && setDrag({ ...drag, target: s.id, where })}
                      onDrop={onDrop}
                      onTogglePin={() => props.onTogglePin(s.id)}
                      onToggleDashboard={() => props.onToggleDashboard(s.id)}
                      onOpen={() => props.onOpen(s)}
                      onEditConditions={() => props.onEditConditions(s)}
                      onRename={() => { setSelected(s.id); setConfirmDelete(null); setFocusName((n) => n + 1); }}
                      onCopy={() => props.onCopy(s.id)}
                      onMoveTop={() => props.onMove(s.id, g.searches.find((x) => x.id !== s.id)?.id ?? null, g.section?.id ?? null)}
                      onMoveTo={(sec) => props.onMove(s.id, null, sec)}
                      onDelete={() => { setSelected(s.id); setConfirmDelete(s.id); }}
                    />
                  ))}
                </div>
              );
            })}
            {query && groups.every((g) => !g.searches.some(matchesFilter)) && total > 0 && (
              <div style={{ padding: space.lg, color: color.text.muted }}>No saved search matches “{filter}”.</div>
            )}
          </div>
        </div>

        {selectedSearch && (
          <DetailPane
            key={selectedSearch.id}
            search={selectedSearch}
            description={describe(selectedSearch)}
            count={countFor(selectedSearch)}
            usage={usageFor(selectedSearch.id)}
            sectionName={sections.find((x) => x.id === sectionIdOf(selectedSearch))?.name ?? (sections.length ? NO_SECTION : null)}
            focusName={focusName}
            confirmingDelete={confirmDelete === selectedSearch.id}
            onAskDelete={() => setConfirmDelete(selectedSearch.id)}
            onCancelDelete={() => setConfirmDelete(null)}
            onDelete={() => { props.onDelete(selectedSearch.id); setConfirmDelete(null); setSelected(null); }}
            onRename={(name, desc) => props.onRename(selectedSearch.id, name, desc)}
            onOpen={() => props.onOpen(selectedSearch)}
            onEditConditions={() => props.onEditConditions(selectedSearch)}
            onCopy={() => props.onCopy(selectedSearch.id)}
            onTogglePin={() => props.onTogglePin(selectedSearch.id)}
            onToggleDashboard={() => props.onToggleDashboard(selectedSearch.id)}
            onClose={() => setSelected(null)}
          />
        )}
      </div>
      <div style={{ fontSize: 11, color: color.text.muted, marginTop: space.sm }}>
        Drag ⋮⋮ to reorder or move between sections. With a row focused, Alt+↑ / Alt+↓ moves it.
      </div>
    </div>
  );
}

function Menu({ children }: { children: React.ReactNode }) {
  return (
    <div role="menu" data-library-menu style={{
      position: 'absolute', right: 0, top: '100%', zIndex: layer.popover, minWidth: 200,
      background: color.surface.raised, border: `1px solid ${color.border.subtle}`, borderRadius: radius.sm,
      boxShadow: elevation.md, padding: 4,
    }}>
      {children}
    </div>
  );
}

function SectionNameInput({ initial, onDone }: { initial: string; onDone: (name: string | null) => void }) {
  const [draft, setDraft] = useState(initial);
  const done = useRef(false);
  const finish = (name: string | null) => { if (done.current) return; done.current = true; onDone(name); };
  return (
    <input
      autoFocus
      value={draft}
      maxLength={SECTION_NAME_MAX}
      aria-label="Section name"
      onFocus={(e) => e.currentTarget.select()}
      onChange={(e) => setDraft(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') finish(draft.trim() || null);
        if (e.key === 'Escape') finish(null);
      }}
      onBlur={() => finish(draft.trim() || null)}
      style={{ ...input, maxWidth: 260, padding: '3px 6px', fontWeight: 700 }}
    />
  );
}

interface RowProps {
  search: SavedSearch;
  description: string;
  count: number;
  usage: SearchUsage[];
  selected: boolean;
  active: boolean;
  menuOpen: boolean;
  draggable: boolean;
  dropMark: 'above' | 'below' | null;
  dragging: boolean;
  sections: SearchSection[];
  currentSection: string | null;
  onSelect: () => void;
  onMenu: () => void;
  onCloseMenu: () => void;
  onNudge: (delta: -1 | 1) => void;
  onDragStart: () => void;
  onDragOverRow: (where: 'above' | 'below') => void;
  onDrop: () => void;
  onTogglePin: () => void;
  onToggleDashboard: () => void;
  onOpen: () => void;
  onEditConditions: () => void;
  onRename: () => void;
  onCopy: () => void;
  onMoveTop: () => void;
  onMoveTo: (section: string | null) => void;
  onDelete: () => void;
}

function Row(p: RowProps) {
  const s = p.search;
  const sort = s.sortBy ? ` · ${describeSort(s.sortBy, s.sortDir)}` : '';
  const summary = usageSummary(p.usage);
  const act = (fn: () => void) => () => { p.onCloseMenu(); fn(); };
  // The drop line: a 2px accent edge on the side the dragged search will land.
  const mark = p.dropMark ? { boxShadow: `inset 0 ${p.dropMark === 'above' ? 2 : -2}px 0 ${color.accent.base}` } : null;
  return (
    <div
      role="listitem"
      tabIndex={0}
      data-search-row={s.id}
      aria-selected={p.selected}
      aria-label={s.name}
      draggable={p.draggable}
      onDragStart={(e) => { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', s.id); p.onDragStart(); }}
      onDragOver={(e) => {
        e.preventDefault();
        const r = e.currentTarget.getBoundingClientRect();
        p.onDragOverRow(e.clientY < r.top + r.height / 2 ? 'above' : 'below');
      }}
      onDrop={(e) => { e.preventDefault(); p.onDrop(); }}
      onClick={(e) => { if (!(e.target as Element).closest('button,[data-library-menu]')) p.onSelect(); }}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) { e.preventDefault(); p.onNudge(e.key === 'ArrowUp' ? -1 : 1); return; }
        if (e.key === 'Enter') p.onSelect();
      }}
      style={{
        display: 'grid', gridTemplateColumns: GRID, columnGap: space.sm, alignItems: 'center', position: 'relative',
        padding: `5px ${space.md}px`, cursor: 'pointer', opacity: p.dragging ? 0.4 : 1,
        background: p.selected ? color.surface.selected : undefined, ...mark,
      }}
    >
      <span
        aria-hidden="true"
        title="Drag to reorder"
        style={{ color: color.text.muted, cursor: p.draggable ? 'grab' : 'default', letterSpacing: -2, fontSize: 14, textAlign: 'center' }}
      >
        ⋮⋮
      </span>
      <div style={{ minWidth: 0 }}>
        <div style={{ fontWeight: 600, color: color.text.primary, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
          {s.name}
          {p.active && <span style={{ marginLeft: 6, fontSize: 11, fontWeight: 600, color: color.accent.base }}>in use</span>}
        </div>
        <div title={`${p.description}${sort}`} style={{ fontSize: 12, color: color.text.muted, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
          {s.description ? <span style={{ color: color.text.secondary }}>{s.description} · </span> : null}
          {p.description}{sort}
        </div>
      </div>
      <span data-count style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums', fontWeight: 600, color: color.text.primary }}>
        {p.count.toLocaleString()}
      </span>
      <button
        type="button"
        aria-pressed={!!s.pinned}
        aria-label={s.pinned ? `Remove ${s.name} from the quick bar` : `Add ${s.name} to the quick bar`}
        title={s.pinned ? 'On the quick bar above the contact list' : 'Add to the quick bar above the contact list'}
        onClick={p.onTogglePin}
        style={iconBtn(!!s.pinned, color.warning.base)}
      >
        {s.pinned ? '★' : '☆'}
      </button>
      <button
        type="button"
        aria-pressed={!!s.onDashboard}
        aria-label={s.onDashboard ? `Remove ${s.name}'s count tile from the Dashboard` : `Show a count tile for ${s.name} on the Dashboard`}
        title={s.onDashboard ? 'Count tile on the Dashboard' : 'Show a live count tile on the Dashboard'}
        onClick={p.onToggleDashboard}
        style={iconBtn(!!s.onDashboard, color.accent.base)}
      >
        ▦
      </button>
      <span style={{ display: 'flex', flexWrap: 'wrap', gap: 4, minWidth: 0 }} title={p.usage.map(usageLine).join('\n')}>
        {summary.map((t) => (
          <span key={t} style={{
            fontSize: 11, padding: '1px 7px', borderRadius: radius.pill, whiteSpace: 'nowrap',
            border: `1px solid ${color.border.subtle}`, background: color.surface.sunken, color: color.text.secondary,
          }}>{t}</span>
        ))}
      </span>
      <span style={{ position: 'relative' }} data-library-menu>
        <button
          type="button"
          aria-haspopup="menu"
          aria-expanded={p.menuOpen}
          aria-label={`More actions for ${s.name}`}
          onClick={p.onMenu}
          style={iconBtn()}
        >
          ⋯
        </button>
        {p.menuOpen && (
          <Menu>
            <button type="button" role="menuitem" style={menuItem} onClick={act(p.onOpen)}>Open in Contacts</button>
            <button type="button" role="menuitem" style={menuItem} onClick={act(p.onEditConditions)}>Edit conditions…</button>
            <button type="button" role="menuitem" style={menuItem} onClick={act(p.onRename)}>Rename and describe</button>
            <button type="button" role="menuitem" style={menuItem} onClick={act(p.onCopy)}>Duplicate</button>
            <hr style={{ border: 0, borderTop: `1px solid ${color.border.subtle}`, margin: '4px 0' }} />
            <button type="button" role="menuitem" style={menuItem} onClick={act(p.onMoveTop)}>Move to top</button>
            {p.sections.filter((x) => x.id !== p.currentSection).map((x) => (
              <button key={x.id} type="button" role="menuitem" style={menuItem} onClick={act(() => p.onMoveTo(x.id))}>
                Move to {x.name}
              </button>
            ))}
            {p.sections.length > 0 && p.currentSection !== null && (
              <button type="button" role="menuitem" style={menuItem} onClick={act(() => p.onMoveTo(null))}>Move out of its section</button>
            )}
            <hr style={{ border: 0, borderTop: `1px solid ${color.border.subtle}`, margin: '4px 0' }} />
            <button type="button" role="menuitem" style={{ ...menuItem, color: color.danger.base }} onClick={act(p.onDelete)}>Delete…</button>
          </Menu>
        )}
      </span>
    </div>
  );
}

interface DetailProps {
  search: SavedSearch;
  description: string;
  count: number;
  usage: SearchUsage[];
  sectionName: string | null;
  focusName: number;
  confirmingDelete: boolean;
  onAskDelete: () => void;
  onCancelDelete: () => void;
  onDelete: () => void;
  onRename: (name: string, description: string) => void;
  onOpen: () => void;
  onEditConditions: () => void;
  onCopy: () => void;
  onTogglePin: () => void;
  onToggleDashboard: () => void;
  onClose: () => void;
}

function DetailPane(p: DetailProps) {
  const s = p.search;
  const [name, setName] = useState(s.name);
  const [desc, setDesc] = useState(s.description || '');
  const nameRef = useRef<HTMLInputElement>(null);
  // Follow edits that arrive from elsewhere while nothing is typed here.
  useEffect(() => { setName(s.name); }, [s.name]);
  useEffect(() => { setDesc(s.description || ''); }, [s.description]);
  useEffect(() => { if (p.focusName) { nameRef.current?.focus(); nameRef.current?.select(); } }, [p.focusName]);
  const changed = name.trim() !== s.name || desc.trim() !== (s.description || '');
  const save = () => { if (name.trim() && changed) p.onRename(name.trim(), desc.trim()); };

  return (
    <aside
      aria-label={`Details of ${s.name}`}
      data-search-detail
      style={{
        flex: '1 1 260px', maxWidth: 360, minWidth: 0, border: `1px solid ${color.border.subtle}`, borderRadius: radius.md,
        background: color.surface.sunken, padding: space.md,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: space.sm }}>
        <span style={{ fontWeight: 700, fontSize: 15, color: color.text.primary, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{s.name}</span>
        <button type="button" aria-label="Close details" onClick={p.onClose} style={iconBtn()}>×</button>
      </div>

      <div style={label}>Name</div>
      <input ref={nameRef} value={name} aria-label="Name" onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter') save(); }} style={input} />
      <div style={label}>Description</div>
      <input value={desc} aria-label="Description" placeholder="What it's for (optional)" onChange={(e) => setDesc(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter') save(); }} style={input} />
      {changed && (
        <div style={{ display: 'flex', gap: space.xs, marginTop: space.sm }}>
          <Button size="sm" variant="primary" disabled={!name.trim()} onClick={save}>Save name</Button>
          <Button size="sm" variant="ghost" onClick={() => { setName(s.name); setDesc(s.description || ''); }}>Cancel</Button>
        </div>
      )}

      <div style={label}>Conditions</div>
      <div style={{
        background: color.surface.raised, border: `1px solid ${color.border.subtle}`, borderRadius: radius.sm,
        padding: '6px 8px', fontSize: 12, lineHeight: 1.5, color: color.text.primary, overflowWrap: 'anywhere',
      }}>{p.description}</div>
      <div style={label}>Sort</div>
      <div>{s.sortBy ? describeSort(s.sortBy, s.sortDir) : 'The list’s current sort'}</div>
      {p.sectionName && (<><div style={label}>Section</div><div>{p.sectionName}</div></>)}

      <div style={label}>Shows on</div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
          <input type="checkbox" checked={!!s.pinned} onChange={p.onTogglePin} /> ★ Quick bar above the contact list
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
          <input type="checkbox" checked={!!s.onDashboard} onChange={p.onToggleDashboard} /> ▦ Count tile on the Dashboard
        </label>
      </div>

      <div style={label}>Used by</div>
      {p.usage.length ? (
        <ul style={{ margin: 0, paddingLeft: 18 }}>{p.usage.map((u, i) => <li key={i}>{usageLine(u)}</li>)}</ul>
      ) : <div style={{ color: color.text.muted }}>Nothing else uses it.</div>}

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: space.xs, marginTop: space.lg }}>
        <Button size="sm" variant="primary" onClick={p.onOpen}>Open in Contacts · {p.count.toLocaleString()}</Button>
        <Button size="sm" variant="secondary" onClick={p.onEditConditions}>Edit conditions</Button>
        <Button size="sm" variant="secondary" onClick={p.onCopy}>Duplicate</Button>
        {!p.confirmingDelete && <Button size="sm" variant="danger" onClick={p.onAskDelete}>Delete…</Button>}
      </div>

      {p.confirmingDelete && (
        <div role="alertdialog" aria-label={`Delete ${s.name}?`} data-delete-confirm style={{
          marginTop: space.md, padding: space.sm, borderRadius: radius.sm,
          border: `1px solid ${color.danger.base}`, background: color.danger.subtle,
        }}>
          <div style={{ fontWeight: 700, color: color.text.primary }}>Delete “{s.name}”?</div>
          {p.usage.length > 0 ? (
            <div data-delete-warning style={{ fontSize: 12, color: color.danger.base, fontWeight: 600, marginTop: 4 }}>
              ⚠ Used by {p.usage.map(usageLine).join(', ')}. They stop finding anyone (ratio tiles show “—”) until they use another search.
            </div>
          ) : (
            <div style={{ fontSize: 12, color: color.text.secondary, marginTop: 4 }}>Nothing else uses it. This can't be undone.</div>
          )}
          <div style={{ display: 'flex', gap: space.xs, marginTop: space.sm }}>
            <Button size="sm" variant="danger-solid" onClick={p.onDelete}>Delete</Button>
            <Button size="sm" variant="ghost" onClick={p.onCancelDelete}>Cancel</Button>
          </div>
        </div>
      )}
    </aside>
  );
}
