/**
 * Guard: the unlinked-patient RLS opt-in (`normalizeAuthContextAllowingUnlinkedPatient`)
 * may be referenced ONLY by the auth adapter. Any other production source
 * under apps/api/functions or apps/api/harness using it fails this test.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

const OPT_IN = 'normalizeAuthContextAllowingUnlinkedPatient';
const API_ROOT = resolve(__dirname, '..', '..', '..');
const ALLOWED = [['functions', 'auth', 'adapters', 'pg.ts'].join(sep)];

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist') continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|tsx|js|mjs)$/.test(name) && !/\.test\.ts$/.test(name)) out.push(full);
  }
  return out;
}

describe('unlinked-patient RLS opt-in usage', () => {
  it('is referenced only by the auth adapter', () => {
    const files = [...walk(join(API_ROOT, 'functions')), ...walk(join(API_ROOT, 'harness'))];
    expect(files.length).toBeGreaterThan(10); // the scan really ran
    const users = files
      .filter((f) => readFileSync(f, 'utf8').includes(OPT_IN))
      .map((f) => relative(API_ROOT, f));
    expect(users).toEqual(ALLOWED);
  });
});
