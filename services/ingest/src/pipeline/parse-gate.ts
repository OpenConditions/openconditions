import { coreLog } from "@openconditions/core/server";
import type { FeedPayloads } from "@openconditions/ingest-framework";

/**
 * Payloads of at least this many bytes (all roles of one poll together) are
 * parsed and written one feed at a time, also those read as a stream, by what
 * they decode to. A national register of this size
 * (IRVE's 133 MB CSV, BNetzA's 55 MB CSV, NDW's and OCPDB's OCPI dumps)
 * turns into hundreds of MB of drafts and stays on the heap until its write
 * commits, so two of them at once can exceed the heap cap.
 */
export const LARGE_PAYLOAD_BYTES = 16 * 1024 * 1024;

/** How many smaller payloads are parsed and written at once: as many as a small lane decodes, and their writes. */
const SMALL_AT_ONCE = 4;

/**
 * Bounds the parse-and-write of the scheduler's feeds. Large payloads take turns
 * one at a time and smaller ones a few at a time, apart from each other, so a
 * national register never holds a closure up.
 */
export interface ParseGate {
  /**
   * Runs `task` when it is its turn; the turn ends however `task` does. Those
   * waiting go by `group`, the one served longest ago first, and within one in
   * arrival order: a registry whose fifty feeds fall due at once has one turn
   * before everybody else's next, not fifty. `label` names the poll in the wait
   * report, and stands for a group of its own where none is given.
   */
  run<T>(bytes: number, task: () => T | Promise<T>, label?: string, group?: string): Promise<T>;
}

export interface ParseGateOptions {
  /** Told how long each payload waited for its turn, in ms. Default: logged above a second. */
  onWait?: (label: string, ms: number) => void;
  now?: () => number;
  /** How many payloads below the threshold run at once. */
  small?: number;
}

const logWait = (label: string, ms: number) => {
  if (ms >= 1000) coreLog.info(`[gate] ${label} waited ${Math.round(ms / 1000)}s for the gate`);
};

/** `size` turns at a time, shared out between groups. */
class FairTurns {
  #free: number;
  #served = 0;
  /** When each waiting group last had a turn, by the count of turns. */
  readonly #last = new Map<string, number>();
  readonly #waiting: { group: string; start: () => void }[] = [];

  constructor(size: number) {
    this.#free = size;
  }

  async take(group: string): Promise<void> {
    if (this.#free > 0) this.#free -= 1;
    else await new Promise<void>((start) => this.#waiting.push({ group, start }));
    this.#served += 1;
    this.#last.set(group, this.#served);
  }

  /** Hands the turn straight on, so nobody new gets in between. */
  give(): void {
    let next = 0;
    for (const [at, { group }] of this.#waiting.entries()) {
      const best = this.#waiting[next]?.group ?? group;
      if ((this.#last.get(group) ?? 0) < (this.#last.get(best) ?? 0)) next = at;
    }
    const [waiter] = this.#waiting.splice(next, 1);
    if (waiter !== undefined) {
      waiter.start();
      return;
    }
    this.#free += 1;
    // Nobody waits: who was served when matters to nobody any more.
    this.#last.clear();
  }
}

export function createParseGate(
  thresholdBytes = LARGE_PAYLOAD_BYTES,
  opts: ParseGateOptions = {},
): ParseGate {
  const now = opts.now ?? Date.now;
  const onWait = opts.onWait ?? logWait;
  const large = new FairTurns(1);
  const small = new FairTurns(opts.small ?? SMALL_AT_ONCE);
  return {
    async run(bytes, task, label = "a poll", group = label) {
      const turns = bytes < thresholdBytes ? small : large;
      const queued = now();
      await turns.take(group);
      try {
        if (turns === large || now() > queued) onWait(label, now() - queued);
        return await task();
      } finally {
        turns.give();
      }
    },
  };
}

/** The bytes of every payload of every role. */
export function payloadBytes(payloads: FeedPayloads): number {
  let total = 0;
  for (const buffers of Object.values(payloads)) {
    for (const buffer of buffers) total += buffer.length;
  }
  return total;
}
