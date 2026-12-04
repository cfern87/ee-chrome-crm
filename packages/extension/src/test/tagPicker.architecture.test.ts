// ARCHITECT'S SPEC — the structural contracts of the tag picker.
//
//   A1. One source of truth: the rows, order, hints and selection rules live in
//       one pure module (tagPicker.ts) that both the React dashboard and the
//       non-React Messenger content script can import.
//   A2. One component: every dashboard surface that chooses tags uses
//       <TagPicker>; none lists tags as native <option>s or hand-built chips.
//   A3. One order: a tag sits in the same place in the picker, the Messenger
//       "+ Tag" and every grouped tag list.
//   A4. The floating panel is portalled and sits on its own layer, above
//       overlays and drawers (it opens from inside Advanced search), below toasts.
//   A5. Preferences (sort, recent tags) are synced per user, never per machine.
//   A6. Bulk edits are staged and applied as one write; nothing is written per click.
//   A7. The Messenger panel has one way to add tags ("+ Tag"), now multi-select.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tagPickerRows } from '../tagPicker';
import { quickTagOptions } from '../quickTag';
import { bucketTagsByGroup } from '../tagGrouping';
import { layer } from '../ui/tokens';
import type { Conversation, Tag, TagGroup } from '../storage';

const SRC = join(__dirname, '..');
const read = (rel: string) => readFileSync(join(SRC, rel), 'utf8');
const imports = (src: string) => [...src.matchAll(/^import[^;]*?from\s+'([^']+)'/gms)].map((m) => m[1]);

