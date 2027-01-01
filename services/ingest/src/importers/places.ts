/** How urgently a place is wanted, by whom, and until when. */
export interface Wanted {
  /** Someone is waiting for the answer. */
  interactive?: boolean;
  /** Who shares one turn with others like it: the registry a feed was found in. */
  group?: string | undefined;
  signal?: AbortSignal | undefined;
}

interface Waiting {
  interactive: boolean;
  group: string;
  start: () => void;
  fail: (reason: Error) => void;
}

/**
 * A bounded number of places. Whoever waits for an answer is served first, in
 * the order asked; the others by group, the one served longest ago first, and in
 * the order asked within one: a registry whose fifty feeds fall due at once has
 * one turn before everybody else's next, not fifty. The reserved places are
 * never given to work nobody waits for, so a read does not stand behind polls.
 */
export class Places {
  readonly #size: number;
  readonly #reserved: number;
  #taken = 0;
  /** The places of work nobody waits for. */
  #background = 0;
  readonly #waiting: Waiting[] = [];
  #served = 0;
  /** When each group last had a place, by the count of those given. */
  readonly #last = new Map<string, number>();
  #closed: Error | undefined;

  constructor(size: number, reserved = 0) {
    this.#size = size;
    this.#reserved = reserved;
  }

  /** Waits for a place and returns what gives it back. */
  async take({ interactive = false, group = "", signal }: Wanted = {}): Promise<() => void> {
    signal?.throwIfAborted();
    if (this.#closed) throw this.#closed;
    const queued = this.#waiting.some((other) => other.interactive || !interactive);
    if (queued || !this.#free(interactive)) await this.#turn({ interactive, group }, signal);
    else this.#give({ interactive, group });
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.#count(interactive, -1);
      this.#next();
      // Nobody waits: who was served when matters to nobody any more.
      if (this.#waiting.length === 0) this.#last.clear();
    };
  }

  /** Refuses whoever waits and whoever comes. */
  close(reason: Error): void {
    this.#closed = reason;
    for (const { fail } of this.#waiting.splice(0)) fail(reason);
  }

  #free(interactive: boolean): boolean {
    return (
      this.#taken < this.#size && (interactive || this.#background < this.#size - this.#reserved)
    );
  }

  #count(interactive: boolean, by: number): void {
    this.#taken += by;
    if (!interactive) this.#background += by;
  }

  #give({ interactive, group }: Pick<Waiting, "interactive" | "group">): void {
    this.#count(interactive, 1);
    // A read costs its registry's polls no turn of theirs.
    if (!interactive) this.#last.set(group, ++this.#served);
  }

  /** Whose turn is next: undefined when nobody waits. */
  #first(): Waiting | undefined {
    const reader = this.#waiting.find(({ interactive }) => interactive);
    if (reader !== undefined) return reader;
    const last = ({ group }: Waiting) => this.#last.get(group) ?? 0;
    return this.#waiting.reduce<Waiting | undefined>(
      (best, other) => (best === undefined || last(other) < last(best) ? other : best),
      undefined,
    );
  }

  /** Hands the free places straight on, so nobody new gets in between. */
  #next(): void {
    for (;;) {
      const first = this.#first();
      if (first === undefined || !this.#free(first.interactive)) return;
      this.#leave(first);
      this.#give(first);
      first.start();
    }
  }

  #leave(entry: Waiting): void {
    const at = this.#waiting.indexOf(entry);
    if (at >= 0) this.#waiting.splice(at, 1);
  }

  async #turn(
    wanted: Pick<Waiting, "interactive" | "group">,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    let onAbort: (() => void) | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        const entry: Waiting = { ...wanted, start: resolve, fail: reject };
        onAbort = () => {
          this.#leave(entry);
          reject(signal?.reason);
          this.#next();
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        this.#waiting.push(entry);
      });
    } finally {
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
  }
}
