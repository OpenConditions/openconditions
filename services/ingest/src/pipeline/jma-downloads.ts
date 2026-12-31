import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { AcquisitionDescriptor } from "@openconditions/importer-contract";
import { type DispatchGate, guardedFetch, type LookupFn } from "@openconditions/ingest-framework";
import type { Answered, PlannedAnswer, PlannedRequest } from "../importers/operations.js";
import type { OperationPort } from "../importers/plan.js";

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
  /** The document kept of a URL, which no other worker asks for until {@link release}. */
  hold(url: string): Promise<JmaDownload | undefined>;
  /** Keeps a document independently of what becomes of the poll. */
  save(url: string, value: JmaDownload): Promise<void>;
  /** Lets go of every URL held. */
  release(): Promise<void>;
  reserve(egress: string, day: string, cap: number): Promise<void>;
  settle(egress: string, day: string, reserved: number, received: number): Promise<void>;
}

export const JMA_DAILY_BYTES = 8_000_000_000;

/** How far JMA's clock may be ahead of this one. */
const AHEAD_MS = 60_000;
/** A report older than this is not asked for: the store has let go of its like. */
const REPORT_HORIZON_MS = 45 * 86_400_000;

const isLong = (url: string) => url.endsWith("_l.xml");
const isServerError = (error: unknown) =>
  error instanceof TypeError || (error instanceof Error && /^JMA: HTTP 5\d\d$/.test(error.message));

/**
 * Makes the requests of a JMA plan. A report is immutable, so one kept is not
 * asked for again; an index is asked for at most once a minute, the long one
 * once an hour, and conditionally. A document is kept only once its reader read
 * it whole. Every request reserves the largest answer from the day's budget
 * first, and an answer that did not end leaves its reservation standing.
 */
export class JmaDownloads implements OperationPort {
  /** The digests of the reports, in the order asked. */
  readonly payloadHashes: string[] = [];
  /** Whether JMA confirmed every index in this poll. */
  networkValidated = true;
  readonly #store: JmaDownloadStore;
  readonly #egress: string;
  readonly #limits: AcquisitionDescriptor;
  readonly #now: () => number;
  readonly #signal: AbortSignal;
  readonly #fetch: typeof fetch;
  /** The documents to keep once they are read, by URL. */
  readonly #staged = new Map<string, JmaDownload>();
  readonly #indexes = new Map<string, JmaDownload | undefined>();
  /** Bytes this poll read, kept documents included. */
  #used = 0;

