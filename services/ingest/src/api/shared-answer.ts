interface Shared<T> {
  basis: string;
  begun: number;
  pending: boolean;
  answer: Promise<T>;
}

/**
 * Lets requests share an answer that takes long to work out. Whoever asks under
 * the same key while one is being worked out, or for `maxAgeMs` after it was
 * begun, gets that one. `basis` is what an answer rests on, read before it is asked
 * for: one made on another basis is never shared, done or not. A failure is told to
 * those who waited for it, and the next request tries again.
 */
export function sharedAnswer<T>(
  maxAgeMs: number,
): (key: string, basis: string, work: () => Promise<T>) => Promise<T> {
  const latest = new Map<string, Shared<T>>();
  return (key, basis, work) => {
    const known = latest.get(key);
    if (known?.basis === basis && (known.pending || performance.now() - known.begun < maxAgeMs)) {
      return known.answer;
    }
    const shared: Shared<T> = { basis, begun: performance.now(), pending: true, answer: work() };
    latest.set(key, shared);
    shared.answer.then(
      () => {
        shared.pending = false;
      },
      () => {
        if (latest.get(key) === shared) latest.delete(key);
      },
    );
    return shared.answer;
  };
}
