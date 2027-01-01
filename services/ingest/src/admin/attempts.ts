/**
 * What this process is working on for its callers, by the names they look it up
 * under. One whose answer is lost asks by them whether it is still under way,
 * and one sent again meanwhile is not worked on twice.
 */
export class Attempts {
  readonly #running = new Map<string, Promise<unknown>>();

  /** Does `work` under every one of `keys`, or waits with whoever does it already. */
  run<T>(keys: readonly string[], work: () => Promise<T>): Promise<T> {
    for (const key of keys) {
      const running = this.#running.get(key);
      if (running !== undefined) return running as Promise<T>;
    }
    const begun = work().finally(() => {
      for (const key of keys) this.#running.delete(key);
    });
    for (const key of keys) this.#running.set(key, begun);
    return begun;
  }

  isRunning(key: string): boolean {
    return this.#running.has(key);
  }
}
