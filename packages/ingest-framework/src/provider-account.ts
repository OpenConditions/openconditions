/** What a publisher was asked for lately and until when it is to be left alone. */
export interface ProviderBalance {
  /** Epoch ms before which nothing may be asked; 0 without a pause. */
  notBefore: number;
  /** Refusals and failures in a row, for a pause that grows with them. */
  failures: number;
  /** Requests and response bytes charged since the window opened. */
  requests: number;
  bytes: number;
}

/** The most that may be charged within one window. */
export interface ProviderBudget {
  windowMs: number;
  requests: number;
  bytes: number;
}

/** A charge that would go past the budget: nothing was sent for it. */
export class ProviderBudgetSpent extends Error {}

/**
 * One publisher's account, kept where neither a restart nor a move to another
 * process forgets it. Nothing here is permission to send a request.
 */
export interface ProviderAccount {
  read(): Promise<ProviderBalance>;
  /**
   * Charges one request before it is sent, with the most bytes its answer may
   * take: a process that ends before it knows leaves it spent. Throws
   * {@link ProviderBudgetSpent} where the window has no room for it.
   */
  charge(budget: ProviderBudget, bytes: number): Promise<void>;
  /** Gives back what an answer did not take of its charge. */
  refund(bytes: number): Promise<void>;
  /** Sets the pause and the failures it rests on; `0, 0` once the publisher answers again. */
  pause(notBefore: number, failures: number): Promise<void>;
}

/** Where the account of a publisher is found, by a key that names no credential. */
export type ProviderAccounts = (key: string) => ProviderAccount;

const EMPTY: ProviderBalance = { notBefore: 0, failures: 0, requests: 0, bytes: 0 };

/** Accounts of this process alone, for work without a database. */
export function memoryAccounts(now: () => number = Date.now): ProviderAccounts {
  const held = new Map<string, ProviderBalance & { openedAt: number }>();
  return (key) => {
    const entry = () => {
      const known = held.get(key) ?? { ...EMPTY, openedAt: now() };
      held.set(key, known);
      return known;
    };
    return {
      async read() {
        const { openedAt: _, ...balance } = entry();
        return balance;
      },
      async charge({ windowMs, requests, bytes: most }, bytes) {
        const at = entry();
        if (now() - at.openedAt >= windowMs)
          Object.assign(at, { openedAt: now(), requests: 0, bytes: 0 });
        if (at.requests + 1 > requests) throw new ProviderBudgetSpent("request budget exceeded");
        if (at.bytes + bytes > most) throw new ProviderBudgetSpent("byte budget exceeded");
        at.requests++;
        at.bytes += bytes;
      },
      async refund(bytes) {
        const at = entry();
        at.bytes = Math.max(0, at.bytes - bytes);
      },
      async pause(notBefore, failures) {
        Object.assign(entry(), { notBefore, failures });
      },
    };
  };
}
