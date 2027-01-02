import { setTimeout as delay } from "node:timers/promises";
import type {
  AcquisitionDescriptor,
  OperationDescriptor,
  ReadAnswer,
} from "@openconditions/importer-contract";
import type { FetchFn } from "./catalog/types.js";
import { digestPayload, type PayloadDigest } from "./digest.js";
import { abortable } from "./fetch-transport.js";
import { redactUrl } from "./redact.js";

/** One request of an acquisition, checked and built by the host. */
export interface PortRequest {
  operation: string;
  arguments: Readonly<Record<string, string | number>>;
  descriptor: Pick<OperationDescriptor, "accept" | "answers">;
  url: string;
}

/** A body as a store holds it between polls, with what a conditional request is made from. */
export interface HeldAnswer {
  body: Buffer;
  etag?: string | undefined;
  lastModified?: string | undefined;
  /** Epoch ms its bytes came; unset, they count as the poll's own. */
  acquiredAt?: number;
}

/** How a request was answered. */
export interface PortAnswer {
  request: PortRequest;
  status: number;
  body?: Buffer;
  fetchedAt: string;
  headers: Headers;
  /** Its bytes came in this poll. */
  changed: boolean;
  /** The publisher answered in this poll, if only that nothing changed. */
  confirmed: boolean;
}

/**
 * What an acquisition keeps of its answers, for itself alone or for every
 * worker that asks the same publisher, and by which rules of the publisher's.
 */
export interface AnswerStore {
  /**
   * Takes all requests of a round that are about to be made. A shared store takes them
   * in one order for everybody, so that two rounds never wait for each other.
   */
  claim?(requests: readonly PortRequest[]): Promise<void>;
  /**
   * The answer held of a request, which one that `stands` needs no asking for
   * and any other is asked for conditionally. A shared store lets nobody else
   * ask for it until it is released.
   */
  hold(
    request: PortRequest,
    at: number,
  ): Promise<{ answer: HeldAnswer; stands: boolean } | undefined>;
  /** Pays for the largest answer before it is asked for; what it returns is told the bytes that came. */
  pay?(at: number): Promise<(received: number) => Promise<void>>;
  /** Throws on an answer whose transport says that it cannot be relied on. */
  admit?(request: PortRequest, response: Response, at: number): void;
  /** Throws on a body that is not the one asked for. */
  check?(request: PortRequest, body: Buffer): void;
  /**
   * Told of each answer its reader read whole, and what it said of it. `answer` is
   * what the publisher gave or confirmed in this poll, absent for one that stood.
   */
  keep(request: PortRequest, read: ReadAnswer, answer: HeldAnswer | undefined): Promise<void>;
  /** Lets go of everything held. */
  release?(): Promise<void>;
}

/** A publisher refused a request. */
class Refused extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

type Limits = Pick<
  AcquisitionDescriptor,
  "name" | "requests" | "answerBytes" | "totalBytes" | "retries" | "sharedBudget"
>;

/**
 * Makes the requests of one acquisition, one after another, within its budgets:
 * requests as sent, the bytes of one answer and of all, held ones included, and
 * its caller's deadline. With a store it asks for nothing that stands and
 * conditionally for what is held; without one every answer is this poll's. What
 * may be kept is decided only once the reader has read it ({@link settle}).
 */
export class AcquisitionPort {
  /** Every answer so far, in the order asked. */
  readonly answers: PortAnswer[] = [];
  readonly #limits: Limits;
  readonly #fetch: FetchFn;
  readonly #signal: AbortSignal;
  readonly #now: () => number;
  readonly #store: AnswerStore | undefined;
  readonly #capture: ((payload: PayloadDigest, body: Buffer) => Promise<void>) | undefined;
  readonly #redact: (text: string) => string;
  readonly #staged = new Map<string, HeldAnswer>();
  #requests = 0;
  #bytes = 0;

  constructor(opts: {
    limits: Limits;
    /** The publisher's own fetch: guarded, authorized and paced. */
    fetch: FetchFn;
    signal: AbortSignal;
    /** The instant an answer is dated to. */
    now: () => number;
    store?: AnswerStore | undefined;
    /** Archives a body as received. */
    capture?: ((payload: PayloadDigest, body: Buffer) => Promise<void>) | undefined;
    /** Scrubs the feed's credentials out of what names a URL. */
    redact?: (text: string) => string;
  }) {
    this.#limits = opts.limits;
    this.#fetch = opts.fetch;
    this.#signal = opts.signal;
    this.#now = opts.now;
    this.#store = opts.store;
    this.#capture = opts.capture;
    this.#redact = opts.redact ?? ((text) => text);
  }

