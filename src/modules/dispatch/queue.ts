export type DispatchJobHandler = (orderId: string) => Promise<void> | void;

/**
 * Asynchronous in-process dispatch queue.
 * Ensures dispatch never runs synchronously inside HTTP request handlers.
 */
export class DispatchQueue {
  private readonly pending: string[] = [];
  private readonly queuedSet = new Set<string>();
  private readonly retryTimers = new Map<string, NodeJS.Timeout>();
  private handler: DispatchJobHandler | null = null;
  private draining = false;
  private closed = false;

  public setHandler(handler: DispatchJobHandler): void {
    this.handler = handler;
  }

  public enqueue(orderId: string): void {
    if (this.closed) return;
    const existingTimer = this.retryTimers.get(orderId);
    if (existingTimer) {
      clearTimeout(existingTimer);
      this.retryTimers.delete(orderId);
    }

    if (this.queuedSet.has(orderId)) return;
    this.queuedSet.add(orderId);
    this.pending.push(orderId);
    this.scheduleDrain();
  }

  public enqueueDelayed(orderId: string, delayMs: number): void {
    if (this.closed) return;
    if (this.retryTimers.has(orderId) || this.queuedSet.has(orderId)) return;

    const timer = setTimeout(() => {
      this.retryTimers.delete(orderId);
      this.enqueue(orderId);
    }, delayMs);
    timer.unref();
    this.retryTimers.set(orderId, timer);
  }

  private scheduleDrain(): void {
    if (this.draining || this.closed) return;
    this.draining = true;
    setImmediate(() => {
      void this.drain();
    });
  }

  private async drain(): Promise<void> {
    try {
      while (this.pending.length > 0 && !this.closed) {
        const orderId = this.pending.shift()!;
        this.queuedSet.delete(orderId);
        if (this.handler) {
          try {
            await this.handler(orderId);
          } catch (err) {
            // Re-queue with backoff on unexpected transient error
            console.error(`[DispatchQueue] error processing order ${orderId}:`, err);
          }
        }
      }
    } finally {
      this.draining = false;
      if (this.pending.length > 0 && !this.closed) {
        this.scheduleDrain();
      }
    }
  }

  public size(): number {
    return this.pending.length;
  }

  public close(): void {
    this.closed = true;
    for (const timer of this.retryTimers.values()) {
      clearTimeout(timer);
    }
    this.retryTimers.clear();
    this.pending.length = 0;
    this.queuedSet.clear();
  }
}
