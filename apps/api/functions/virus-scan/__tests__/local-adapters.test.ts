import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EICAR_SIGNATURE, makeLocalS3Scan, makeLocalScanner } from '../adapters/local';
let dir: string;
let quarantine: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-'));
  quarantine = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-q-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(quarantine, { recursive: true, force: true });
});
describe('local scanner', () => {
  it('flags EICAR as infected, other bytes as clean, missing as error', async () => {
    fs.mkdirSync(path.join(dir, 'k'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'k/eicar.pdf'), EICAR_SIGNATURE);
    fs.writeFileSync(path.join(dir, 'k/ok.pdf'), '%PDF-1.4 hello');
    const scanner = makeLocalScanner(dir);
    expect((await scanner.scan('b', 'k/eicar.pdf')).outcome).toBe('infected');
    expect((await scanner.scan('b', 'k/ok.pdf')).outcome).toBe('clean');
    expect((await scanner.scan('b', 'k/missing.pdf')).outcome).toBe('error');
    expect((await scanner.scan('b', '../x')).outcome).toBe('error');
  });
});
describe('local quarantine', () => {
  it('copies to the quarantine dir and deletes the original', async () => {
    fs.mkdirSync(path.join(dir, 'k'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'k/a.pdf'), 'bad');
    const s3 = makeLocalS3Scan(dir, quarantine);
    await s3.copyToQuarantine('b', 'k/a.pdf');
    await s3.deleteObject('b', 'k/a.pdf');
    expect(fs.existsSync(path.join(dir, 'k/a.pdf'))).toBe(false);
    expect(fs.readFileSync(path.join(quarantine, 'k/a.pdf'), 'utf8')).toBe('bad');
  });
});
