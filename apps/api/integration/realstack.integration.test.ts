/**
 * Real-stack server (apps/api/realstack/server.ts) against REAL PostgreSQL +
 * Redis: real session lookup (no dev: tokens), presign -> PUT -> confirm ->
 * local scan (clean + EICAR quarantine), and SSE delivery of a chat message.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Redis } from 'ioredis';
import type { Pool } from '@postopcare/common';
import { createRedisClient } from '../functions/auth/adapters/redis';
import {
  LOCAL_FILES_PREFIX,
  localSigningSecret,
  signLocalFileQuery,
} from '../functions/followup/adapters/fs-storage';
import { EICAR_SIGNATURE } from '../functions/virus-scan/adapters/local';
import { startRealStack, type RealStack } from '../realstack/server';
import { ADMIN_URL, APP_URL, REDIS_URL, VIRTUAL_HOSPITAL_ID, makeAdminPool } from './db';
import { cleanWorld, seedWorld, type World } from './world';
const PORT = 20000 + Math.floor(Math.random() * 20000);
const BASE = `http://localhost:${PORT}`;
let admin: Pool;
let redis: Redis;
let w: World;
let stack: RealStack;
let storageDir: string;
let quarantineDir: string;
const tokens = {
  patient: randomBytes(16).toString('hex'),
  doctor: randomBytes(16).toString('hex'),
};
const auth = (t: string) => ({ authorization: `Bearer ${t}` });
async function api(method: string, p: string, token: string, body?: unknown) {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: { ...auth(token), 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
}
async function waitFor<T>(fn: () => Promise<T | null | undefined>, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 100));
  }
}
async function upload(rowId: string, filename: string, bytes: Buffer) {
  const pre = await api('POST', `/followup/rows/${rowId}/attachments/presign`, tokens.patient, {
    filename,
    mimeType: 'application/pdf',
    fileSizeBytes: bytes.length,
  });
  expect(pre.status).toBe(201);
  const put = await fetch(pre.json.data.uploadUrl, {
    method: 'PUT',
    headers: { 'content-type': 'application/pdf' },
    body: bytes,
  });
  expect(put.status).toBe(200);
  const confirm = await api('POST', `/followup/rows/${rowId}/attachments/confirm`, tokens.patient, {
    objectKey: pre.json.data.objectKey,
    filename,
  });
  expect(confirm.status).toBe(201);
  expect(confirm.json.data.scanStatus).toBe('pending');
  return {
    objectKey: pre.json.data.objectKey as string,
    attachmentId: confirm.json.data.attachmentId as string,
  };
}
async function scanStatus(rowId: string, attachmentId: string, final = true) {
  const list = await api('GET', `/followup/rows/${rowId}/attachments`, tokens.patient);
  const a = (list.json.data.attachments as { id: string; scanStatus: string }[]).find(
    (x) => x.id === attachmentId
  );
  return final && a?.scanStatus === 'pending' ? null : (a?.scanStatus ?? null);
}
beforeAll(async () => {
  admin = makeAdminPool();
  redis = createRedisClient(REDIS_URL);
  w = await seedWorld(admin, 'rstack');
  storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rstack-'));
  quarantineDir = `${storageDir}-quarantine`;
  Object.assign(process.env, {
    DATABASE_URL: APP_URL,
    REDIS_URL,
    PG_ADMIN_URL: ADMIN_URL,
    STORAGE_DIR: storageDir,
    QUARANTINE_DIR: quarantineDir,
  });
  await redis.set(
    `session:${tokens.patient}`,
    JSON.stringify({ userId: w.patientUserA, role: 'patient', patientId: w.patientA }),
    'EX',
    600
  );
  await redis.set(
    `session:${tokens.doctor}`,
    JSON.stringify({ userId: w.doctor1, role: 'doctor', patientId: null }),
    'EX',
    600
  );
  stack = await startRealStack(PORT, { ...process.env, EVALUATOR_INTERVAL_MS: '3600000' });
});
afterAll(async () => {
  await stack?.close();
  await cleanWorld(admin, w);
  await redis.del(`session:${tokens.patient}`, `session:${tokens.doctor}`);
  redis.disconnect();
  await admin.end();
  fs.rmSync(storageDir, { recursive: true, force: true });
  fs.rmSync(quarantineDir, { recursive: true, force: true });
});
describe('real-stack server', () => {
  it('resolves principals only from real sessions (no dev: tokens)', async () => {
    expect((await api('GET', '/followup/rows', 'dev:x:admin:')).status).toBe(401);
    expect((await api('GET', '/followup/rows', 'unknown-token')).status).toBe(401);
    expect((await api('GET', '/followup/rows', tokens.patient)).status).toBe(200);
    expect((await fetch(`${BASE}/events`)).status).toBe(401);
  });
  it('uploads: clean file ends clean, EICAR ends quarantined; bad PUTs are refused', async () => {
    const created = await api('POST', '/followup/rows', tokens.patient, {
      ppDate: '2026-08-01',
      engagementHospitalId: VIRTUAL_HOSPITAL_ID,
      labValues: { hb: 10.2 },
    });
    expect(created.status).toBe(201);
    const rowId = created.json.data.id as string;
    const ok = await upload(rowId, 'report.pdf', Buffer.from('%PDF-1.4 clean'));
    expect(await waitFor(() => scanStatus(rowId, ok.attachmentId))).toBe('clean');
    expect(fs.existsSync(path.join(storageDir, ok.objectKey))).toBe(true);
    const bad = await upload(rowId, 'eicar.pdf', Buffer.from(EICAR_SIGNATURE));
    expect(await waitFor(() => scanStatus(rowId, bad.attachmentId))).toBe('quarantined');
    expect(fs.existsSync(path.join(storageDir, bad.objectKey))).toBe(false);
    expect(fs.existsSync(path.join(quarantineDir, bad.objectKey))).toBe(true);
    const noIntent = await fetch(`${BASE}/local-storage/patients/${w.patientA}/x.pdf`, {
      method: 'PUT',
      headers: { 'content-type': 'application/pdf' },
      body: 'x',
    });
    expect(noIntent.status).toBe(403);
    const traversal = await fetch(`${BASE}/local-storage/..%2F..%2Fescape.pdf`, {
      method: 'PUT',
      headers: { 'content-type': 'application/pdf' },
      body: 'x',
    });
    expect(traversal.status).toBe(403);
    // Cross-patient: the doctor session cannot presign for the patient's row.
    const doc = await api('POST', `/followup/rows/${rowId}/attachments/presign`, tokens.doctor, {
      filename: 'a.pdf',
      mimeType: 'application/pdf',
      fileSizeBytes: 3,
    });
    expect(doc.status).toBe(403);
  });
  it('serves a clean report through a signed, expiring, read-only route', async () => {
    const created = await api('POST', '/followup/rows', tokens.patient, {
      ppDate: '2026-08-03',
      engagementHospitalId: VIRTUAL_HOSPITAL_ID,
      labValues: { hb: 10.5 },
    });
    const rowId = created.json.data.id as string;
    const body = Buffer.from('%PDF-1.4 viewable');
    const ok = await upload(rowId, 'my "labs".pdf', body);
    const bad = await upload(rowId, 'eicar2.pdf', Buffer.from(EICAR_SIGNATURE));
    expect(await waitFor(() => scanStatus(rowId, ok.attachmentId))).toBe('clean');
    expect(await waitFor(() => scanStatus(rowId, bad.attachmentId))).toBe('quarantined');
    // Doctors see non-draft rows only.
    expect((await api('POST', `/followup/rows/${rowId}/submit`, tokens.patient)).status).toBe(200);
    const urlPath = (att: string) => `/followup/rows/${rowId}/attachments/${att}/url`;
    for (const t of [tokens.patient, tokens.doctor]) {
      const issued = await api('GET', urlPath(ok.attachmentId), t);
      expect(issued.status).toBe(200);
      const res = await fetch(issued.json.data.url as string);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('application/pdf');
      expect(res.headers.get('content-disposition')).toBe('inline; filename="my labs.pdf"');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(Buffer.from(await res.arrayBuffer()).equals(body)).toBe(true);
    }
    // Quarantined file: no URL.
    const q = await api('GET', urlPath(bad.attachmentId), tokens.doctor);
    expect(q.status).toBe(403);
    expect(q.json.error.code).toBe('ATTACHMENT_QUARANTINED');
    // Tampered / expired / traversal / quarantine-dir / unsigned tokens are refused.
    const issued = await api('GET', urlPath(ok.attachmentId), tokens.patient);
    const good = new URL(issued.json.data.url as string);
    const tampered = new URLSearchParams(good.search);
    tampered.set('k', `patients/${w.patientA}/rows/${rowId}/other.pdf`);
    expect((await fetch(`${BASE}${LOCAL_FILES_PREFIX}?${tampered}`)).status).toBe(403);
    expect((await fetch(`${BASE}${LOCAL_FILES_PREFIX}`)).status).toBe(403);
    const secret = localSigningSecret();
    const signed = (key: string, exp: number) =>
      `${BASE}${LOCAL_FILES_PREFIX}?${signLocalFileQuery(secret, {
        key,
        contentType: 'application/pdf',
        filename: 'a.pdf',
        disposition: 'inline',
        exp,
      })}`;
    const future = Math.floor(Date.now() / 1000) + 300;
    expect((await fetch(signed(ok.objectKey, Math.floor(Date.now() / 1000) - 1))).status).toBe(403);
    expect((await fetch(signed('../../etc/passwd', future))).status).toBe(403);
    expect(
      (await fetch(signed(`../${path.basename(quarantineDir)}/${bad.objectKey}`, future))).status
    ).toBe(403);
    expect((await fetch(signed(bad.objectKey, future))).status).toBe(404);
    expect((await fetch(signed(ok.objectKey, future))).status).toBe(200);
    // Audit rows carry opaque ids only.
    const audit = await admin.query(
      `SELECT detail FROM audit_auth_events
        WHERE event_type = 'LAB_REPORT_VIEW_URL_ISSUED' AND detail->>'attachmentId' = $1`,
      [ok.attachmentId]
    );
    expect(audit.rowCount).toBeGreaterThanOrEqual(3);
    expect(JSON.stringify(audit.rows)).not.toContain('labs');
  });
  it('delivers a chat message to the recipient over SSE', async () => {
    // A submit posts the system card, which creates the care-team thread.
    const created = await api('POST', '/followup/rows', tokens.patient, {
      ppDate: '2026-08-02',
      engagementHospitalId: VIRTUAL_HOSPITAL_ID,
      labValues: { hb: 11.1 },
    });
    expect(created.status).toBe(201);
    const submitted = await api(
      'POST',
      `/followup/rows/${created.json.data.id}/submit`,
      tokens.patient
    );
    expect(submitted.status).toBe(200);
    const threads = await waitFor(async () => {
      const r = await api('GET', `/chat/threads/${w.patientA}`, tokens.patient);
      return r.json.data.threads.length > 0 ? (r.json.data.threads as { id: string }[]) : null;
    });
    const threadId = threads[0].id;
    const ctrl = new AbortController();
    const sse = await fetch(`${BASE}/events?token=${tokens.doctor}`, { signal: ctrl.signal });
    expect(sse.status).toBe(200);
    const reader = sse.body!.getReader();
    const decoder = new TextDecoder();
    let received = '';
    const pump = (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return;
          received += decoder.decode(value);
        }
      } catch {
        /* aborted */
      }
    })();
    await waitFor(async () => (received.includes(': connected') ? true : null));
    const sent = await api('POST', `/chat/threads/${threadId}/messages`, tokens.patient, {
      body: 'hello doctor',
    });
    expect(sent.status).toBe(201);
    await waitFor(async () => (received.includes('event: chat.message') ? true : null));
    expect(received).toContain(sent.json.data.messageId);
    expect(received).not.toContain('hello doctor');
    ctrl.abort();
    await pump;
  });
});
