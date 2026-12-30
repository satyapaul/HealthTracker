/**
 * Local virus-scan adapters (Stage 1 real stack): a filesystem scanner that
 * flags the EICAR test string, a filesystem quarantine mover, and a pg
 * ScannerDbPort. ClamAV in a Lambda layer + S3 remain Stage 2.
 *
 * Objects live at `<storageDir>/<objectKey>`; the bucket name is ignored
 * locally. Quarantined files move to `<quarantineDir>/<objectKey>`.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Pool } from '@postopcare/common';
import type { NotifierPort, S3ScanPort, ScannerDbPort, ScannerPort, ScanResult } from '../ports';
import { resolveObjectPath } from '../../followup/adapters/fs-storage';
/** Standard antivirus test string (harmless; recognised by every scanner). */
export const EICAR_SIGNATURE =
  'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';
export function makeLocalScanner(storageDir: string): ScannerPort {
  return {
    async scan(_bucket, objectKey): Promise<ScanResult> {
      const p = resolveObjectPath(storageDir, objectKey);
      if (p === null) return { outcome: 'error' };
      try {
        const buf = await fs.promises.readFile(p);
        if (buf.includes(EICAR_SIGNATURE)) {
          return {
            outcome: 'infected',
            virusName: 'Eicar-Test-Signature',
            fileSizeBytes: buf.length,
          };
        }
        return { outcome: 'clean', fileSizeBytes: buf.length };
      } catch {
        return { outcome: 'error' };
      }
    },
  };
}
export function makeLocalS3Scan(storageDir: string, quarantineDir: string): S3ScanPort {
  return {
    async copyToQuarantine(_bucket, objectKey) {
      const src = resolveObjectPath(storageDir, objectKey);
      const dst = resolveObjectPath(quarantineDir, objectKey);
      if (src === null || dst === null) throw new Error('invalid object key');
      await fs.promises.mkdir(path.dirname(dst), { recursive: true });
      await fs.promises.copyFile(src, dst);
    },
    async deleteObject(_bucket, objectKey) {
      const src = resolveObjectPath(storageDir, objectKey);
      if (src === null) throw new Error('invalid object key');
      await fs.promises.rm(src, { force: true });
    },
    async tag() {
      /* no object tagging locally; the verdict is stored in the DB row */
    },
  };
}
/**
 * Scanner DB writes. `pool` MUST be a privileged scanner connection (the
 * app role cannot UPDATE attachments since V16). It is a local stand-in for the
 * scoped scanner service role and is used only by the real-stack server.
 */
export function makePgScannerDb(pool: Pool): ScannerDbPort {
  return {
    async setAttachmentScanStatus(objectKey, status) {
      await pool.query('UPDATE attachments SET scan_status = $2 WHERE object_key = $1', [
        objectKey,
        status,
      ]);
    },
    async setChatAttachmentScanStatus(objectKey, status) {
      const { rows } = await pool.query<{ message_id: string; thread_id: string }>(
        `UPDATE chat_attachments a SET scan_status = $2
           FROM chat_messages m
          WHERE a.object_key = $1 AND m.id = a.message_id
        RETURNING a.message_id, m.thread_id`,
        [objectKey, status]
      );
      if (status !== 'clean' || !rows[0]) return null;
      const released = await pool.query<{ released: boolean }>(
        'SELECT chat_release_message($1::uuid) AS released',
        [rows[0].message_id]
      );
      return released.rows[0]?.released
        ? { messageId: rows[0].message_id, threadId: rows[0].thread_id }
        : null;
    },
  };
}
/** Notifier with no transport locally (events are logged by the scan service). */
export function makeLocalNotifier(): NotifierPort {
  return {
    async attachmentQuarantined() {
      /* admin notification transport is Stage 2 */
    },
    async chatMessageReleased() {
      /* released messages are read by recipients under their own RLS */
    },
  };
}
