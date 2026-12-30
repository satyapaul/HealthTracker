/**
 * In-process Server-Sent-Events hub: the local stand-in for the API Gateway
 * WebSocket push. Implements chat's ConnectionPush. A "connection" is one open
 * SSE response; connectionFor(userId) returns the user id while at least one
 * response is open, and push writes the frame to all of that user's responses.
 * Frames carry ids and flags only (no PHI), as the chat service already ensures.
 */
export interface SseSink {
  write(chunk: string): boolean;
  on(event: 'close', listener: () => void): unknown;
}
export class SseHub {
  private readonly sinks = new Map<string, Set<SseSink>>();
  /** Register an open response for a user; returns an unsubscribe function. */
  add(userId: string, sink: SseSink): () => void {
    let set = this.sinks.get(userId);
    if (!set) {
      set = new Set();
      this.sinks.set(userId, set);
    }
    set.add(sink);
    const remove = (): void => {
      const s = this.sinks.get(userId);
      if (!s) return;
      s.delete(sink);
      if (s.size === 0) this.sinks.delete(userId);
    };
    sink.on('close', remove);
    return remove;
  }
  connectionCount(userId: string): number {
    return this.sinks.get(userId)?.size ?? 0;
  }
  /** ConnectionPush.connectionFor: the user id doubles as the connection id. */
  async connectionFor(userId: string): Promise<string | null> {
    return this.connectionCount(userId) > 0 ? userId : null;
  }
  /** ConnectionPush.push: deliver to every open response of that user. */
  async push(connectionId: string, payload: Record<string, unknown>): Promise<boolean> {
    const set = this.sinks.get(connectionId);
    if (!set || set.size === 0) return false;
    const frame = `event: ${String(payload.type ?? 'message')}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const sink of set) sink.write(frame);
    return true;
  }
}
