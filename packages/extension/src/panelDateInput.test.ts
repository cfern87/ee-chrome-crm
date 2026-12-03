// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { isUsableDate, wireDateInput } from './panelDateInput';

function setup() {
  const el = document.createElement('input');
  el.type = 'date';
  el.min = '2026-01-01';
  el.max = '2031-12-31';
  document.body.appendChild(el);
  const hooks = { hold: vi.fn(), release: vi.fn(), commit: vi.fn(), enter: vi.fn() };
  wireDateInput(el, hooks);
  const key = (k: string) => {
    const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true });
    el.dispatchEvent(e);
    return e;
  };
  const change = () => el.dispatchEvent(new Event('change'));
  return { el, hooks, key, change };
}

afterEach(() => { document.body.innerHTML = ''; vi.useRealTimers(); });

describe('panel date input', () => {
  it('lets digits through, and keeps them from the page', () => {
    const { key } = setup();
    const page = vi.fn();
    document.body.addEventListener('keydown', page);
    expect(key('2').defaultPrevented).toBe(false);
    expect(page).not.toHaveBeenCalled();
    document.body.removeEventListener('keydown', page);
  });

  it('does not commit while the year is still being typed', () => {
    vi.useFakeTimers();
    const { el, hooks, key, change } = setup();
    el.focus();
    key('2');
    change();
    expect(hooks.commit).not.toHaveBeenCalled();
    el.blur();
    vi.runAllTimers();
    expect(hooks.commit).toHaveBeenCalledTimes(1);
    expect(hooks.release).toHaveBeenCalled();
  });

  it('commits a calendar pick at once, even after typing', () => {
    const { el, hooks, key, change } = setup();
    key('2');
    el.click();
    change();
    expect(hooks.commit).toHaveBeenCalledTimes(1);
  });

  it('commits on Enter', () => {
    const { hooks, key } = setup();
    key('Enter');
    expect(hooks.commit).toHaveBeenCalledTimes(1);
    expect(hooks.enter).toHaveBeenCalledTimes(1);
  });

  it('ignores the blur from a redraw removing the field', () => {
    vi.useFakeTimers();
    const { el, hooks, key } = setup();
    key('2');
    el.dispatchEvent(new Event('blur'));
    el.remove();
    vi.runAllTimers();
    expect(hooks.commit).not.toHaveBeenCalled();
  });

  it('accepts only empty or a whole date in range', () => {
    const { el } = setup();
    expect(isUsableDate(el)).toBe(true);
    el.value = '2027-03-19';
    expect(isUsableDate(el)).toBe(true);
    el.value = '0002-03-19';
    expect(isUsableDate(el)).toBe(false);
  });
});
