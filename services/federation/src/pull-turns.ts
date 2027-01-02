type Step = "walk" | "events";

/** Allow one urgent page between ordinary turns. Each kind of data keeps
 * its own place, even when a check reorders the work or a round ends. */
export class PullTurns {
  #priority: number | undefined;
  readonly #after = { walk: 0, events: 0 };
  #eventsNext = false;

  get canPrioritize(): boolean {
    return this.#priority === undefined;
  }

  priority(ref: number) {
    this.#priority = ref;
  }

  idle() {
    this.#priority = undefined;
  }

  steps(): readonly [Step, Step] {
    return this.#eventsNext ? ["events", "walk"] : ["walk", "events"];
  }

  order(step: Step, refs: number[]): number[] {
    const after = this.#after[step];
    // The walk just served can still take the turn if no sibling is ready.
    const last = step === "walk" ? this.#priority : undefined;
    return refs.sort(
      (a, b) =>
        Number(a === last) - Number(b === last) || Number(a <= after) - Number(b <= after) || a - b,
    );
  }

  ordinary(step: Step, ref: number) {
    this.#after[step] = ref;
    this.#eventsNext = step === "walk";
    this.#priority = undefined;
  }
}