describe('A1. one pure module for tag-picker logic', () => {
  const src = read('tagPicker.ts');
  // Code only: the comments may name the components that use it.
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

  it('imports no React, no DOM helpers and no chrome APIs, so the content script can use it', () => {
    for (const mod of imports(src)) expect(mod).not.toMatch(/react|dashboard|\/ui\//);
    expect(code).not.toMatch(/\bdocument\.|\bwindow\.|\bchrome\./);
    expect(code).not.toMatch(/<[A-Z][A-Za-z]*[\s/>]/); // no JSX
  });

  it('is what the Messenger "+ Tag" logic is built on', () => {
    expect(imports(read('quickTag.ts'))).toContain('./tagPicker');
  });

  it('is what the React picker is built on', () => {
    expect(imports(read('dashboard/TagPicker.tsx'))).toContain('../tagPicker');
  });
});

describe('A2. every tag-choosing surface uses <TagPicker>', () => {
  const SURFACES = [
    'dashboard/SearchBuilder.tsx',
    'dashboard/ContactDetail.tsx',
    'dashboard/BulkTagEditor.tsx',
    'dashboard/PresetActionsSettings.tsx',
    'dashboard/AutomationsPanel.tsx',
    'dashboard/FollowUps.tsx',
    'dashboard/Campaigns.tsx',
    'dashboard/SettingsPanel.tsx',
  ];

  for (const file of SURFACES) {
    it(`${file} renders <TagPicker>`, () => {
      const src = read(file);
      expect(imports(src)).toContain('./TagPicker');
      expect(src).toMatch(/<TagPicker\b/);
    });
  }

  it('no surface lists tags as native <option>s', () => {
    // `tags.map(…<option`, `tagList.map(…`, `tags.slice().sort(…).map(…`, `f.stages.map(…`.
    // (A single-choice group's own dropdown on the contact card is a field, not a tag list, and stays.)
    const tagOptions = /\b(tags|tagList|stages)(\.slice\(\)\.sort\([^)]*\))?\.map\(\(\s*(t|tag|s)\s*(,\s*i\s*)?\)\s*=>\s*\(?\s*<option/;
    for (const file of SURFACES) expect({ file, match: tagOptions.test(read(file)) }).toEqual({ file, match: false });
  });

  it('the bulk pane uses the bulk editor rather than a button per tag', () => {
    const app = read('dashboard/DashboardApp.tsx');
    expect(app).toMatch(/<BulkTagEditor\b/);
    expect(app).not.toMatch(/handleBulkAssignTag|handleBulkRemoveTag|bulkTagMenu/);
  });

  it('the search builder no longer carries its own Group/Ungroup preference', () => {
    expect(read('dashboard/SearchBuilder.tsx')).not.toMatch(/useSearchTagGrouping|SEARCH_TAGS_GROUPED_KEY/);
    expect(read('dashboard/Campaigns.tsx')).not.toMatch(/useSearchTagGrouping/);
  });
});

describe('A3. one order everywhere', () => {
  const group = (id: string, order: number): TagGroup => ({ id, name: id, order, createdAt: order });
  const groups = { b: group('b', 2), a: group('a', 1), dead: group('dead', 0) };
  const tags: Record<string, Tag> = {
    t1: { id: 't1', name: 'One', color: '#000', groupId: 'b', createdAt: 1 },
    t2: { id: 't2', name: 'Two', color: '#000', groupId: 'a', order: 5, createdAt: 2 },
    t3: { id: 't3', name: 'Three', color: '#000', groupId: 'a', order: 1, createdAt: 3 },
    t4: { id: 't4', name: 'Four', color: '#000', createdAt: 4 },
    t5: { id: 't5', name: 'Five', color: '#000', groupId: 'deleted-group', createdAt: 0 },
  };
  delete (groups as Record<string, TagGroup>).dead;
  const conv: Conversation = { id: 'c', participantName: '', participantId: 'c', lastMessage: '', lastMessageTime: 0, tags: [], archived: false, createdAt: 0, updatedAt: 0 };

  it('the picker, the grouped tag lists and the Messenger "+ Tag" agree', () => {
    const picker = tagPickerRows({ tags, groups }).map((r) => r.tag.id);
    const lists = bucketTagsByGroup(Object.values(tags), groups).flatMap((b) => b.tags.map((t) => t.id));
    const panel = quickTagOptions(conv, tags, groups, '').map((o) => o.tag.id);
    expect(picker).toEqual(['t3', 't2', 't1', 't5', 't4']);
    expect(lists).toEqual(picker);
    expect(panel).toEqual(picker);
  });

  it('and agree on search ranking', () => {
    const picker = tagPickerRows({ tags, groups, query: 'o' }).map((r) => r.tag.id);
    const panel = quickTagOptions(conv, tags, groups, 'o').map((o) => o.tag.id);
    expect(panel).toEqual(picker);
  });
});

describe('A4. the floating panel', () => {
  const src = read('dashboard/TagPicker.tsx');

  it('has its own layer above overlays and drawers and below toasts', () => {
    expect(layer.menu).toBeGreaterThan(layer.drawer);
    expect(layer.menu).toBeGreaterThan(layer.overlay);
    expect(layer.menu).toBeLessThan(layer.toast);
  });

  it('is portalled to the page and positioned fixed on that layer, so no scrolling column clips it', () => {
    expect(src).toMatch(/createPortal\(/);
    expect(src).toMatch(/position:\s*'fixed'[^}]*zIndex:\s*layer\.menu/s);
  });

  it('repositions on scroll and resize, and closes on an outside press', () => {
    expect(src).toMatch(/addEventListener\('scroll'[^)]*true\)/);
    expect(src).toMatch(/addEventListener\('resize'/);
    expect(src).toMatch(/addEventListener\('mousedown'/);
  });
});

describe('A5. picker preferences sync with the user', () => {
  it('stores sort and recent tags as synced preferences', () => {
    const src = read('dashboard/TagPicker.tsx');
    expect(src).toMatch(/useSyncedPref<[^>]*>\(TAG_PICKER_SORT_PREF/);
    expect(src).toMatch(/useSyncedPref<[^>]*>\(RECENT_TAGS_PREF/);
    expect(src).not.toMatch(/localStorage/);
  });

  it('lists them with the other dashboard preferences', () => {
    const prefs = read('ui/prefs.ts');
    expect(prefs).toContain("'tagPickerRecent'");
    expect(prefs).toContain("'tagPickerSort'");
  });
});

describe('A6. bulk edits are staged, then written once', () => {
  it('the bulk editor writes only from its Apply handler', () => {
    const src = read('dashboard/BulkTagEditor.tsx');
    expect(src).toMatch(/bulkTagMutations\(/);
    expect(src.match(/onApply\(/g)?.length).toBe(1);
  });
});

describe('A7. the Messenger panel', () => {
  const content = read('content.ts');

  it('draws "+ Tag" from the shared rows and keeps it open between picks', () => {
    expect(content).toMatch(/quickTagRows\(/);
    expect(content).toMatch(/quickTagToggle\(/);
    expect(content).toMatch(/quickTagCreate\(/);
  });

  it('no longer has a second "Add existing tag" section', () => {
    expect(content).not.toContain("'Add existing tag'");
    expect(content).not.toContain('fb-crm-tag-search');
  });

  it('creates tags only from the "+ Tag" search — no separate "Create new tag" section', () => {
    expect(content).not.toContain("'Create new tag'");
    expect(content).not.toMatch(/fb-crm-create|fb-crm-new-name|newTagDraft/);
  });
});

describe('A8. the contact card creates tags only from its picker', () => {
  it('has no separate new-tag row', () => {
    expect(read('dashboard/ContactDetail.tsx')).not.toMatch(/NewTagRow/);
    expect(read('dashboard/ContactExtras.tsx')).not.toMatch(/export function NewTagRow/);
  });
});
