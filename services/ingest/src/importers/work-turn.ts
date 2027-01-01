import { coreLog } from "@openconditions/core/server";
import type { Places, Wanted } from "./places.js";

/**
 * One piece of work that decodes: a poll, a cell, or a single table. A large
 * one takes the one place there is for large work when its decode begins, and
 * keeps it until the work ends: what it decoded stays on the service's heap
 * until its records are committed, and two national registers there at once
 * can exceed it.
 */
export class WorkTurn {
  readonly #label: string;
  readonly #onBegin: () => void;
  #release: (() => void) | undefined;

  /** `label` names the work in the log; `onBegin` is told once a decode need not wait any more. */
  constructor(label: string, onBegin: () => void = () => {}) {
    this.#label = label;
    this.#onBegin = onBegin;
  }

  /** Begins a decode of the work, which is large where `place` is given. */
  async begin(place: Places | undefined, wanted: Wanted): Promise<void> {
    if (place !== undefined && this.#release === undefined) {
      const queued = Date.now();
      this.#release = await place.take(wanted);
      const waited = Date.now() - queued;
      if (waited >= 1000) {
        coreLog.info(`[importer] ${this.#label} waited ${Math.round(waited / 1000)}s for its turn`);
      }
    }
    this.#onBegin();
  }

  /** Ends the work, however it went. */
  end(): void {
    this.#release?.();
    this.#release = undefined;
  }
}
