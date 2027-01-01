/** Pages of one peer waiting for their turn before the next is asked to come back. */
const MAX_WAITING_PAGES = 4;

/** Stands for every anonymous reader: together they have one peer's turn, and a longer queue. */
export const ANONYMOUS = "\u0000anonymous";
const MAX_WAITING_ANONYMOUS = 20;

/**
 * Whose page is made next, of whatever kind: what holds now, events, the public
 * journal or a stream's next page. So many are made at once, one of them for any one
 * peer, and the peers waiting take turns: whoever asks for many at once waits
 * for itself and for nobody longer than one page.
 */
export class PageLane {
  readonly #running = new Set<string>();
  /** By peer, the one whose turn is next first. */
  readonly #waiting = new Map<string, (() => void)[]>();

  constructor(
    readonly atOnce: number,
    readonly maxWaiting = MAX_WAITING_PAGES,
  ) {}

  /**
   * Runs `make` in the peer's turn; undefined when too many of its own wait
   * already, or when whoever asked is `gone` before its turn came.
   */
  async run<T>(peerId: string, make: () => Promise<T>, gone?: AbortSignal): Promise<T | undefined> {
    if (this.#running.size >= this.atOnce || this.#running.has(peerId)) {
      const queue = this.#waiting.get(peerId) ?? [];
      const room = peerId === ANONYMOUS ? MAX_WAITING_ANONYMOUS : this.maxWaiting;
      if (queue.length >= room) return undefined;
      const wanted = await new Promise<boolean>((resolve) => {
        const start = () => resolve(true);
        queue.push(start);
        this.#waiting.set(peerId, queue);
        gone?.addEventListener("abort", () => {
          const place = queue.indexOf(start);
          // Its turn came: every answer's connection closes in the end.
          if (place === -1) return;
          queue.splice(place, 1);
          if (queue.length === 0) this.#waiting.delete(peerId);
          resolve(false);
        });
      });
      if (!wanted) return undefined;
    } else {
      this.#running.add(peerId);
    }
    try {
      return await make();
    } finally {
      this.#running.delete(peerId);
      this.#next();
    }
  }

  /** Starts what may start now, and puts a peer that had its turn behind the others. */
  #next(): void {
    for (const [peerId, queue] of [...this.#waiting]) {
      if (this.#running.size >= this.atOnce) return;
      if (this.#running.has(peerId)) continue;
      const start = queue.shift();
      this.#waiting.delete(peerId);
      if (queue.length > 0) this.#waiting.set(peerId, queue);
      this.#running.add(peerId);
      start?.();
    }
  }
}
