import { memoryAccounts, type ProviderAccount } from "@openconditions/ingest-framework";
import { WorkSuperseded } from "../authority/superseded.js";

/**
 * Asks a publisher no sooner than its cache headers allow and one request at a
 * time, and leaves the whole source alone after a refusal. It stands apart from
 * what the polls publish, so a rejected decode still respects it, and the hold
 * lies in the publisher's account, so a restart does too.
 */
export class CachePacing {
  private readonly deadlines = new Map<string, number>();
  private blockedUntil = 0;
  private failures = 0;
  private turn: Promise<unknown> = Promise.resolve();

  private restored: Promise<void> | undefined;

  constructor(
    private readonly now: () => number = Date.now,
    private readonly account: ProviderAccount = memoryAccounts()("paced"),
  ) {}

  /** Takes up the hold an earlier process left, once. */
  async restore(): Promise<void> {
    this.restored ??= this.account.read().then(
      ({ notBefore, failures }) => {
        this.blockedUntil = Math.max(this.blockedUntil, notBefore);
        this.failures = Math.max(this.failures, failures);
      },
      (error: unknown) => {
        this.restored = undefined;
        throw error;
      },
    );
    await this.restored;
  }

  ready(urls: readonly string[], at: number): boolean {
    return at >= this.blockedUntil && urls.every((url) => at >= (this.deadlines.get(url) ?? 0));
  }

  wrap(upstream: typeof fetch, deadline = Infinity): typeof fetch {
    return ((input, init) => {
      const url = String(input);
      const run = this.turn.then(async () => {
        const sent = this.now();
        if (sent >= deadline) throw new Error("cumulative acquisition deadline");
        if (!this.ready([url], sent)) throw new Error("HTTP cache/backoff deadline");
        const budget = Number.isFinite(deadline)
          ? AbortSignal.timeout(Math.max(1, Math.ceil(deadline - sent)))
          : undefined;
        const headers = new Headers(init?.headers);
        headers.set("Cache-Control", "no-cache");
        let response: Response;
        try {
          response = await upstream(
            input,
            budget
              ? {
                  ...init,
                  headers,
                  signal: init?.signal ? AbortSignal.any([init.signal, budget]) : budget,
                }
              : { ...init, headers },
          );
        } catch (error) {
          // Ended from this side, the request says nothing of its publisher.
          if (init?.signal?.aborted || error instanceof WorkSuperseded) throw error;
          await this.backoff(this.now(), 0);
          throw error;
        }
        const usable = response.ok || response.status === 304;
        if (!usable) void response.body?.cancel().catch(() => {});
        try {
          await this.note(url, response, sent);
        } catch (error) {
          // What could not be stored is counted here all the same, and nobody gets the answer.
          if (usable) void response.body?.cancel().catch(() => {});
          throw error;
        }
        return response;
      });
      this.turn = run.catch(() => {});
      return run;
    }) as typeof fetch;
  }

  /** What an answer to a request of `sent` says of the next one. */
  private async note(url: string, response: Response, sent: number): Promise<void> {
    const received = this.now();
    if (response.status === 429 || response.status === 503) {
      const retry = response.headers.get("retry-after");
      const retryAt =
        retry !== null && /^\d+$/.test(retry)
          ? received + Number(retry) * 1000
          : Date.parse(retry ?? "");
      await this.backoff(received, Number.isFinite(retryAt) ? retryAt : 0);
      return;
    }
    if (!response.ok && response.status !== 304) {
      await this.backoff(received, 0);
      return;
    }
    const cache = response.headers.get("cache-control") ?? "";
    const maxAge = /(?:^|,)\s*max-age\s*=\s*"?(\d+)"?/i.exec(cache);
    const date = Date.parse(response.headers.get("date") ?? "");
    const age = Number(response.headers.get("age") ?? "0");
    const currentAge = Math.max(
      Number.isFinite(date) ? Math.max(0, received - date) : 0,
      Number.isFinite(age) && age >= 0 ? age * 1000 + received - sent : Infinity,
    );
    const lifetime =
      maxAge && !/(?:^|,)\s*(?:no-cache|no-store)\b/i.test(cache) ? Number(maxAge[1]) * 1000 : 0;
    // HTTP age limits reuse; source timestamps independently govern publication validity.
    this.deadlines.set(url, received + Math.max(0, lifetime - currentAge));
    if (this.failures > 0) await this.account.pause(0, 0);
    this.failures = 0;
  }

  private async backoff(received: number, retryAt: number): Promise<void> {
    this.failures = Math.min(this.failures + 1, 7);
    this.blockedUntil = Math.max(
      this.blockedUntil,
      retryAt,
      received + Math.min(3600000, 600000 * 2 ** (this.failures - 1)),
    );
    await this.account.pause(this.blockedUntil, this.failures);
  }
}

const pacings = new WeakMap<object, CachePacing>();

/** The pacing of one feed's polls: `owner` is what they share, `account` what the next process does. */
export function cachePacing(owner: object, account: ProviderAccount): CachePacing {
  const known = pacings.get(owner);
  if (known !== undefined) return known;
  const pacing = new CachePacing(Date.now, account);
  pacings.set(owner, pacing);
  return pacing;
}
