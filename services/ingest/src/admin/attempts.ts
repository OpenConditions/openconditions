import { RequestConflict } from "../instance/decisions.js";

/** Only an identical request can share work. An upload cannot be compared until it has arrived. */
export class Attempts {
  readonly #running = new Map<
    string,
    { fingerprint: string | undefined; work: Promise<unknown> }
  >();

  run<T>(
    keys: readonly string[],
    fingerprint: string | undefined,
    work: () => Promise<T>,
  ): Promise<T> {
    for (const key of keys) {
      const running = this.#running.get(key);
      if (running) {
        if (!fingerprint || fingerprint !== running.fingerprint) throw new RequestConflict();
        return running.work as Promise<T>;
      }
    }
    const begun = Promise.resolve()
      .then(work)
      .finally(() => {
        for (const key of keys) this.#running.delete(key);
      });
    for (const key of keys) this.#running.set(key, { fingerprint, work: begun });
    return begun;
  }

  isRunning(key: string): boolean {
    return this.#running.has(key);
  }
}
