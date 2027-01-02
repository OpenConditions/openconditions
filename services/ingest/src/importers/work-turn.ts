import { coreLog } from "@openconditions/core/server";
import { Places, type Wanted } from "./places.js";

/** What a decode is about to read, and whether that makes its work large. */
export interface Weight {
  bytes: number;
  large: boolean;
}

/** How many smaller pieces of work nobody waits for are decoded and written at once. */
const SMALL_AT_ONCE = 4;

/**
 * The places all work that decodes takes: a large piece one at a time, smaller
 * ones a few at a time, and one more of them for a read. They are apart from each
 * other, so a national register never holds a closure up.
 */
export class Turns {
  readonly #large = new Places(1);
  readonly #small = new Places(SMALL_AT_ONCE + 1, 1);

  of({ large }: Weight): Places {
    return large ? this.#large : this.#small;
  }

  /** Refuses whoever waits and whoever comes. */
  close(reason: Error): void {
    this.#large.close(reason);
    this.#small.close(reason);
  }
}

export interface WorkTurnOptions {
  /** With whom the work shares its turns; default itself alone. */
  group?: string;
  /** Throws where there is no room for what the decode will write; asked once its turn has come. */
  room?: ((decode: Weight) => Promise<void>) | undefined;
  /** Told once a decode need not wait any more. */
  onBegin?: () => void;
}

/**
 * One piece of work that decodes: a poll, a cell, or a single table. It takes a
 * place when its first decode begins and keeps it until the work ends: what it
 * decoded stays on the service's heap until its records are committed, and two
 * national registers there at once can exceed it.
 */
export class WorkTurn {
  readonly #label: string;
  readonly #options: WorkTurnOptions;
  #held: { place: Places; release: () => void } | undefined;

  /** `label` names the work in the log. */
  constructor(label: string, options: WorkTurnOptions = {}) {
    this.#label = label;
    this.#options = options;
  }

  get group(): string {
    return this.#options.group ?? this.#label;
  }

  /** Begins a decode of the work in one of `turns`; without, it only has to have room. */
  async begin(turns: Turns | undefined, decode: Weight, wanted: Wanted): Promise<void> {
    const place = turns?.of(decode);
    if (place !== undefined && (this.#held === undefined || decode.large)) {
      await this.#take(place, wanted);
    }
    await this.#options.room?.(decode);
    this.#options.onBegin?.();
  }

  async #take(place: Places, wanted: Wanted): Promise<void> {
    if (this.#held?.place === place) return;
    // Work that turns out large gives its small place back first: nobody small waits behind it.
    this.end();
    const queued = Date.now();
    const release = await place.take({ ...wanted, group: this.group });
    this.#held = { place, release };
    const waited = Date.now() - queued;
    if (waited >= 1000) {
      coreLog.info(`[importer] ${this.#label} waited ${Math.round(waited / 1000)}s for its turn`);
    }
  }

  /** Ends the work, however it went. */
  end(): void {
    this.#held?.release();
    this.#held = undefined;
  }
}
