import type { InvocationInput, InvocationLimits } from "./messages.js";

/** The inputs of an invocation come to more than it allows. */
export class InputExceeded extends Error {
  constructor(what: string, limit: number) {
    super(`the ${what} exceed ${limit} bytes`);
    this.name = "InputExceeded";
  }
}

/**
 * What the inputs of one invocation may still take, counted alike by the host
 * and by every child. A body is sent once, however many inputs name it, and
 * counts as sent whether or not the child still has it. Each input counts once
 * decoded, also where the child decoded it for an earlier invocation. So what
 * a cold child refuses, a warm one refuses as well.
 *
 * The sizes the invocation states are taken when it is made, before a byte is
 * sent or held. What it does not state is taken as it comes, before it is kept.
 */
export class InputBudget {
  readonly #limits: Pick<InvocationLimits, "inputBytes" | "decodedBytes">;
  #sent: number;
  #decoded: number;
  /** What each input has been counted for already, decoded. */
  readonly #stated: number[];

  constructor(
    inputs: readonly InvocationInput[],
    limits: Pick<InvocationLimits, "inputBytes" | "decodedBytes">,
  ) {
    this.#limits = limits;
    this.#sent = limits.inputBytes;
    this.#decoded = limits.decodedBytes;
    const bodies = new Set<string>();
    this.#stated = inputs.map((input) => {
      if (input.delivery === "stream") return 0;
      if (!bodies.has(input.digest)) this.sent(input.bytes);
      bodies.add(input.digest);
      const stated = Math.max(
        input.encoding === "identity" ? input.bytes : 0,
        input.decodedBytes ?? 0,
      );
      this.#take(stated);
      return stated;
    });
  }

  /** Bytes of a stream, whose size nobody knew. */
  sent(bytes: number): void {
    this.#sent -= bytes;
    if (this.#sent < 0) throw new InputExceeded("inputs", this.#limits.inputBytes);
  }

  /** Bytes an input decoded to, the ones it was stated with taken already. */
  decoded(input: number, bytes: number): void {
    const stated = this.#stated[input] ?? 0;
    this.#stated[input] = Math.max(0, stated - bytes);
    this.#take(Math.max(0, bytes - stated));
  }

  /** The most an input may still decode to. */
  room(input: number): number {
    return this.#decoded + (this.#stated[input] ?? 0);
  }

  #take(bytes: number): void {
    this.#decoded -= bytes;
    if (this.#decoded < 0) throw new InputExceeded("decoded inputs", this.#limits.decodedBytes);
  }
}