  constructor(opts: {
    store: JmaDownloadStore;
    /** Names the address JMA sees, which the budget is counted by. */
    egress: string;
    limits: AcquisitionDescriptor;
    now: () => number;
    signal: AbortSignal;
    fetch: typeof fetch;
    lookup?: LookupFn;
    dispatch?: DispatchGate;
  }) {
    if (!opts.egress.trim()) throw new Error("JMA: shared egress identity required");
    this.#store = opts.store;
    this.#egress = opts.egress;
    this.#limits = opts.limits;
    this.#now = opts.now;
    this.#signal = opts.signal;
    this.#fetch = guardedFetch(
      opts.fetch,
      {
        maxBytes: opts.limits.answerBytes,
        timeoutMs: 20_000,
        maxRedirects: 0,
        ...(opts.dispatch ? { dispatch: opts.dispatch } : {}),
      },
      {},
      opts.lookup,
    );
  }

  async perform(request: PlannedRequest): Promise<PlannedAnswer> {
    // Each attempt owns a fresh reservation; an uncertain failure is never refunded.
    const { retries = 0 } = this.#limits;
    for (let attempt = 0; ; attempt++) {
      try {
        const { body, acquiredAt, confirmed } = await this.#read(request);
        if (request.operation === "index") this.networkValidated &&= confirmed;
        else this.payloadHashes.push(createHash("sha256").update(body).digest("hex"));
        return { status: 200, body, fetchedAt: new Date(acquiredAt).toISOString() };
      } catch (error) {
        if (attempt >= retries || this.#signal.aborted || !isServerError(error)) throw error;
        await delay(250, undefined, { signal: this.#signal }).catch(() =>
          this.#signal.throwIfAborted(),
        );
      }
    }
  }

  /** Keeps what was read whole; an index only if its clock did not run backwards or ahead. */
  async settle(answers: readonly Answered[]): Promise<void> {
    try {
      for (const { request, read } of answers) {
        if (read === undefined) continue;
        this.#signal.throwIfAborted();
        const staged = this.#staged.get(request.url);
        if (request.operation !== "index") {
          if (staged) await this.#store.save(request.url, staged);
          continue;
        }
        const { publishedAt } = read;
        if (publishedAt === undefined) throw new Error("JMA: index without its publication clock");
        const published = Date.parse(publishedAt);
        if (published > this.#now() + AHEAD_MS) throw new Error("JMA: future index publication");
        const held = this.#indexes.get(request.url)?.publishedAt;
        if (held !== undefined && published < Date.parse(held)) {
          throw new Error("JMA: backward index publication");
        }
        if (staged) await this.#store.save(request.url, { ...staged, publishedAt });
      }
    } finally {
      await this.close();
    }
  }

  /** Lets go of every document held and drops the ones never read. */
  async close(): Promise<void> {
    this.#staged.clear();
    this.#indexes.clear();
    await this.#store.release();
  }

  async #read({
    operation,
    url,
    arguments: asked,
  }: PlannedRequest): Promise<{ body: Buffer; acquiredAt: number; confirmed: boolean }> {
    const { answerBytes } = this.#limits;
    const index = operation === "index";
    this.#signal.throwIfAborted();
    // Room for the largest next answer before touching the store or the network.
    this.#spend(answerBytes, false);
    const at = this.#now();
    if (!index) assertRecent(String(asked["message"]), at);
    const held = await this.#store.hold(url);
    this.#signal.throwIfAborted();
    if (index) {
      if (held && (!Number.isFinite(held.checkedAt) || held.checkedAt > at + AHEAD_MS)) {
        throw new Error("JMA: invalid index transport check time");
      }
      this.#indexes.set(url, held);
    }
    if (held && (!index || at - held.checkedAt < (isLong(url) ? 3_600_000 : 60_000))) {
      return { body: this.#kept(held), acquiredAt: held.acquiredAt, confirmed: false };
    }
    const headers = new Headers();
    if (held?.etag) headers.set("If-None-Match", held.etag);
    if (held?.modified) headers.set("If-Modified-Since", held.modified);
    const day = new Date(at).toISOString().slice(0, 10);
    await this.#store.reserve(this.#egress, day, answerBytes);
    const response = await this.#fetch(url, { headers, signal: this.#signal, redirect: "error" });
    if (index && (response.status === 200 || response.status === 304)) {
      await assertFreshTransport(response, at, isLong(url) ? 7_200_000 : 600_000);
    }
    if (response.status === 304) {
      await this.#store.settle(this.#egress, day, answerBytes, 0);
      if (!held) throw new Error("JMA: cold 304");
      this.#staged.set(url, { ...held, checkedAt: at });
      return { body: this.#kept(held), acquiredAt: held.acquiredAt, confirmed: true };
    }
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new Error(`JMA: HTTP ${response.status}`);
    }
    const body = await this.#receive(response);
    await this.#store.settle(this.#egress, day, answerBytes, body.length);
    const etag = response.headers.get("etag");
    const modified = response.headers.get("last-modified");
    this.#staged.set(url, {
      body: body.toString("base64"),
      checkedAt: at,
      acquiredAt: at,
      ...(etag ? { etag } : {}),
      ...(modified ? { modified } : {}),
    });
    return { body, acquiredAt: at, confirmed: true };
  }

  async #receive(response: Response): Promise<Buffer> {
    if (!response.body) throw new Error("JMA: missing response body");
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let received = 0;
    try {
      for (;;) {
        this.#signal.throwIfAborted();
        const part = await reader.read();
        if (part.done) return Buffer.concat(chunks);
        received += part.value.byteLength;
        if (received > this.#limits.answerBytes) throw new Error("JMA: payload byte ceiling");
        this.#used += part.value.byteLength;
        chunks.push(Buffer.from(part.value));
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  /** A kept document's bytes, counted as if they had come now. */
  #kept({ body }: JmaDownload): Buffer {
    const bytes = Buffer.from(body, "base64");
    if (bytes.length > this.#limits.answerBytes) {
      throw new Error("JMA: cached payload byte ceiling");
    }
    this.#spend(bytes.length);
    return bytes;
  }

  #spend(bytes: number, taken = true): void {
    if (this.#used + bytes > this.#limits.totalBytes) {
      throw new Error("JMA: aggregate transient input ceiling");
    }
    if (taken) this.#used += bytes;
  }
}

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
async function assertFreshTransport(response: Response, at: number, maxAge: number): Promise<void> {
  const ageHeader = response.headers.get("age");
  const dateHeader = response.headers.get("date");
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
  await response.body?.cancel();
  throw new Error("JMA: stale or invalid index transport metadata");
}
