// "Does an archived contact count here?" has one answer, in archiveScope.ts.
//
// It used to be written out wherever it was needed, and a screen that was built
// without writing it (Follow-ups) silently included archived contacts. The
// second half of this file fails when a new hand-written check appears.

import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, it, expect } from 'vitest';
import { isInScope, contactsInScope, type ArchiveScope } from './archiveScope';

const active = { id: 'a', archived: false };
const legacy = { id: 'l' } as { id: string; archived?: boolean };
const archived = { id: 'z', archived: true };
const ids = (scope?: ArchiveScope) => contactsInScope([active, legacy, archived], scope).map((c) => c.id);

describe('archive scope', () => {
  it('leaves archived contacts out unless asked for', () => {
    expect(ids()).toEqual(['a', 'l']);
    expect(ids('active')).toEqual(['a', 'l']);
    expect(isInScope(archived)).toBe(false);
  });

  it('offers archived-only and everyone as explicit choices', () => {
    expect(ids('archived')).toEqual(['z']);
    expect(ids('all')).toEqual(['a', 'l', 'z']);
  });

  it('treats a scope it does not know as active only', () => {
    expect(ids('' as ArchiveScope)).toEqual(['a', 'l']);
    expect(ids('someday' as ArchiveScope)).toEqual(['a', 'l']);
  });
});

// Reads of `.archived` that do NOT decide who is in scope. Anything that does
// belongs in isInScope / contactsInScope, not in this list.
const NOT_SCOPING: Record<string, string[]> = {
  // Campaigns have their own archived flag.
  'background.ts': ['!!c.archived === archived', 'c.archived = archived', 'request.payload.archived'],
  'campaigns.ts': ['archived: !!c.archived,', 'if (c.archived) continue;'],
  'dashboard/Campaigns.tsx': ['campaigns.filter((c) => c.archived)', 'showArchived', 'target.archived', 'campaign.archived'],
  // Reading, writing or reporting the flag itself.
  'automations.ts': ["m.archived ? 'archived' : 'unarchived'"],
  'contacts.ts': ['merged.archived = present.every'],
  'csv.ts': ["c.archived ? 'yes' : 'no'"],
  'dashboard/ContactDetail.tsx': ["conv.archived ? 'Unarchive' : 'Archive'"],
  'dashboard/DashboardApp.tsx': ['archived: !conv.archived', 'campaigns.filter((c) => !c.archived'],
  'history.ts': ['prev.archived !== !!next.archived'],
  'mutations.ts': ['conv.archived === m.archived', 'archived: m.archived'],
  'search.ts': ["cond.field === 'archived' ? !!conv.archived"],
  'webhooks.ts': ["'contact.archived'", 'archived: !!c.archived', 'before.archived !== !!after.archived', 'after.archived ?'],
};

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return e.name === 'test' ? [] : sources(path);
    return /\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [path] : [];
  });
}

describe('no hand-written archive checks', () => {
  it('decides who is in scope only through archiveScope.ts', () => {
    // vitest runs from the extension package.
    const root = join(process.cwd(), 'src');
    const stray: string[] = [];
    for (const path of sources(root)) {
      const file = relative(root, path).replace(/\\/g, '/');
      if (file === 'archiveScope.ts') continue;
      readFileSync(path, 'utf8').split(/\r?\n/).forEach((line, i) => {
        const code = line.trim();
        if (!/\.archived\b/.test(code) || code.startsWith('//') || code.startsWith('*')) return;
        if (!(NOT_SCOPING[file] || []).some((ok) => code.includes(ok))) stray.push(`${file}:${i + 1}  ${code}`);
      });
    }
    // To fix: use isInScope / contactsInScope from archiveScope.ts.
    expect(stray).toEqual([]);
  });
});
