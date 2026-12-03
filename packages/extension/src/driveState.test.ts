// Security review B9: the Drive implicit-flow fallback checks `state`.
import { describe, it, expect } from 'vitest';
import { redirectStateMatches } from './drive';

const R = 'https://abc.chromiumapp.org/';

describe('security: Drive OAuth state', () => {
  it('accepts only the state we sent', () => {
    expect(redirectStateMatches(`${R}#access_token=t&state=s1&expires_in=3600`, 's1')).toBe(true);
    expect(redirectStateMatches(`${R}?error=access_denied&state=s1`, 's1')).toBe(true);
    expect(redirectStateMatches(`${R}#access_token=t&state=other`, 's1')).toBe(false);
    expect(redirectStateMatches(`${R}#access_token=t`, 's1')).toBe(false);
    expect(redirectStateMatches(`${R}#access_token=t&state=`, '')).toBe(false);
  });

  it('the implicit flow sends a state and checks it before reading the token', async () => {
    const { readFileSync } = await import('fs');
    const { resolve } = await import('path');
    const src = readFileSync(resolve(__dirname, 'drive.ts'), 'utf8').replace(/\r\n/g, '\n');
    const fn = src.slice(src.indexOf('async function runImplicitFlow'));
    expect(fn).toMatch(/\bstate,\n/);
    expect(fn.indexOf('redirectStateMatches(redirect, state)')).toBeGreaterThan(-1);
    expect(fn.indexOf('redirectStateMatches(redirect, state)')).toBeLessThan(fn.indexOf("frag.get('access_token')"));
  });
});
