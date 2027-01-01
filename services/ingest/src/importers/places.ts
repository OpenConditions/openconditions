/** How urgently a place is wanted, and until when. */
export interface Wanted {
  /** Someone is waiting for the answer. */
  interactive?: boolean;
  signal?: AbortSignal | undefined;
}

interface Waiting {
  interactive: boolean;
  start: () => void;
  fail: (reason: Error) => void;
}

/**
 * A bounded number of places, given to whoever waits for an answer first and
 * otherwise in the order asked. The reserved ones of them are never given to
 * work nobody waits for, so a read does not stand behind polls.
 */
export class Places {
  readonly #size: number;
  readonly #reserved: number;
  #taken = 0;
  /** The places of work nobody waits for. */
  #background = 0;
  #waiting: Waiting[] = [];
  #closed: Error | undefined;

  constructor(size: number, reserved = 0) {
    this.#size = size;
    this.#reserved = reserved;
  }

  /** Waits for a place and returns what gives it back. */
  async take({ interactive = false, signal }: Wanted = {}): Promise<() => void> {
    signal?.throwIfAborted();
    if (this.#closed) throw this.#closed;
    const queued = this.#waiting.some((other) => other.interactive || !interactive);
    if (queued || !this.#free(interactive)) await this.#turn(interactive, signal);
    else this.#count(interactive, 1);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.#count(interactive, -1);
      this.#next();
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

  /** Hands the free places on. Who waits for an answer stands before everyone else. */
  #next(): void {
    for (;;) {
      const first = this.#waiting[0];
      if (first === undefined || !this.#free(first.interactive)) return;
      this.#waiting.shift();
      this.#count(first.interactive, 1);
      first.start();
    }
  }

  async #turn(interactive: boolean, signal: AbortSignal | undefined): Promise<void> {
    let onAbort: (() => void) | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        const entry: Waiting = { interactive, start: resolve, fail: reject };
        onAbort = () => {
          this.#waiting = this.#waiting.filter((other) => other !== entry);
          reject(signal?.reason);
          this.#next();
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        const after = interactive ? this.#waiting.findIndex((w) => !w.interactive) : -1;
        this.#waiting.splice(after < 0 ? this.#waiting.length : after, 0, entry);
      });
    } finally {
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
  }
}
