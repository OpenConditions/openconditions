import type { AcquisitionDescriptor } from "@openconditions/importer-contract";
import {
  AcquisitionPort,
  type AnswerStore,
  type FetchGuardOptions,
  guardedFetch,
  type HeldAnswer,
  type LookupFn,
  type PortRequest,
} from "@openconditions/ingest-framework";

/** One document as it is kept between polls. */
export interface JmaDownload {
  /** Base64. */
  body: string;
  etag?: string;
  modified?: string;
  /** When the publisher last confirmed it, and when its bytes came. */
  checkedAt: number;
  acquiredAt: number;
  /** An index's own clock, as its reader read it. */
  publishedAt?: string;
}

/** The documents and the daily budget all workers share. */
export interface JmaDownloadStore {
  /** Keeps every other worker from asking for these URLs until {@link release}. */
  claim(urls: readonly string[]): Promise<void>;
  /** The document kept of a URL, which no other worker asks for until {@link release}. */
  hold(url: string): Promise<JmaDownload | undefined>;
  /** Keeps a document independently of what becomes of the poll. */
  save(url: string, value: JmaDownload): Promise<void>;
  /** Lets go of every URL held. */
  release(): Promise<void>;
  /** Sets `cap` bytes of today's budget aside for a poll of `at`, and says which UTC day they are of. */
  reserve(egress: string, at: number, cap: number): Promise<string>;
  settle(egress: string, day: string, reserved: number, received: number): Promise<void>;
}

export const JMA_DAILY_BYTES = 8_000_000_000;

/** How far JMA's clock may be ahead of this one. */
const AHEAD_MS = 60_000;
/** A report older than this is not asked for: the store has let go of its like. */
const REPORT_HORIZON_MS = 45 * 86_400_000;
const REQUEST_TIMEOUT_MS = 20_000;

const isIndex = ({ operation }: Pick<PortRequest, "operation">) => operation === "index";
const isLong = (url: string) => url.endsWith("_l.xml");

/**
 * What JMA's documents are kept by. A report is immutable, so one kept is not
 * asked for again; an index is asked for at most once a minute, the long one
 * once an hour, and is refused when its clock runs backwards or ahead. The
 * largest answer is reserved from the day's budget before it is asked for, and
 * one that did not end leaves its reservation standing.
 */
function jmaAnswers(
  store: JmaDownloadStore,
  { egress, answerBytes, now }: { egress: string; answerBytes: number; now: () => number },
): AnswerStore {
  const held = new Map<string, JmaDownload | undefined>();
  return {
    claim: (requests) => store.claim(requests.map(({ url }) => url)),
    async hold(request, at) {
      const { url } = request;
      const index = isIndex(request);
      if (!index) assertRecent(String(request.arguments["message"]), at);
      const kept = await store.hold(url);
      held.set(url, kept);
      if (kept === undefined) return undefined;
      if (index && (!Number.isFinite(kept.checkedAt) || kept.checkedAt > at + AHEAD_MS)) {
        throw new Error("JMA: invalid index transport check time");
      }
      const stands = !index || at - kept.checkedAt < (isLong(url) ? 3_600_000 : 60_000);
      const { body, etag, modified, acquiredAt } = kept;
      const answer = {
        body: Buffer.from(body, "base64"),
        etag,
        lastModified: modified,
        acquiredAt,
      };
      return { answer, stands };
    },
    async pay(at) {
      const day = await store.reserve(egress, at, answerBytes);
      return (received) => store.settle(egress, day, answerBytes, received);
    },
    admit(request, response, at) {
      if (isIndex(request)) {
        assertFreshTransport(response, at, isLong(request.url) ? 7_200_000 : 600_000);
      }
    },
    async keep(request, { publishedAt }, answer) {
      const { url } = request;
      const before = held.get(url);
      if (isIndex(request)) {
        if (publishedAt === undefined) throw new Error("JMA: index without its publication clock");
        const published = Date.parse(publishedAt);
        if (published > now() + AHEAD_MS) throw new Error("JMA: future index publication");
        if (before?.publishedAt !== undefined && published < Date.parse(before.publishedAt)) {
          throw new Error("JMA: backward index publication");
        }
      }
      if (answer === undefined) return;
      const kept = downloadOf(answer, now());
      await store.save(url, isIndex(request) && publishedAt ? { ...kept, publishedAt } : kept);
    },
    async release() {
      held.clear();
      await store.release();
    },
  };
}

const downloadOf = (
  { body, etag, lastModified, acquiredAt }: HeldAnswer,
  at: number,
): JmaDownload => ({
  body: body.toString("base64"),
  checkedAt: at,
  acquiredAt: acquiredAt ?? at,
  ...(etag ? { etag } : {}),
  ...(lastModified ? { modified: lastModified } : {}),
});

/** The port of one JMA poll, over the store and the budget every worker behind one address shares. */
export function jmaPort(opts: {
  store: JmaDownloadStore;
  /** Names the address JMA sees, which the budget is counted by. */
  egress: string;
  limits: AcquisitionDescriptor;
  now: () => number;
  signal: AbortSignal;
  fetch: typeof fetch;
  lookup?: LookupFn;
  /** What every request of the poll passes. */
  work?: Pick<FetchGuardOptions, "dispatch" | "metered">;
}): AcquisitionPort {
  const { store, egress, limits, now, signal, lookup, work } = opts;
  if (!egress.trim()) throw new Error("JMA: shared egress identity required");
  const guard = {
    maxBytes: limits.answerBytes,
    timeoutMs: REQUEST_TIMEOUT_MS,
    maxRedirects: 0,
    ...work,
  };
  return new AcquisitionPort({
    limits,
    fetch: guardedFetch(opts.fetch, guard, {}, lookup),
    signal,
    now,
    store: jmaAnswers(store, { egress, answerBytes: limits.answerBytes, now }),
  });
}

/** Whether JMA itself confirmed every index a poll read. */
export const confirmedIndexes = ({ answers }: AcquisitionPort): boolean =>
  answers.every(({ request, confirmed }) => confirmed || !isIndex(request));

/** The digests of the reports a poll read, in the order asked. */
export const reportHashes = (port: AcquisitionPort): string[] =>
  port.answers
    .filter(({ request }) => !isIndex(request))
    .map((answer) => port.payloadOf(answer).sha256);

/** Refuses a report whose name dates it before what the store still keeps. */
function assertRecent(message: string, at: number): void {
  const [, y, mo, d, h, mi, s] = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)_/.exec(message) ?? [];
  const published = Date.parse(`${y}-${mo}-${d}T${h}:${mi}:${s}Z`);
  if (!Number.isFinite(published) || published < at - REPORT_HORIZON_MS) {
    throw new Error("JMA: message outside bounded download horizon");
  }
}

/**
 * Refuses an index a cache on the way held for too long. Its own `updated` says
 * only when JMA last had something to add, which on a quiet day is hours ago.
 */
function assertFreshTransport({ headers }: Response, at: number, maxAge: number): void {
  const ageHeader = headers.get("age");
  const dateHeader = headers.get("date");
  const age = ageHeader === null ? 0 : Number(ageHeader) * 1000;
  const date = dateHeader === null ? at : Date.parse(dateHeader);
  if (
    (ageHeader === null || /^\d+$/.test(ageHeader)) &&
    Number.isFinite(age) &&
    Number.isFinite(date) &&
    date <= at + AHEAD_MS &&
    Math.max(age, at - date) <= maxAge
  ) {
    return;
  }
  throw new Error("JMA: stale or invalid index transport metadata");
}
