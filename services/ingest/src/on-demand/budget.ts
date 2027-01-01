import { createHash, randomBytes } from "node:crypto";

/**
 * The most requests one read may cause, over every source, cell, page and retry
 * of it: a read over a wide area with many sources asks no more of publishers
 * than one over a small one.
 */
const MAX_REQUESTS_PER_READ = 128;

/** A bucket that fills evenly over a minute and holds at most a minute's worth. */
class MinuteBucket {
  #tokens: number;
  #at: number;

  constructor(
    readonly size: number,
    now: number,
  ) {
    this.#tokens = size;
    this.#at = now;
  }

  #fill(now: number): void {
    const gained = (Math.max(0, now - this.#at) / 60_000) * this.size;
    this.#tokens = Math.min(this.size, this.#tokens + gained);
    this.#at = now;
  }

  has(n: number, now: number): boolean {
    this.#fill(now);
    return this.#tokens >= n;
  }

  /** Takes `n`, or gives them back where it is negative. */
  take(n: number): void {
    this.#tokens = Math.min(this.size, this.#tokens - n);
  }

  /** The seconds until `n` are there. */
  waitSec(n: number): number {
    return Math.max(1, Math.ceil(((n - this.#tokens) / this.size) * 60));
  }

  isFull(now: number): boolean {
    this.#fill(now);
    return this.#tokens >= this.size;
  }
}

export interface DemandLimits {
  /** Requests a minute the reads of one caller may cause. */
  callerPerMinute: number;
  /** Requests a minute all reads of the instance may cause together. */
  instancePerMinute: number;
}

const DEFAULT_LIMITS: DemandLimits = { callerPerMinute: 256, instancePerMinute: 1024 };

/** The demand limits an operator set: whole numbers; unset, blank or invalid is the default. */
export function demandLimitsFromEnv(env: NodeJS.ProcessEnv = process.env): DemandLimits {
  const read = (name: string, fallback: number) => {
    const raw = env[name]?.trim() ?? "";
    const n = Number(raw);
    return raw !== "" && Number.isInteger(n) && n > 0 ? n : fallback;
  };
  return {
    callerPerMinute: read(
      "OPENCONDITIONS_ON_DEMAND_CALLER_PER_MINUTE",
      DEFAULT_LIMITS.callerPerMinute,
    ),
    instancePerMinute: read(
      "OPENCONDITIONS_ON_DEMAND_PER_MINUTE",
      DEFAULT_LIMITS.instancePerMinute,
    ),
  };
}

/** Why a read may ask for no more: its own budget is spent, or a minute's worth of its caller or of everyone is. */
export type Refusal = { by: "read" } | { by: "caller" | "instance"; waitSec: number };

/** Callers remembered at once; past it, those who have asked for nothing lately are forgotten. */
const MOST_CALLERS = 10_000;

/**
 * What all reads of this process may ask of publishers. Nobody who reads over
 * and over, and no crowd of them, spends a publisher's quota by themselves. A
 * caller is known by a digest under a key this process made up, in memory and
 * for about a minute: neither who reads nor where is written down.
 */
export class DemandBudget {
  readonly #limits: DemandLimits;
  readonly #now: () => number;
  readonly #salt = randomBytes(16);
  readonly #instance: MinuteBucket;
  readonly #callers = new Map<string, MinuteBucket>();

  constructor(limits: DemandLimits = DEFAULT_LIMITS, now: () => number = Date.now) {
    this.#limits = limits;
    this.#now = now;
    this.#instance = new MinuteBucket(limits.instancePerMinute, now());
  }

  get callers(): number {
    return this.#callers.size;
  }

  #caller(address: string): MinuteBucket {
    const key = createHash("sha256").update(this.#salt).update(address).digest("base64");
    const known = this.#callers.get(key);
    if (known !== undefined) return known;
    if (this.#callers.size >= MOST_CALLERS) this.#forget();
    const bucket = new MinuteBucket(this.#limits.callerPerMinute, this.#now());
    this.#callers.set(key, bucket);
    return bucket;
  }

  /** Forgets the callers a new bucket would treat the same, and then the oldest. */
  #forget(): void {
    const now = this.#now();
    for (const [key, bucket] of this.#callers) {
      if (bucket.isFull(now)) this.#callers.delete(key);
    }
    for (const key of this.#callers.keys()) {
      if (this.#callers.size < MOST_CALLERS) break;
      this.#callers.delete(key);
    }
  }

  /** The budget of one read of `address`; the operator's reads, which stand for many people, have no caller. */
  forRead(address: string | undefined, requests?: number): SearchBudget {
    const caller = address === undefined ? undefined : this.#caller(address);
    const now = this.#now;
    const shared: ["caller" | "instance", MinuteBucket][] = [["instance", this.#instance]];
    if (caller !== undefined) shared.unshift(["caller", caller]);
    return new SearchBudget(requests, {
      take(n) {
        // All or none: what one refuses, the other is not charged for.
        for (const [by, bucket] of shared) {
          if (!bucket.has(n, now())) return { by, waitSec: bucket.waitSec(n) };
        }
        for (const [, bucket] of shared) bucket.take(n);
        return undefined;
      },
      giveBack(n) {
        for (const [, bucket] of shared) bucket.take(-n);
      },
    });
  }
}

interface SharedBudget {
  take(requests: number): Refusal | undefined;
  giveBack(requests: number): void;
}

/** What one read may still ask of publishers. The cells it starts draw on it, those it joins do not. */
export class SearchBudget {
  #left: number;
  readonly #shared: SharedBudget | undefined;

  constructor(requests: number = MAX_REQUESTS_PER_READ, shared?: SharedBudget) {
    this.#left = requests;
    this.#shared = shared;
  }

  /** Takes `requests` if that many are left; else takes none and answers why. */
  take(requests: number): Refusal | undefined {
    if (requests > this.#left) return { by: "read" };
    const refused = this.#shared?.take(requests);
    if (refused === undefined) this.#left -= requests;
    return refused;
  }

  /** Returns what was taken for requests that were certainly never sent. The read has planned by then. */
  giveBack(requests: number): void {
    this.#shared?.giveBack(requests);
  }
}
