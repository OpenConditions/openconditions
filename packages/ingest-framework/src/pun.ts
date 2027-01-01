import { AcquisitionPort } from "./acquisition-port.js";
import { generationAnswers } from "./answer-stores.js";
import type { Env } from "./catalog/credentials.js";
import type { FetchFn } from "./catalog/types.js";
import { envInt } from "./env-number.js";
import { fetchGeneration, type ReadIndex } from "./fetch-generation.js";
import { withinTime } from "./fetch-planned.js";
import type { FetchOptions, FetchResult, FetchState } from "./fetch-types.js";
import {
  memoryAccounts,
  type ProviderAccount,
  type ProviderAccounts,
  ProviderBudgetSpent,
} from "./provider-account.js";
import { punCoordinationDirectory, withPunCoordination } from "./pun-coordination.js";

/** The mirror the PUN is read from: its host's limits hold for every client behind one address. */
const PUN_HOST = "cruscotto-italia.dati.gov.it";
export const PUN_ROOT = `https://${PUN_HOST}/data/`;
/** The most one answer may take: the manifest covers every product of the mirror. */
const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
// One in-process queue across feeds and fetch states; the persistent lease also
// coordinates participating processes. Operators manage independent NAT traffic.
let turn = Promise.resolve();
let next = 0;
/**
 * How long one pass may take, and what all passes that begin within a day may
 * spend together: a restart in the middle of one starts no new budget.
 */
export const PUN_BUDGET = {
  elapsedMs: 4 * 60 * 60 * 1000,
  windowMs: 24 * 60 * 60 * 1000,
  requests: 30006,
  bytes: 384 * 1024 * 1024,
} as const;
const PUN_LIMITS = {
  requests: PUN_BUDGET.requests,
  answerBytes: MAX_MANIFEST_BYTES,
  totalBytes: PUN_BUDGET.bytes,
};
const MAX_ELAPSED_MS = 24 * 60 * 60 * 1000;

/**
 * How long one acquisition may take: `OPENCONDITIONS_PUN_TIMEOUT_MS`, at most
 * the feed's daily cadence. Unset or not positive is the four-hour default.
 */
export function punElapsedMs(env: Env): number {
  const ms = envInt(env, "OPENCONDITIONS_PUN_TIMEOUT_MS", PUN_BUDGET.elapsedMs);
  return ms > 0 ? Math.min(ms, MAX_ELAPSED_MS) : PUN_BUDGET.elapsedMs;
}

function abortable<T>(work: Promise<T>, signal?: AbortSignal | null): Promise<T> {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason ?? Error("PUN aborted"));
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}
async function pause(ms: number, signal?: AbortSignal | null) {
  const until = Date.now() + Math.max(0, ms);
  signal?.throwIfAborted();
  while (Date.now() < until) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await abortable(
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.min(60000, until - Date.now()));
        }),
        signal,
      );
    } finally {
      clearTimeout(timer);
    }
  }
}
async function boundedBody(response: Response, limit: number, signal?: AbortSignal | null) {
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader)
    try {
      for (;;) {
        const { done, value } = await abortable(reader.read(), signal);
        if (done) break;
        size += value.length;
        if (size > limit) throw Error("PUN response exceeds byte budget");
        chunks.push(value);
      }
    } finally {
      // Cancellation must not hold the host queue waiting for an uncooperative stream.
      void reader.cancel().catch(() => {});
    }
  return Buffer.concat(chunks);
}
/** Whether an endpoint's URL is on the coordinated mirror. */
export const onPunHost = (url: string | undefined): boolean =>
  url?.startsWith(`https://${PUN_HOST}/`) === true;

/** {@link ProviderAccount.charge}, its refusal said in the mirror's name. */
async function charge(account: ProviderAccount, bytes: number): Promise<void> {
  try {
    await account.charge(PUN_BUDGET, bytes);
  } catch (error) {
    if (!(error instanceof ProviderBudgetSpent)) throw error;
    throw Error(`PUN ${error.message}; retry a later poll`, { cause: error });
  }
}

/**
 * Serialize through response consumption, so the budget covers open connections
 * too. What a request may cost is charged to the mirror's account before it is
 * sent and the rest given back after, and a refusal is noted there beside the
 * coordination directory other clients of the address read.
 */
