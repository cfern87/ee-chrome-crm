// @vitest-environment node
//
// The release scripts (scripts/*.mjs at the repo root) only run at deploy
// time, so nothing else in the suite loads them. A syntax error there once
// sat unnoticed for five days and failed every nightly deploy (v1.4.184 put a
// raw line break inside a string in package-extension.mjs). This parses each
// one so a broken script fails the normal test run instead.
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const scriptsDir = resolve(__dirname, '../../../scripts');
const scripts = readdirSync(scriptsDir).filter((f) => /\.(mjs|cjs|js)$/.test(f));

describe('release scripts', () => {
  it('finds the deploy script', () => {
    expect(scripts).toContain('package-extension.mjs');
  });

  it.each(scripts)('%s parses', (file) => {
    // node --check parses without running; it throws (non-zero exit) on a syntax error.
    expect(() =>
      execFileSync(process.execPath, ['--check', join(scriptsDir, file)], { stdio: 'pipe' }),
    ).not.toThrow();
  });
});
