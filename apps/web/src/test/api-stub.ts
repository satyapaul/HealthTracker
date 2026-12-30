import { vi } from 'vitest';

export interface RecordedCall {
  url: string;
  method: string;
  body: unknown;
}

/**
 * Stub global fetch with an envelope-returning handler. The handler and the
 * recorded calls see the request path + query only (the configured API base
 * URL differs between environments, so tests must not depend on it).
 */
export function stubApi(handler: (url: string, call: RecordedCall) => unknown) {
  const calls: RecordedCall[] = [];
  const fn = vi.fn((input: string, init?: RequestInit) => {
    const u = new URL(input, 'http://test.local');
    const call: RecordedCall = {
      url: `${u.pathname}${u.search}`,
      method: init?.method ?? 'GET',
      body: init?.body ? safeJson(init.body) : undefined,
    };
    calls.push(call);
    return Promise.resolve({
      ok: true,
      status: 200,
      text: () =>
        Promise.resolve(
          JSON.stringify({ success: true, data: handler(call.url, call), error: null })
        ),
    } as unknown as Response);
  });
  vi.stubGlobal('fetch', fn);
  return { calls, fetchMock: fn };
}

function safeJson(body: BodyInit): unknown {
  try {
    return JSON.parse(String(body));
  } catch {
    return body;
  }
}
