// The in-page panel's card for a one-tag funnel, and the bits of funnel chrome
// around it (the ⋯ menu, the hidden-funnels footer line).
//
// The card used to be a row of stage boxes over Back / Custom / Next buttons,
// each named for the stage it moved to. That read badly three ways at once:
// the read-only boxes looked like buttons; the Next button wore the same solid
// accent as the current stage, and a stage called "Archive" turned it into what
// looked like an "archive this contact" action; and "Custom" was a mode switch
// nobody could name. The redesign separates DISPLAY from CONTROLS:
//
//   Step 3 of 4 · 2 days          ← where they are, as a sentence
//   Emoji on recovery message     ← the current stage, in words
//   ▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬░░░░░          ← a thin, unlabeled progress track
//   [ ✓ Done — next: Archive ]    ← the one main button
//   ← Back      All stages ▾      ← quiet links
//
// "Done — next:" frames a stage name as a destination, never as a verb. The
// stage list behind "All stages" replaces the Custom mode: picking a row moves
// there, no mode to enter or cancel. Every move offers Undo for a while.
//
// Plain module, no React — content.ts is built without the React plugin.

import { escapeHtml } from './escape';
import { neighbourStages, type FunnelView } from './funnel';

const DAY = 24 * 60 * 60 * 1000;

/** How long the contact has been at their stage: "today", "1 day", "5 days", "3 weeks". '' when unknown. */
export function timeInStage(at: number | undefined, now: number): string {
  if (!at || at > now + DAY) return '';
  const days = Math.floor((now - at) / DAY);
  if (days < 1) return 'today';
  if (days < 14) return `${days} day${days === 1 ? '' : 's'}`;
  const weeks = Math.floor(days / 7);
  if (weeks < 9) return `${weeks} weeks`;
  return `${Math.floor(days / 30)} months`;
}

/** The last move on this funnel, offered back as Undo. `from` '' = they were not started. */
export interface FunnelUndo {
  groupId: string;
  from: string;
  to: string;
  text: string;
}

export interface StepperCardOptions {
  /** The "All stages" list is open. */
  stagesOpen: boolean;
  /** An undoable move on THIS funnel, or null. */
  undo: FunnelUndo | null;
  now: number;
}

