/**
 * Lab-report view URL (GET .../attachments/{attachmentId}/url): authorization,
 * scan-status gating, account gate, audit (no PHI), filename sanitizing, local
 * signed-token verification and the SigV4 S3 presign.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AccountStatusError } from '@postopcare/common';
import { route } from '../router';
import type { FollowupRequest, Principal } from '../http';
import { safeDownloadFilename } from '../services/attachment-service';
import {
  makeFsS3,
  signLocalFileQuery,
  verifyLocalFileQuery,
  resolveObjectPath,
} from '../adapters/fs-storage';
import { presignS3Get } from '../adapters/s3-presign';
import { makeBundle } from './fakes';
import type { AttachmentRecord } from '../ports/db';
function req(p: Partial<FollowupRequest> & Pick<FollowupRequest, 'method' | 'path'>) {
  return { headers: {}, body: null, principal: null, pathParams: {}, query: {}, ...p };
}
const patient = (patientId: string): Principal => ({
  userId: `user-${patientId}`,
  role: 'patient',
  patientId,
});
const doctor = (id: string): Principal => ({ userId: id, role: 'doctor', patientId: '' });
const URL_PATH = (row: string, att: string) => `/followup/rows/${row}/attachments/${att}/url`;
function seed(scanStatus: AttachmentRecord['scanStatus'] = 'clean') {
  const b = makeBundle();
  b.db.rows.set('fur-1', {
    id: 'fur-1',
    patientId: 'p1',
    ppDate: '2026-08-16',
    status: 'pending',
    labValues: {},
    drugLevels: {},
    patientReportedDoses: {},
    doctorPrescribedDoses: null,
    weightKg: null,
    notes: null,
    engagementHospitalId: 'h',
    engagementHospitalName: 'H',
    submittedAt: null,
    reviewedAt: null,
    reviewedBy: null,
    createdAt: '2026-08-16T00:00:00.000Z',
    updatedAt: '2026-08-16T00:00:00.000Z',
  });
  b.db.attachments.push({
    id: 'att-1',
    followUpRowId: 'fur-1',
    objectKey: 'patients/p1/rows/fur-1/u.pdf',
    originalFilename: 'My "CBC"\r\n../report.pdf',
    mimeType: 'application/pdf',
    fileSizeBytes: null,
    scanStatus,
    uploadedBy: 'user-p1',
    createdAt: '2026-08-16T00:00:00.000Z',
  });
  b.db.assign('doc-1', 'p1');
  return b;
}
const get = (b: ReturnType<typeof seed>, principal: Principal, query = {}) =>
  route(b.deps, req({ method: 'GET', path: URL_PATH('fur-1', 'att-1'), principal, query }));
describe('GET attachment view url', () => {
  it('lets the owner patient and the assigned doctor in, with a 300s URL and a safe filename', async () => {
    const b = seed();
    for (const who of [patient('p1'), doctor('doc-1')]) {
      const res = await get(b, who);
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body).data.url).toContain('s3.test/patients/p1/rows/fur-1/u.pdf');
    }
    expect(b.s3.gets).toHaveLength(2);
    expect(b.s3.gets[0].contentType).toBe('application/pdf');
    expect(b.s3.gets[0].disposition).toBe('inline');
    expect(b.s3.gets[0].filename).toBe('report.pdf');
    expect(b.s3.gets[0].filename).not.toMatch(/["\r\n/\\]/);
  });
  it('honours disposition=attachment and rejects other values', async () => {
    const b = seed();
    expect((await get(b, patient('p1'), { disposition: 'attachment' })).statusCode).toBe(200);
    expect(b.s3.gets[0].disposition).toBe('attachment');
    expect((await get(b, patient('p1'), { disposition: 'bogus' })).statusCode).toBe(400);
  });
  it.each([
    ['another patient', patient('p2')],
    ['an unassigned doctor', doctor('doc-2')],
    ['an admin', { userId: 'a', role: 'admin', patientId: '' } as Principal],
  ])('denies %s with 403 and issues nothing', async (_n, who) => {
    const b = seed();
    const res = await get(b, who);
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body).error.code).toBe('FORBIDDEN');
    expect(b.s3.gets).toHaveLength(0);
    expect(b.audit.events).toHaveLength(0);
  });
  it('requires authentication', async () => {
    const b = seed();
    const res = await route(b.deps, req({ method: 'GET', path: URL_PATH('fur-1', 'att-1') }));
    expect(res.statusCode).toBe(401);
  });
  it('refuses pending (409) and quarantined (403) files with stable codes', async () => {
    const pending = await get(seed('pending'), patient('p1'));
    expect(pending.statusCode).toBe(409);
    expect(JSON.parse(pending.body).error.code).toBe('ATTACHMENT_PENDING_SCAN');
    const b = seed('quarantined');
    const q = await get(b, doctor('doc-1'));
    expect(q.statusCode).toBe(403);
    expect(JSON.parse(q.body).error.code).toBe('ATTACHMENT_QUARANTINED');
    expect(b.s3.gets).toHaveLength(0);
    expect(b.audit.events).toHaveLength(0);
  });
  it('returns 404 for an unknown attachment on a visible row', async () => {
    const b = seed();
    const res = await route(
      b.deps,
      req({ method: 'GET', path: URL_PATH('fur-1', 'nope'), principal: patient('p1') })
    );
    expect(res.statusCode).toBe(404);
  });
  it('denies a pending/rejected account via the account gate', async () => {
    const b = seed();
    b.db.setSessionContext = async () => {
      throw new AccountStatusError('pending_review');
    };
    const res = await get(b, patient('p1'));
    expect(res.statusCode).toBe(403);
    expect(b.audit.events).toHaveLength(0);
  });
  it('audits each issue with opaque ids only (no filename, no URL)', async () => {
    const b = seed();
    await get(b, doctor('doc-1'));
    expect(b.audit.events).toHaveLength(1);
    const ev = b.audit.events[0];
    expect(ev.eventType).toBe('LAB_REPORT_VIEW_URL_ISSUED');
    expect(ev.userId).toBe('doc-1');
    expect(ev.detail).toEqual({
      rowId: 'fur-1',
      attachmentId: 'att-1',
      role: 'doctor',
      disposition: 'inline',
    });
    expect(JSON.stringify(ev)).not.toMatch(/CBC|report|s3\.test/);
  });
  it('fails closed (no URL returned) when the audit write fails', async () => {
    const b = seed();
    b.audit.write = async () => {
      throw new Error('audit down');
    };
    await expect(get(b, patient('p1'))).resolves.toMatchObject({ statusCode: 500 });
  });
});
describe('safeDownloadFilename', () => {
  it('strips path, quotes, control and non-ASCII characters', () => {
    expect(safeDownloadFilename('../../etc/passwd', 'application/pdf')).toBe('passwd.pdf');
    expect(safeDownloadFilename('a"b\r\nc.png', 'image/png')).toBe('abc.png');
    expect(safeDownloadFilename('रिपोर्ट', 'image/jpeg')).toBe('lab-report.jpg');
    expect(safeDownloadFilename('.hidden', 'application/pdf')).toBe('hidden.pdf');
  });
});
describe('local signed file token', () => {
  const secret = 'unit-test-secret-0123456789';
  const claims = {
    key: 'patients/p/rows/r/a.pdf',
    contentType: 'application/pdf',
    filename: 'a.pdf',
    disposition: 'inline' as const,
    exp: 2000,
  };
  const params = (q: string) => new URLSearchParams(q);
  it('accepts a valid token before expiry', () => {
    const v = verifyLocalFileQuery(secret, params(signLocalFileQuery(secret, claims)), 1_999_000);
    expect(v.ok).toBe(true);
  });
  it('rejects an expired token', () => {
    const v = verifyLocalFileQuery(secret, params(signLocalFileQuery(secret, claims)), 2_000_000);
    expect(v).toEqual({ ok: false, reason: 'expired' });
  });
  it('rejects tampering with any signed field and wrong secrets', () => {
    const q = params(signLocalFileQuery(secret, claims));
    for (const [k, v] of [
      ['k', 'patients/other/rows/r/a.pdf'],
      ['ct', 'text/html'],
      ['d', 'attachment'],
      ['exp', '9999999999'],
      ['fn', 'b.pdf'],
      ['sig', 'AAAA'],
    ]) {
      const t = new URLSearchParams(q);
      t.set(k, v);
      expect(verifyLocalFileQuery(secret, t, 1000).ok).toBe(false);
    }
    expect(verifyLocalFileQuery('another-secret-0123456789', q, 1000).ok).toBe(false);
    expect(verifyLocalFileQuery(secret, params(''), 1000)).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });
  it('makeFsS3.presignGet signs a URL on the public base and refuses traversal keys', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-get-'));
    try {
      const s3 = makeFsS3({
        storageDir: dir,
        publicBaseUrl: 'http://localhost:8098/',
        signingSecret: secret,
        now: () => new Date('2026-09-01T00:00:00.000Z'),
      });
      const r = await s3.presignGet('patients/p/rows/r/a.pdf', {
        contentType: 'application/pdf',
        filename: 'a.pdf',
        disposition: 'inline',
        ttlSeconds: 300,
      });
      expect(r.expiresAt).toBe('2026-09-01T00:05:00.000Z');
      const u = new URL(r.url);
      expect(u.origin + u.pathname).toBe('http://localhost:8098/local-files/view');
      expect(
        verifyLocalFileQuery(secret, u.searchParams, Date.parse('2026-09-01T00:04:59Z')).ok
      ).toBe(true);
      expect(
        verifyLocalFileQuery(secret, u.searchParams, Date.parse('2026-09-01T00:05:01Z')).ok
      ).toBe(false);
      await expect(
        s3.presignGet('../x', {
          contentType: 'application/pdf',
          filename: 'a.pdf',
          disposition: 'inline',
          ttlSeconds: 1,
        })
      ).rejects.toThrow();
      expect(resolveObjectPath(dir, '../../etc/passwd')).toBeNull();
      expect(resolveObjectPath(dir, 'patients/../../x')).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
describe('presignS3Get (SigV4)', () => {
  it('produces a well-formed signed URL with a 64-hex signature', () => {
    const url = presignS3Get({
      bucket: 'examplebucket',
      region: 'us-east-1',
      objectKey: 'test.txt',
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      expiresSeconds: 86400,
      now: new Date('2013-05-24T00:00:00Z'),
    });
    expect(url).toContain('X-Amz-Expires=86400');
    expect(url).toMatch(/X-Amz-Signature=[0-9a-f]{64}$/);
  });
  it('pins response content type and disposition and the 5 minute expiry', () => {
    const url = new URL(
      presignS3Get({
        bucket: 'b',
        region: 'ap-south-1',
        objectKey: 'patients/p/rows/r/a b.pdf',
        accessKeyId: 'AK',
        secretAccessKey: 'SK',
        expiresSeconds: 300,
        now: new Date('2026-01-01T00:00:00Z'),
        responseContentType: 'application/pdf',
        responseContentDisposition: 'inline; filename="a.pdf"',
      })
    );
    expect(url.host).toBe('b.s3.ap-south-1.amazonaws.com');
    expect(url.searchParams.get('response-content-type')).toBe('application/pdf');
    expect(url.searchParams.get('response-content-disposition')).toBe('inline; filename="a.pdf"');
    expect(url.searchParams.get('X-Amz-Expires')).toBe('300');
    expect(url.pathname).toBe('/patients/p/rows/r/a%20b.pdf');
  });
});
