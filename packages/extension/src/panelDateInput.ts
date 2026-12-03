// The panel's date boxes: typed or picked from the browser's calendar icon.
//
// A date input reports a value (and fires `change`) while the year is still being
// typed: "2", then "20", read as the years 0002 and 0020. Saving or redrawing on
// `change` therefore takes the field away after one digit. So a typed date is
// committed when the user is done (Enter or leaving the field), and only a date
// picked from the calendar is committed straight away.

export interface DateInputHooks {
  /** The field is in use: hold off redraws, which would replace it. */
  hold: () => void;
  /** Done with the field; a held redraw may run. */
  release: () => void;
  /** The user has finished entering a date. Check `isUsableDate` first. */
  commit: () => void;
  /** Enter was pressed, after `commit`. */
  enter?: () => void;
}

/** Empty, or a whole date within the field's min..max. Half-typed is neither. */
export function isUsableDate(el: HTMLInputElement): boolean {
  if (el.validity?.badInput) return false;
  const v = el.value;
  if (!v) return true;
  // Compared only at equal length: a six-digit year sorts wrong as text.
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  return !(el.min && v < el.min) && !(el.max && v > el.max);
}

export function wireDateInput(el: HTMLInputElement, hooks: DateInputHooks): void {
  let typing = false;
  const finish = () => {
    typing = false;
    hooks.commit();
    hooks.release();
  };

  el.addEventListener('focus', () => hooks.hold());
  // Includes the calendar icon: what changes next was picked, not typed.
  el.addEventListener('click', () => { typing = false; hooks.hold(); });
  el.addEventListener('keydown', e => {
    if (e.key === 'Tab') return; // blur finishes it
    if (e.key === 'Escape') { hooks.release(); return; }
    // Keep Facebook's single-key shortcuts away from the digits.
    e.stopPropagation();
    if (e.key === 'Enter') {
      e.preventDefault();
      finish();
      hooks.enter?.();
      return;
    }
    typing = true;
    hooks.hold();
  });
  for (const type of ['keypress', 'keyup'] as const) el.addEventListener(type, e => e.stopPropagation());
  el.addEventListener('change', () => { if (!typing) finish(); });
  el.addEventListener('blur', () => {
    // A redraw removing the field also blurs it; that is not the user leaving.
    setTimeout(() => {
      if (!el.isConnected) return;
      if (typing) finish();
      else hooks.release();
    }, 0);
  });
}
