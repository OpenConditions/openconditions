/** A first-in, first-out gate letting `size` holders through at a time. */
export class Gate {
  #active = 0;
  readonly #waiting: (() => void)[] = [];

  constructor(private readonly size: number) {}

  /** Waits for a place, unless `signal` ends the wait first: undefined then, having taken none. */
  async run<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T | undefined> {
    if (signal.aborted) return undefined;
    if (this.#active < this.size) this.#active++;
    else if (!(await this.#turn(signal))) return undefined;
    try {
      return await fn();
    } finally {
      // The slot passes straight to the next waiter, so none is overtaken.
      const next = this.#waiting.shift();
      if (next) next();
      else this.#active--;
    }
  }

  #turn(signal: AbortSignal): Promise<boolean> {
    return new Promise((resolve) => {
      const leave = () => {
        const at = this.#waiting.indexOf(enter);
        if (at < 0) return;
        this.#waiting.splice(at, 1);
        resolve(false);
      };
      const enter = () => {
        signal.removeEventListener("abort", leave);
        resolve(true);
      };
      signal.addEventListener("abort", leave, { once: true });
      this.#waiting.push(enter);
    });
  }
}