export function punHostFetch(
  base: FetchFn,
  accounts: ProviderAccounts,
  deadline = Date.now() + PUN_BUDGET.elapsedMs,
): FetchFn {
  const account = accounts(PUN_HOST);
  return (async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!onPunHost(url)) return base(input, init);
    const most = url.endsWith("manifest.json") ? MAX_MANIFEST_BYTES : MAX_FILE_BYTES;
    const signal = init?.signal;
    const job = turn.then(() =>
      withPunCoordination(
        punCoordinationDirectory(),
        async (budget) => {
          next = Math.max(next, budget.next, (await account.read()).notBefore);
          signal?.throwIfAborted();
          for (let attempt = 0; attempt < 3; attempt++) {
            if (next >= deadline)
              throw Error("PUN backoff exceeds acquisition deadline; retry a later poll");
            await pause(next - Date.now(), signal);
            signal?.throwIfAborted();
            next = Date.now() + 1000;
            await budget.reserveUntil(next);
            await charge(account, most);
            let response: Response;
            try {
              response = await abortable(
                base(input, {
                  ...init,
                  headers: {
                    ...Object.fromEntries(new Headers(init?.headers)),
                    "User-Agent":
                      "OpenConditions-PUN/1.0 (+https://github.com/OpenConditions/openconditions)",
                  },
                }),
                signal,
              );
            } catch (error) {
              next = Math.max(next, Date.now() + 1000);
              await budget.reserveUntil(next);
              throw error;
            }
            // Disk latency before the call must not shorten actual request spacing.
            next = Math.max(next, Date.now() + 1000);
            try {
              await budget.reserveUntil(next);
            } catch (error) {
              void response.body?.cancel().catch(() => {});
              throw error;
            }
            if (response.status === 429 || (!response.ok && response.headers.has("retry-after"))) {
              const retry = response.headers.get("retry-after");
              const seconds = Number(retry);
              const retryDeadline =
                retry && Number.isFinite(seconds)
                  ? Date.now() + Math.max(0, seconds) * 1000
                  : Date.parse(retry ?? "");
              next = Math.max(
                next,
                !Number.isNaN(retryDeadline) ? retryDeadline : Date.now() + 60000 * 2 ** attempt,
              );
              try {
                await budget.reserveUntil(next);
                await account.pause(next, attempt + 1);
              } catch (error) {
                void response.body?.cancel().catch(() => {});
                throw error;
              }
              if (next >= deadline || attempt === 2) {
                void response.body?.cancel().catch(() => {});
                throw Error("PUN rate limited; retry a later poll");
              }
            }
            const body = await boundedBody(response, most, signal);
            await account.refund(most - body.length);
            if (response.status === 429) continue;
            return new Response([204, 205, 304].includes(response.status) ? null : body, {
              status: response.status,
              headers: response.headers,
            });
          }
          throw Error("PUN retry budget exhausted");
        },
        { deadline: Number.isFinite(deadline) ? deadline : undefined, signal },
      ),
    );
    turn = job.then(
      () => {},
      () => {},
    );
    return abortable(job, signal);
  }) as FetchFn;
}

/**
 * One pass over the PUN's municipal files: the reviewed manifest alone, under
 * the mirror's coordination and account, within `elapsedMs`.
 */
export async function acquirePun(
  base: FetchFn,
  indexUrl: string | undefined,
  readIndex: ReadIndex,
  state: FetchState | undefined,
  {
    signal,
    onHeldOver,
    accounts = memoryAccounts(),
    elapsedMs = PUN_BUDGET.elapsedMs,
  }: Pick<FetchOptions, "signal" | "onHeldOver" | "accounts"> & { elapsedMs?: number } = {},
): Promise<FetchResult> {
  if (indexUrl !== `${PUN_ROOT}manifest.json`)
    throw Error("PUN requires the public mirror manifest");
  const store = state && generationAnswers(state);
  // The mirror's account holds every pass of a day to the budget; the port, this one.
  const limits = { name: "PUN", ...PUN_LIMITS, timeoutSec: elapsedMs / 1000 };
  return withinTime(limits, signal, (within) => {
    const port = new AcquisitionPort({
      limits,
      fetch: punHostFetch(base, accounts, Date.now() + elapsedMs),
      signal: within,
      now: Date.now,
      store,
    });
    const cancelled = () => signal?.aborted === true;
    return fetchGeneration(indexUrl, readIndex, port, store, within, { onHeldOver, cancelled });
  });
}
