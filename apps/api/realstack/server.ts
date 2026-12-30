/**
 * Real-stack HTTP server (Stage 1). Unlike apps/api/harness (in-memory fakes,
 * dev: tokens), this builds every domain through its real `buildDeps(env)`
 * (PostgreSQL as postopcare_app + Redis) and resolves the principal ONLY from
 * the real `session:{token}` Redis entry the auth handler issues. There is no
 * dev-token path. It also serves the SPA, local object storage, SSE and runs the
 * milestone evaluator on a timer.
 *
 * Required env: DATABASE_URL (postopcare_app), REDIS_URL.
 * Optional: PORT (8080), WEB_DIST, STORAGE_DIR (.local-storage), PUBLIC_BASE_URL,
 *   CORS_ORIGINS (comma list; default http://localhost:5173), LOCAL_DEV_OTP=1,
 *   PG_ADMIN_URL (scanner DB writes), EVALUATOR_INTERVAL_MS (60000).
 * Logs carry opaque ids and event types only (no PHI).
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  createPool,
  setRlsContext,
  withTransaction,
  assertNotPrivileged,
} from '@postopcare/common';
import { handler as authHandler } from '../functions/auth';
import { handler as adminHandler } from '../functions/admin';
import { handler as patientHandler } from '../functions/patient';
import { handler as followupHandler } from '../functions/followup';
import { handler as doseHandler } from '../functions/dose';
import { handler as hospitalHandler } from '../functions/hospital';
import { handler as milestoneHandler } from '../functions/milestone';
import { handlerWithDeps as onboardingHandlerWithDeps } from '../functions/onboarding';
import { buildDeps as buildOnboardingDeps } from '../functions/onboarding/factory';
import { httpHandler as notificationHandler } from '../functions/notification';
import { handlerWithDeps as chatHandlerWithDeps } from '../functions/chat';
import { buildDeps as buildChatDeps } from '../functions/chat/factory';
import { buildDispatcherDeps } from '../functions/notification/factory';
import { dispatchEvent } from '../functions/notification/dispatcher';
import { buildEvaluatorDeps } from '../functions/milestone/factory';
import { evaluate } from '../functions/milestone/services/evaluator-service';
import { buildDeps as buildScanDeps } from '../functions/virus-scan/factory';
import { processObject } from '../functions/virus-scan/scan-service';
import { createRedisClient } from '../functions/auth/adapters/redis';
import { makeRedisUploadIntents } from '../functions/followup/adapters/redis-upload-intents';
import {
  LOCAL_FILES_PREFIX,
  LOCAL_STORAGE_PREFIX,
  localSigningSecret,
  resolveObjectPath,
  verifyLocalFileQuery,
} from '../functions/followup/adapters/fs-storage';
import { SseHub } from '../functions/websocket/adapters/sse-hub';
interface LambdaResult {
  statusCode: number;
  headers?: Record<string, string>;
  body: string;
}
type LambdaFn = (event: ApiEvent) => Promise<LambdaResult>;
interface ApiEvent {
  httpMethod: string;
  path: string;
  headers: Record<string, string | undefined>;
  body: string | null;
  pathParameters: Record<string, string | undefined>;
  queryStringParameters: Record<string, string | undefined>;
  requestContext: { authorizer: { lambda: Record<string, string> } };
}
interface SessionPayload {
  userId: string;
  role: string;
  patientId: string | null;
}
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const MAX_JSON_BYTES = 1024 * 1024;
/** Hospital "bucket" name used by the local scanner (ignored for paths). */
const LOCAL_LAB_BUCKET = 'local-lab-reports';
const SYSTEM_USER_ID = '00000000-0000-0000-0000-000000000001';
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};
function envelope(code: string, message: string): string {
  return JSON.stringify({ success: false, data: null, error: { code, message } });
}
function bearerToken(headers: http.IncomingHttpHeaders): string | null {
  const raw = headers['authorization'];
  if (typeof raw !== 'string') return null;
  const m = /^Bearer\s+(.+)$/i.exec(raw.trim());
  return m ? m[1].trim() : null;
}
class PayloadTooLarge extends Error {}
async function readBody(req: http.IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw new PayloadTooLarge();
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}
function serveStatic(webDist: string | null, pathname: string, res: http.ServerResponse): boolean {
  if (!webDist) return false;
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const root = path.resolve(webDist);
  const resolved = path.resolve(root, rel);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    res.writeHead(403);
    res.end('Forbidden');
    return true;
  }
  let filePath = resolved;
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    if (path.extname(rel) !== '') {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('Not found');
      return true;
    }
    filePath = path.join(root, 'index.html');
    if (!fs.existsSync(filePath)) return false;
  }
  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, {
    'content-type': MIME[ext] ?? 'application/octet-stream',
    'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=31536000, immutable',
  });
  res.end(fs.readFileSync(filePath));
  return true;
}
export interface RealStack {
  server: http.Server;
  close(): Promise<void>;
}
export async function startRealStack(
  port: number,
  env: NodeJS.ProcessEnv = process.env
): Promise<RealStack> {
  if (!env.DATABASE_URL || !env.REDIS_URL) {
    throw new Error('DATABASE_URL and REDIS_URL are required for the real stack');
  }
  // Refuse to start on a privileged DB role (RLS would be bypassed).
  const guardPool = createPool({ connectionString: env.DATABASE_URL, max: 1 });
  try {
    await assertNotPrivileged(guardPool);
  } finally {
    await guardPool.end();
  }
  const storageDir = path.resolve(env.STORAGE_DIR ?? '.local-storage');
  fs.mkdirSync(storageDir, { recursive: true });
  // Factories read these; make the effective values explicit for them.
  const effEnv: NodeJS.ProcessEnv = {
    ...env,
    STORAGE_DIR: storageDir,
    PORT: String(port),
    PUBLIC_BASE_URL: env.PUBLIC_BASE_URL ?? `http://localhost:${port}`,
    LAB_REPORTS_BUCKET: LOCAL_LAB_BUCKET,
  };
  Object.assign(process.env, {
    STORAGE_DIR: effEnv.STORAGE_DIR,
    PORT: effEnv.PORT,
    PUBLIC_BASE_URL: effEnv.PUBLIC_BASE_URL,
    LAB_REPORTS_BUCKET: LOCAL_LAB_BUCKET,
  });
  const hub = new SseHub();
  const chat = chatHandlerWithDeps(
    buildChatDeps(effEnv, { connections: hub })
  ) as unknown as LambdaFn;
  const auth = authHandler as unknown as LambdaFn;
  const admin = adminHandler as unknown as LambdaFn;
  const patient = patientHandler as unknown as LambdaFn;
  const followup = followupHandler as unknown as LambdaFn;
  const dose = doseHandler as unknown as LambdaFn;
  const hospital = hospitalHandler as unknown as LambdaFn;
  const milestone = milestoneHandler as unknown as LambdaFn;
  const onboarding = onboardingHandlerWithDeps(buildOnboardingDeps(effEnv)) as unknown as LambdaFn;
  const notification = notificationHandler as unknown as LambdaFn;
  const redis = createRedisClient(env.REDIS_URL);
  const uploadIntents = makeRedisUploadIntents(redis);
  const dispatcherDeps = buildDispatcherDeps(effEnv);
  const evaluatorDeps = buildEvaluatorDeps(effEnv);
  const scanDeps = buildScanDeps(effEnv);
  const eventPool = createPool({ connectionString: env.DATABASE_URL, max: 2 });
  const webDist = env.WEB_DIST ? path.resolve(env.WEB_DIST) : null;
  const corsOrigins = (env.CORS_ORIGINS ?? 'http://localhost:5173')
    .split(',')
    .map((o) => o.trim())
    .filter((o) => o !== '');
  function corsHeaders(req: http.IncomingMessage): Record<string, string> {
    const origin = req.headers['origin'];
    if (typeof origin !== 'string' || !corsOrigins.includes(origin)) return {};
    return {
      'Access-Control-Allow-Origin': origin,
      Vary: 'Origin',
      'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization,Content-Type',
      'Access-Control-Max-Age': '86400',
    };
  }
  async function sessionFor(token: string | null): Promise<SessionPayload | null> {
    if (!token) return null;
    const raw = await redis.get(`session:${token}`);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as SessionPayload;
    } catch {
      return null;
    }
  }
  function route(pathname: string): LambdaFn | null {
    if (pathname.startsWith('/auth/')) return auth;
    if (pathname.startsWith('/admin/')) return admin;
    if (pathname.startsWith('/onboarding/')) return onboarding;
    if (pathname === '/patients' || pathname.startsWith('/patients/')) return patient;
    if (pathname.startsWith('/followup/')) {
      if (/\/(response|prescription|dose-changes)$/.test(pathname)) return dose;
      return followup;
    }
    if (
      pathname === '/hospitals' ||
      pathname.startsWith('/hospitals/') ||
      pathname === '/doctors/me/affiliations'
    )
      return hospital;
    if (pathname.startsWith('/chat/')) return chat;
    if (pathname === '/milestones') return milestone;
    if (pathname === '/notifications' || pathname.startsWith('/notifications/'))
      return notification;
    return null;
  }
  /** Publish a PHI-free notification event; failures never fail the request. */
  async function publish(
    eventType: 'FOLLOWUP_SUBMITTED' | 'DOCTOR_RESPONDED',
    patientId: string,
    actorId: string,
    rowId: string
  ): Promise<void> {
    try {
      await dispatchEvent(dispatcherDeps, {
        eventId: randomUUID(),
        eventType,
        patientId,
        actorId,
        payload: { rowId },
      });
    } catch {
      console.error(
        JSON.stringify({ level: 'error', event: 'realstack.publish_failed', eventType })
      );
    }
  }
  async function patientIdForRow(rowId: string): Promise<string | null> {
    return withTransaction(eventPool, async (client) => {
      await setRlsContext(client, { userId: SYSTEM_USER_ID, role: 'admin', patientId: null });
      const { rows } = await client.query<{ patient_id: string }>(
        'SELECT patient_id FROM follow_up_rows WHERE id = $1',
        [rowId]
      );
      return rows[0]?.patient_id ?? null;
    });
  }
  /** Side effects after a successful response (submit/review events, scan). */
  async function afterResponse(
    method: string,
    pathname: string,
    status: number,
    reqBody: string | null,
    session: SessionPayload | null
  ): Promise<void> {
    if (status < 200 || status >= 300 || !session) return;
    const submit = /^\/followup\/rows\/([^/]+)\/submit$/.exec(pathname);
    if ((method === 'POST' || method === 'PUT') && submit && session.patientId) {
      await publish(
        'FOLLOWUP_SUBMITTED',
        session.patientId,
        session.userId,
        decodeURIComponent(submit[1])
      );
      return;
    }
    const review = /^\/followup\/rows\/([^/]+)\/response$/.exec(pathname);
    if ((method === 'POST' || method === 'PUT') && review) {
      const rowId = decodeURIComponent(review[1]);
      const patientId = await patientIdForRow(rowId);
      if (patientId) await publish('DOCTOR_RESPONDED', patientId, session.userId, rowId);
      return;
    }
    if (method === 'POST' && /^\/followup\/rows\/[^/]+\/attachments\/confirm$/.test(pathname)) {
      let objectKey: unknown;
      try {
        objectKey = (JSON.parse(reqBody ?? '{}') as { objectKey?: unknown }).objectKey;
      } catch {
        return;
      }
      if (typeof objectKey === 'string') {
        // Asynchronous like the S3-event-driven scan: the response already said pending.
        void processObject(scanDeps, { bucket: LOCAL_LAB_BUCKET, objectKey }).catch(() => {
          console.error(JSON.stringify({ level: 'error', event: 'realstack.scan_failed' }));
        });
      }
    }
  }
  async function handleLocalPut(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
    cors: Record<string, string>
  ): Promise<void> {
    const objectKey = pathname
      .slice(LOCAL_STORAGE_PREFIX.length)
      .split('/')
      .map((p) => decodeURIComponent(p))
      .join('/');
    const target = resolveObjectPath(storageDir, objectKey);
    const intent = target ? await uploadIntents.get(objectKey) : null;
    if (!target || !intent) {
      res.writeHead(403, { 'content-type': 'application/json', ...cors });
      res.end(envelope('FORBIDDEN', 'No pending upload for this key'));
      return;
    }
    const contentType = (req.headers['content-type'] ?? '').split(';')[0].trim();
    if (contentType !== intent.mimeType) {
      res.writeHead(400, { 'content-type': 'application/json', ...cors });
      res.end(envelope('VALIDATION_ERROR', 'Content-Type does not match the upload'));
      return;
    }
    const body = await readBody(req, MAX_UPLOAD_BYTES);
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await fs.promises.writeFile(target, body);
    res.writeHead(200, cors);
    res.end();
  }
  const quarantineDir = path.resolve(
    env.QUARANTINE_DIR ?? `${storageDir.replace(/\/+$/, '')}-quarantine`
  );
  const signingSecret = localSigningSecret(env);
  const OBJECT_KEY_SHAPE = /^patients\/[^/]+\/rows\/[^/]+\/[^/]+$/;
  const VIEW_MIME = new Set(['application/pdf', 'image/jpeg', 'image/png']);
  /**
   * GET /local-files/view?... — serve a lab report to a holder of a valid,
   * unexpired HMAC-signed token (issued only for clean attachments). Never reads
   * outside STORAGE_DIR or from the quarantine dir. Logs nothing about the file.
   */
  async function handleLocalGet(
    res: http.ServerResponse,
    url: URL,
    cors: Record<string, string>
  ): Promise<void> {
    const deny = (status: number, code: string, message: string): void => {
      res.writeHead(status, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        ...cors,
      });
      res.end(envelope(code, message));
    };
    const verdict = verifyLocalFileQuery(signingSecret, url.searchParams, Date.now());
    if (!verdict.ok) {
      deny(403, 'FORBIDDEN', 'Invalid or expired link');
      return;
    }
    const { key, contentType, filename, disposition } = verdict.claims;
    const target = resolveObjectPath(storageDir, key);
    if (
      !target ||
      !OBJECT_KEY_SHAPE.test(key) ||
      !VIEW_MIME.has(contentType) ||
      target === quarantineDir ||
      target.startsWith(quarantineDir + path.sep) ||
      !/^[A-Za-z0-9._ -]{1,120}$/.test(filename)
    ) {
      deny(403, 'FORBIDDEN', 'Invalid or expired link');
      return;
    }
    let data: Buffer;
    try {
      data = await fs.promises.readFile(target);
    } catch {
      deny(404, 'NOT_FOUND', 'File not found');
      return;
    }
    res.writeHead(200, {
      'content-type': contentType,
      'content-length': String(data.length),
      'content-disposition': `${disposition}; filename="${filename}"`,
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      ...cors,
    });
    res.end(data);
  }
  const server = http.createServer((req, res) => {
    void (async () => {
      const cors = corsHeaders(req);
      try {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, cors);
          res.end();
          return;
        }
        const url = new URL(req.url ?? '/', `http://localhost:${port}`);
        const pathname = url.pathname;
        const method = req.method ?? 'GET';
        if (method === 'PUT' && pathname.startsWith(LOCAL_STORAGE_PREFIX)) {
          await handleLocalPut(req, res, pathname, cors);
          return;
        }
        if (method === 'GET' && pathname === LOCAL_FILES_PREFIX) {
          await handleLocalGet(res, url, cors);
          return;
        }
        if (method === 'GET' && pathname === '/events') {
          // EventSource cannot set headers, so the session token may come as ?token=.
          const session = await sessionFor(
            bearerToken(req.headers) ?? url.searchParams.get('token')
          );
          if (!session) {
            res.writeHead(401, { 'content-type': 'application/json', ...cors });
            res.end(envelope('UNAUTHENTICATED', 'Authentication required'));
            return;
          }
          res.writeHead(200, {
            'content-type': 'text/event-stream',
            'cache-control': 'no-cache',
            connection: 'keep-alive',
            ...cors,
          });
          res.write(': connected\n\n');
          const remove = hub.add(session.userId, res);
          const beat = setInterval(() => res.write(': ping\n\n'), 25_000);
          res.on('close', () => {
            clearInterval(beat);
            remove();
          });
          return;
        }
        const handler = route(pathname);
        if (!handler) {
          if (method === 'GET' && serveStatic(webDist, pathname, res)) return;
          res.writeHead(404, { 'content-type': 'application/json', ...cors });
          res.end(envelope('NOT_FOUND', 'No route'));
          return;
        }
        const rawBody = (await readBody(req, MAX_JSON_BYTES)).toString('utf8');
        const session = await sessionFor(bearerToken(req.headers));
        const q: Record<string, string> = {};
        url.searchParams.forEach((v, k) => (q[k] = v));
        const result = await handler({
          httpMethod: method,
          path: pathname,
          headers: { authorization: req.headers['authorization'] },
          body: rawBody.length > 0 ? rawBody : null,
          pathParameters: {},
          queryStringParameters: q,
          requestContext: {
            authorizer: {
              lambda: session
                ? { userId: session.userId, role: session.role, patientId: session.patientId ?? '' }
                : {},
            },
          },
        });
        res.writeHead(result.statusCode, {
          'content-type': 'application/json',
          ...result.headers,
          ...cors,
        });
        res.end(result.body);
        void afterResponse(method, pathname, result.statusCode, rawBody || null, session).catch(
          () => undefined
        );
      } catch (err) {
        const tooLarge = err instanceof PayloadTooLarge;
        console.error(JSON.stringify({ level: 'error', event: 'realstack.unhandled', tooLarge }));
        if (!res.headersSent) {
          res.writeHead(tooLarge ? 413 : 500, { 'content-type': 'application/json', ...cors });
          res.end(
            tooLarge
              ? envelope('VALIDATION_ERROR', 'Payload too large')
              : envelope('INTERNAL_ERROR', 'Unexpected error')
          );
        }
      }
    })();
  });
  const intervalMs = Number(env.EVALUATOR_INTERVAL_MS ?? 60_000);
  const timer = setInterval(() => {
    evaluate(evaluatorDeps).catch(() => {
      console.error(JSON.stringify({ level: 'error', event: 'realstack.evaluator_failed' }));
    });
  }, intervalMs);
  await new Promise<void>((resolve) => server.listen(port, resolve));
  console.log(`[realstack] listening on http://localhost:${port}`);
  if (webDist) console.log(`[realstack] serving SPA from ${webDist}`);
  return {
    server,
    async close() {
      clearInterval(timer);
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      redis.disconnect();
      await eventPool.end();
    },
  };
}
if (require.main === module) {
  startRealStack(Number(process.env.PORT ?? 8080)).catch((err: unknown) => {
    console.error('[realstack] failed to start:', (err as Error).message);
    process.exit(1);
  });
}
