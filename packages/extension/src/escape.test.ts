// @vitest-environment jsdom
// Security review B1/B2/B6/B10: output encoding for the string-built panel.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { escapeHtml, safeColor, safeHref, isSafeId, isHexColor } from './escape';
import { readableFill, chipOutline, tint, FALLBACK_FILL } from './ui/contrast';
import { sanitizeColors } from './storage';

describe('security: escapeHtml', () => {
  it('escapes all five significant characters', () => {
    expect(escapeHtml(`&<>"'`)).toBe('&amp;&lt;&gt;&quot;&#39;');
    expect(escapeHtml(null)).toBe('');
    expect(escapeHtml(42)).toBe('42');
  });

  it('keeps any string intact as exactly one attribute value', () => {
    const samples = [
      'x" onmouseover="alert(1)',
      "x' onfocus='1",
      '"><img src=x onerror=alert(1)>',
      'Leads" style="position:fixed;inset:0" data-preset="evil',
      'plain & simple <b>',
    ];
    for (let i = 0; i < 200; i++) {
      samples.push(Array.from({ length: 12 }, () => String.fromCharCode(32 + Math.floor(Math.random() * 95))).join(''));
    }
    for (const s of samples) {
      const host = document.createElement('div');
      host.innerHTML = `<b title="${escapeHtml(s)}" data-x='${escapeHtml(s)}'>${escapeHtml(s)}</b>`;
      const b = host.querySelector('b')!;
      expect(host.children.length).toBe(1);
      expect(b.getAttributeNames().sort()).toEqual(['data-x', 'title']);
      expect(b.getAttribute('title')).toBe(s);
      expect(b.getAttribute('data-x')).toBe(s);
      expect(b.textContent).toBe(s);
    }
  });
});

describe('security: colours', () => {
  it('safeColor passes hex and replaces everything else', () => {
    expect(safeColor('#AABBCC')).toBe('#AABBCC');
    expect(safeColor('#abc')).toBe('#abc');
    expect(safeColor('red" x="1')).toBe('#6b7280');
    expect(safeColor('url(javascript:1)', '#000')).toBe('#000');
    expect(isHexColor('#12345')).toBe(false);
  });

  it('readableFill never echoes an unparseable colour', () => {
    const evil = 'red" onmouseover="alert(1)';
    expect(readableFill(evil).fill).not.toContain('"');
    expect(readableFill(evil).fill).toMatch(/^#[0-9a-f]{6}$/i);
    expect(readableFill('#ffffff').fill).toMatch(/^#/);
    expect(chipOutline(evil)).not.toContain('"');
    expect(tint(evil, 0.5)).toBe('#ffffff');
    expect(tint(evil, 0.5, 'nope')).toBe(FALLBACK_FILL);
  });

  it('sanitizeColors fixes bad colours only, and copies only when needed', () => {
    const ok = { a: { color: '#123456' } };
    expect(sanitizeColors(ok, '#000000')).toBe(ok);
    const bad = { a: { color: '#123456' }, b: { color: 'x" y="' } };
    const out = sanitizeColors(bad, '#000000');
    expect(out.b.color).toBe('#000000');
    expect(out.a).toBe(bad.a);
    expect(bad.b.color).toBe('x" y="');
    const groups = sanitizeColors({ g: { color: '<b>' } as { color?: string } });
    expect('color' in groups.g).toBe(false);
  });
});

describe('security: safeHref / isSafeId', () => {
  it('allows http(s) and mailto only', () => {
    expect(safeHref('https://www.facebook.com/x')).toBe('https://www.facebook.com/x');
    expect(safeHref('mailto:a@b.co')).toBe('mailto:a@b.co');
    for (const bad of ['javascript:alert(1)', ' JaVaScRiPt:alert(1)', 'data:text/html,x', 'vbscript:x', '/relative', '', null]) {
      expect(safeHref(bad)).toBeUndefined();
    }
  });

  it('refuses prototype keys and odd characters as ids', () => {
    expect(isSafeId('123456789')).toBe(true);
    expect(isSafeId('vanity.name')).toBe(true);
    expect(isSafeId('c1|t1|100')).toBe(true);
    for (const bad of ['__proto__', 'constructor', 'a"b', 'a b', '', 'x'.repeat(201), 5]) {
      expect(isSafeId(bad)).toBe(false);
    }
  });
});

describe('security: panel markup (static)', () => {
  const src = readFileSync(resolve(__dirname, 'content.ts'), 'utf8');

  it('has no DOM-round-trip escaper left', () => {
    expect(src).not.toMatch(/d\.textContent = s; return d\.innerHTML/);
  });

  it('never puts a raw name, label, id or colour inside a quoted attribute', () => {
    const offenders: string[] = [];
    const re = /="\$\{([^}]*)\}/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src))) {
      const expr = m[1].trim();
      if (!/\.(name|label|color|id|title|blocked|description)\b/.test(expr)) continue;
      if (/^(escapeHtml|escapeAttr|safeColor|cssAttrValue|chipStyle|chipFillStyle|chipTitle|chipClass)\(/.test(expr)) continue;
      // Comparisons produce true/false, never the value itself.
      if (/===|!==/.test(expr)) continue;
      offenders.push(`${src.slice(0, m.index).split('\n').length}: ${expr}`);
    }
    expect(offenders).toEqual([]);
  });
});