  /** What identifies the body of an answer, its URL scrubbed. */
  payloadOf({ request, body }: PortAnswer): PayloadDigest {
    return digestPayload(this.#label(request), body ?? Buffer.alloc(0));
  }

  /** Claims a round's requests from a shared store before the first of them is made. */
  async begin(requests: readonly PortRequest[]): Promise<void> {
    this.#signal.throwIfAborted();
    await this.#store?.claim?.(requests);
  }

  async perform(request: PortRequest): Promise<PortAnswer> {
    this.#signal.throwIfAborted();
    // An answer paid for in advance needs room for the largest before anything is looked up.
    if (this.#store?.pay) this.#spend(this.#limits.answerBytes, false);
    const held = await this.#store?.hold(request, this.#now());
    this.#signal.throwIfAborted();
    const answer = held?.stands
      ? this.#held(request, held.answer, false)
      : await this.#ask(request, held?.answer);
    this.answers.push(answer);
    return answer;
  }

  /** Has the store keep what was read whole, and lets go of the rest. */
  async settle(answers: readonly { request: PortRequest; read?: ReadAnswer }[]): Promise<void> {
    try {
      for (const { request, read } of answers) {
        if (read === undefined) continue;
        this.#signal.throwIfAborted();
        await this.#store?.keep(request, read, this.#staged.get(request.url));
      }
    } finally {
      await this.close();
    }
  }

  /** Lets go of everything held and drops what was never read. */
  async close(): Promise<void> {
    this.#staged.clear();
    await this.#store?.release?.();
  }

  /** Each attempt pays anew, and one that did not end leaves what it paid standing. */
  async #ask(request: PortRequest, held: HeldAnswer | undefined): Promise<PortAnswer> {
    const { retries = 0 } = this.#limits;
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#send(request, held);
      } catch (error) {
        if (attempt >= retries || this.#signal.aborted || !this.#passes(error)) throw error;
        await delay(250 * 2 ** attempt, undefined, { signal: this.#signal }).catch(() =>
          this.#signal.throwIfAborted(),
        );
      }
    }
  }

  /** A failure the publisher may take back at once; a refusal for its rate not where others share the budget. */
  #passes(error: unknown): boolean {
    if (error instanceof Refused) {
      return error.status >= 500 || (error.status === 429 && !this.#limits.sharedBudget);
    }
    return error instanceof TypeError;
  }

  async #send(request: PortRequest, held: HeldAnswer | undefined): Promise<PortAnswer> {
    const { name, requests, answerBytes } = this.#limits;
    if (++this.#requests > requests) throw new Error(`${name}: request budget exhausted`);
    const headers = new Headers();
    if (request.descriptor.accept) headers.set("Accept", request.descriptor.accept);
    if (held?.etag) headers.set("If-None-Match", held.etag);
    if (held?.lastModified) headers.set("If-Modified-Since", held.lastModified);
    const at = this.#now();
    const paid = await this.#store?.pay?.(at);
    const signal = this.#signal;
    const response = await abortable(this.#fetch(request.url, { headers, signal }), signal);
    try {
      if (response.ok || response.status === 304) this.#store?.admit?.(request, response, at);
      if (response.status === 304) {
        await paid?.(0);
        if (held === undefined) throw new Error(`${name}: 304 for an answer nobody holds`);
        const answer = this.#held(request, held, true, response.headers);
        this.#store?.check?.(request, held.body);
        this.#staged.set(request.url, held);
        return answer;
      }
      const fetchedAt = new Date(at).toISOString();
      const came = { request, fetchedAt, headers: response.headers, confirmed: true };
      if (request.descriptor.answers?.includes(response.status)) {
        await paid?.(0);
        return { ...came, status: response.status, changed: true };
      }
      if (!response.ok) {
        throw new Refused(
          `${name}: HTTP ${response.status}: ${this.#label(request)}`,
          response.status,
        );
      }
      const body = await this.#receive(response, answerBytes);
      await paid?.(body.length);
      this.#store?.check?.(request, body);
      const answer: PortAnswer = { ...came, status: response.status, body, changed: true };
      await this.#capture?.(this.payloadOf(answer), body);
      this.#staged.set(request.url, {
        body,
        acquiredAt: at,
        etag: response.headers.get("etag") ?? undefined,
        lastModified: response.headers.get("last-modified") ?? undefined,
      });
      return answer;
    } finally {
      // Not waited for: a stream that does not cooperate must not hold the next request.
      if (!response.bodyUsed) void response.body?.cancel().catch(() => {});
    }
  }

  async #receive(response: Response, most: number): Promise<Buffer> {
    const { name } = this.#limits;
    if (!response.body) throw new Error(`${name}: missing response body`);
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let received = 0;
    try {
      for (;;) {
        const { value, done } = await abortable(reader.read(), this.#signal);
        if (done) return Buffer.concat(chunks);
        received += value.byteLength;
        if (received > most) throw new Error(`${name}: byte budget exhausted`);
        this.#spend(value.byteLength);
        chunks.push(Buffer.from(value));
      }
    } finally {
      void reader.cancel().catch(() => {});
    }
  }

  /** A held body as an answer, counted as if it had come now. */
  #held(
    request: PortRequest,
    { body, acquiredAt = this.#now() }: HeldAnswer,
    confirmed: boolean,
    headers = new Headers(),
  ): PortAnswer {
    if (body.length > this.#limits.answerBytes) {
      throw new Error(`${this.#limits.name}: byte budget exhausted`);
    }
    this.#spend(body.length);
    const fetchedAt = new Date(acquiredAt).toISOString();
    return { request, status: 200, body, fetchedAt, headers, changed: false, confirmed };
  }

  #spend(bytes: number, taken = true): void {
    const { name, totalBytes } = this.#limits;
    if (this.#bytes + bytes > totalBytes) throw new Error(`${name}: byte budget exhausted`);
    if (taken) this.#bytes += bytes;
  }

  #label = ({ url }: PortRequest) => this.#redact(redactUrl(url));
}