/** The one-tag funnel card. Every move button carries data-step-group/from/to (stepEditsFor). */
export function stepperCardHtml(view: FunnelView, accent: string, opts: StepperCardOptions): string {
  const groupId = escapeHtml(view.group.id);
  const groupName = escapeHtml(view.group.name);
  const total = view.stages.length;
  const at = view.currentIndex;
  const current = view.stages[at];
  const fromId = escapeHtml(current?.id ?? '');
  const { back, forward } = neighbourStages(view);
  const move = (toId: string) => `data-step-group="${groupId}" data-step-from="${fromId}" data-step-to="${escapeHtml(toId)}"`;

  const since = current ? timeInStage(view.heldAt?.[at], opts.now) : '';
  const status = current
    ? `Step ${at + 1} of ${total}${since ? ` · ${since}` : ''}`
    : `Not started · ${total} step${total === 1 ? '' : 's'}`;
  const stageName = current ? escapeHtml(current.name) : 'Not in this funnel yet';

  // Decorative: the sentence above says the same thing to a screen reader.
  const track = view.stages.map((s, i) => {
    const cls = i < at ? ' fb-crm-funnel__seg--passed' : i === at ? ' fb-crm-funnel__seg--current' : '';
    return `<span class="fb-crm-funnel__seg${cls}" title="${i + 1}. ${escapeHtml(s.name)}"></span>`;
  }).join('');

  const primary = forward
    ? `<button class="fb-crm-funnel__primary" ${move(forward.id)} title="Move to ${escapeHtml(forward.name)} (step ${at + 2} of ${total})">${
        current ? '✓ Done — next: ' : 'Start: '}<span class="fb-crm-funnel__primary-name">${escapeHtml(forward.name)}</span></button>`
    : `<div class="fb-crm-funnel__final">✓ Final step reached</div>`;

  const backLink = back
    ? `<button class="fb-crm-funnel__link fb-crm-funnel__back" ${move(back.id)} title="Move back to ${escapeHtml(back.name)}">← Back</button>`
    : '<span></span>';
  const stagesToggle = `<button class="fb-crm-funnel__link fb-crm-funnel__all" data-funnel-stages="${groupId}" aria-expanded="${opts.stagesOpen}" title="See every step of ${groupName} and jump to one">All stages ${opts.stagesOpen ? '▴' : '▾'}</button>`;

  const list = opts.stagesOpen
    ? `<ol class="fb-crm-funnel__list" aria-label="Steps of ${groupName}">${view.stages.map((s, i) => {
        const here = i === at;
        const name = `${i + 1}. ${escapeHtml(s.name)}`;
        return here
          ? `<li><span class="fb-crm-funnel__list-item fb-crm-funnel__list-item--current" aria-current="step"><span class="fb-crm-funnel__list-mark" aria-hidden="true">✓</span>${name}</span></li>`
          : `<li><button class="fb-crm-funnel__list-item" ${move(s.id)} title="Move to ${escapeHtml(s.name)}"><span class="fb-crm-funnel__list-mark" aria-hidden="true"></span>${name}</button></li>`;
      }).join('')}</ol>`
    : '';

  const undo = opts.undo && opts.undo.groupId === view.group.id
    ? `<div class="fb-crm-funnel__undo" role="status">${escapeHtml(opts.undo.text)}
        <button class="fb-crm-funnel__link" data-funnel-undo="${groupId}" data-undo-at="${escapeHtml(opts.undo.to)}" data-undo-back-to="${escapeHtml(opts.undo.from)}">Undo</button></div>`
    : '';

  return `
    <div class="fb-crm-funnel-card" data-funnel-bar="${groupId}" role="group" style="--fb-crm-funnel-accent:${accent}" aria-label="${groupName}: ${escapeHtml(status)}, ${stageName}">
      <div class="fb-crm-funnel__status">${escapeHtml(status)}</div>
      <div class="fb-crm-funnel__current"${current ? ` title="${stageName}"` : ''}>${stageName}</div>
      <div class="fb-crm-funnel__track" aria-hidden="true">${track}</div>
      ${primary}
      <div class="fb-crm-funnel__secondary">${backLink}${stagesToggle}</div>
      ${undo}${list}
    </div>`;
}

/** The ⋯ button on a funnel's title row; `open` draws its menu under the row (funnelMenuHtml). */
export function funnelMenuButtonHtml(groupId: string, groupName: string, open: boolean): string {
  return `<button class="fb-crm-funnel__icon fb-crm-funnel__more" data-funnel-menu="${escapeHtml(groupId)}" aria-expanded="${open}" aria-haspopup="true" title="More for ${escapeHtml(groupName)}" aria-label="More for ${escapeHtml(groupName)}">⋯</button>`;
}

/**
 * The ⋯ menu: hide (tags kept) and remove (tags cleared — the latter still goes
 * through its confirm row). Remove only when they hold a stage to clear. Drawn
 * inline, not as an overlay, so the narrow panel never clips it.
 */
export function funnelMenuHtml(groupId: string, groupName: string, canRemove: boolean): string {
  const id = escapeHtml(groupId);
  const name = escapeHtml(groupName);
  return `
    <div class="fb-crm-funnel__menu" role="menu" aria-label="${name} options">
      <button class="fb-crm-funnel__menu-item" role="menuitem" data-funnel-hide="${id}" title="Its tags are kept; Show brings it back">Hide for this contact</button>
      ${canRemove ? `<button class="fb-crm-funnel__menu-item fb-crm-funnel__menu-item--danger" role="menuitem" data-funnel-remove="${id}" title="Clears this funnel's tags from the contact">Remove from funnel…</button>` : ''}
    </div>`;
}

/** The one line standing in for the funnels hidden on this contact. '' when none are. */
export function hiddenFunnelsToggleHtml(count: number, shown: boolean): string {
  if (count <= 0) return '';
  const what = `${count} hidden funnel${count === 1 ? '' : 's'}`;
  return `<button class="fb-crm-funnel__link fb-crm-funnel__hidden-toggle" data-funnel-hidden-toggle="1" aria-expanded="${shown}">${what} · ${shown ? 'Hide list' : 'Show'}</button>`;
}
