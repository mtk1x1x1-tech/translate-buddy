import type { TranslationResponse } from './types';

// One lane per engine. Keep FIFO within each priority; age background work
// so a busy video cannot starve an open document.
export class TranslationLane {
  private limit = 4;
  private active = 0;
  private fast = 0;
  private ceiling = Infinity;
  private waiting: Array<{ key: string; priority: number; at: number; start: () => void }> = [];
  private pending = new Map<string, Promise<TranslationResponse>>();

  size(max: number): number {
    return Math.min(max, this.ceiling);
  }

  run(key: string, priority: number, count: number, task: () => Promise<TranslationResponse>) {
    const existing = this.pending.get(key);
    if (existing) {
      const queued = this.waiting.find(item => item.key === key);
      if (queued) queued.priority = Math.min(queued.priority, priority);
      return existing;
    }
    const ready = new Promise<void>(start => {
      this.waiting.push({ key, priority, at: Date.now(), start });
      this.pump();
    });
    const result = ready.then(async () => {
      const start = Date.now();
      try {
        const response = await task();
        const ms = Date.now() - start;
        if (ms > 4000 && count > 1) {
          this.reduce(count);
        } else if (ms < 1200 && ++this.fast >= 4) {
          this.fast = 0;
          this.limit = Math.min(4, this.limit + 1);
          if (this.ceiling < 50) this.ceiling++;
          else this.ceiling = Infinity;
        }
        return response;
      } catch (error) {
        if ((error as { code?: string })?.code === 'RATE_LIMITED') this.reduce(count);
        throw error;
      } finally {
        this.pending.delete(key);
        this.active--;
        this.pump();
      }
    });
    this.pending.set(key, result);
    return result;
  }

  private reduce(count: number) {
    this.limit = Math.max(1, Math.floor(this.limit / 2));
    this.ceiling = Math.min(this.ceiling, Math.max(1, Math.floor(count / 2)));
    this.fast = 0;
  }

  private pump() {
    while (this.active < this.limit && this.waiting.length) {
      this.waiting.sort((a, b) => (a.priority - b.priority) * 3000 + a.at - b.at);
      this.active++;
      this.waiting.shift()!.start();
    }
  }
}
