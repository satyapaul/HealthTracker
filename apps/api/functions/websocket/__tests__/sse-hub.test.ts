import { describe, expect, it } from 'vitest';
import { SseHub, type SseSink } from '../adapters/sse-hub';
function sink() {
  const frames: string[] = [];
  let onClose: () => void = () => undefined;
  const s: SseSink = {
    write: (c) => (frames.push(c), true),
    on: (_e, l) => {
      onClose = l;
    },
  };
  return { s, frames, close: () => onClose() };
}
describe('SseHub', () => {
  it('pushes to the connected user only', async () => {
    const hub = new SseHub();
    const a = sink();
    const b = sink();
    hub.add('user-a', a.s);
    hub.add('user-b', b.s);
    expect(await hub.connectionFor('user-a')).toBe('user-a');
    expect(await hub.connectionFor('nobody')).toBeNull();
    expect(await hub.push('user-a', { type: 'chat.message', messageId: 'm1' })).toBe(true);
    expect(a.frames).toHaveLength(1);
    expect(a.frames[0]).toContain('event: chat.message');
    expect(a.frames[0]).toContain('"messageId":"m1"');
    expect(b.frames).toHaveLength(0);
  });
  it('drops a user once the response closes', async () => {
    const hub = new SseHub();
    const a = sink();
    hub.add('user-a', a.s);
    a.close();
    expect(await hub.connectionFor('user-a')).toBeNull();
    expect(await hub.push('user-a', { type: 'x' })).toBe(false);
  });
});
