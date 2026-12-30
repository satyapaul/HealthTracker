/**
 * notification Lambda entry (WP 4.1 — LLD §4.7-4.11).
 *
 * One source file backs multiple functions in ComputeStack (see
 * infra/lib/stacks/compute-stack.ts):
 *   - the dispatcher uses the default `handler` (trigger: notification-events)
 *   - each channel sender uses a namespaced export: `sms.handler`,
 *     `whatsapp.handler`, `email.handler`, `inapp.handler`
 *     (trigger: the matching notification-<channel>.fifo queue)
 *
 * Entries are thin: parse the SQS batch, delegate to the dispatcher/sender
 * service with deps built from env. All logic is in dispatcher.ts / sender.ts,
 * which take deps as parameters so unit tests inject fakes.
 */
import type { Channel, ChannelMessage, NotificationEvent } from './events';
import { dispatchEvent } from './dispatcher';
import { sendMessage } from './sender';
import { buildDispatcherDeps, buildHttpDeps, buildSenderDeps } from './factory';
import type { NotificationHttpDeps } from './deps';
import type { NotificationRequest, Principal, UserRole } from './http';
import { route } from './router';

/** Minimal SQS event shape (records with JSON string bodies). */
export interface SqsRecord {
  body?: string;
}
export interface SqsEvent {
  Records?: SqsRecord[];
}

function parseRecords<T>(event: SqsEvent): T[] {
  const out: T[] = [];
  for (const rec of event.Records ?? []) {
    if (typeof rec.body === 'string' && rec.body.length > 0) {
      out.push(JSON.parse(rec.body) as T);
    }
  }
  return out;
}

// ── Dispatcher (notification-events) ──────────────────────────────────────────
export const handler = async (event: SqsEvent): Promise<void> => {
  const deps = buildDispatcherDeps(process.env);
  for (const ev of parseRecords<NotificationEvent>(event)) {
    await dispatchEvent(deps, ev);
  }
};

/** Build a channel sender's Lambda handler. */
function senderHandler(channel: Channel) {
  return async (event: SqsEvent): Promise<void> => {
    const deps = buildSenderDeps(channel);
    for (const msg of parseRecords<ChannelMessage>(event)) {
      await sendMessage(deps, msg);
    }
  };
}

export const sms = { handler: senderHandler('sms') };
export const whatsapp = { handler: senderHandler('whatsapp') };
export const email = { handler: senderHandler('email') };
export const inapp = { handler: senderHandler('inapp') };

// ── HTTP surface (GET /notifications, PATCH /notifications/{id}/read) ────────
export interface ApiGatewayEvent {
  httpMethod?: string;
  path?: string;
  rawPath?: string;
  headers?: Record<string, string | undefined> | null;
  body?: string | null;
  pathParameters?: Record<string, string | undefined> | null;
  queryStringParameters?: Record<string, string | undefined> | null;
  requestContext?: {
    http?: { method?: string; path?: string };
    authorizer?: { lambda?: Record<string, unknown>; [key: string]: unknown };
  };
}
export interface ApiGatewayResult {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}
const VALID_ROLES: readonly UserRole[] = ['patient', 'caregiver', 'doctor', 'admin'];
function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}
function extractPrincipal(event: ApiGatewayEvent): Principal | null {
  const authz = event.requestContext?.authorizer;
  if (!authz) return null;
  const ctx = (authz.lambda as Record<string, unknown> | undefined) ?? authz;
  const userId = asString(ctx.userId);
  const role = asString(ctx.role);
  const patientId = asString(ctx.patientId);
  if (!userId || !role || !(VALID_ROLES as readonly string[]).includes(role)) return null;
  return { userId, role: role as UserRole, patientId: patientId ?? '' };
}
function toRequest(event: ApiGatewayEvent): NotificationRequest {
  return {
    method: event.httpMethod ?? event.requestContext?.http?.method ?? 'GET',
    path: event.path ?? event.rawPath ?? event.requestContext?.http?.path ?? '/',
    headers: event.headers ?? {},
    body: event.body ?? null,
    principal: extractPrincipal(event),
    pathParams: event.pathParameters ?? {},
    query: event.queryStringParameters ?? {},
  };
}
let cachedHttpDeps: NotificationHttpDeps | undefined;
export const httpHandler = async (event: ApiGatewayEvent): Promise<ApiGatewayResult> => {
  cachedHttpDeps ??= buildHttpDeps(process.env);
  const res = await route(cachedHttpDeps, toRequest(event));
  return { statusCode: res.statusCode, headers: res.headers, body: res.body };
};
export const httpHandlerWithDeps = (deps: NotificationHttpDeps) => {
  return async (event: ApiGatewayEvent): Promise<ApiGatewayResult> => {
    const res = await route(deps, toRequest(event));
    return { statusCode: res.statusCode, headers: res.headers, body: res.body };
  };
};
