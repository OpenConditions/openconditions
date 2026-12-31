/**
 * Which feeds this process no longer works for, though it started with them:
 * their approval, assignment or definition moved on. Their timers stop and a
 * poll under way ends at once, rather than at its next request or its commit,
 * where the database would refuse it.
 */
export class Retirements {
  readonly #feeds = new Map<string, AbortController>();

  #of(feedId: string): AbortController {
    let controller = this.#feeds.get(feedId);
    if (controller === undefined) {
      controller = new AbortController();
      this.#feeds.set(feedId, controller);
    }
    return controller;
  }

  signalFor(feedId: string): AbortSignal {
    return this.#of(feedId).signal;
  }

  /** Ends the feed's work here for good; a restart may take it up again. Says whether it was at work. */
  retire(feedId: string): boolean {
    const controller = this.#of(feedId);
    if (controller.signal.aborted) return false;
    controller.abort(new Error(`${feedId} was withdrawn or changed`));
    return true;
  }
}
