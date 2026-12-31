import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { AcquisitionDescriptor } from "@openconditions/importer-contract";
import type { PlannedAnswer, PlannedRequest } from "../importers/operations.js";
import type { OperationPort } from "../importers/plan.js";

/** Refusals a publisher may take back at once. */
const PASSING = new Set([429, 500, 502, 503, 504]);

/**
 * Makes a plan's requests one after another through the feed's own fetch,
 * within the budgets of its acquisition: requests as sent, bytes of one answer
 * and of all, and the caller's deadline. Nothing is asked conditionally, so
 * every answer is this poll's.
 */
export class PlannedHttp implements OperationPort {
  /** The digest of each body, in the order received. */
  readonly payloadHashes: string[] = [];
  readonly #limits: AcquisitionDescriptor;
  readonly #fetch: typeof fetch;
  readonly #signal: AbortSignal;
  readonly #at: string;
  readonly #capture: ((url: string, body: Buffer) => Promise<void>) | undefined;
  #requests = 0;
  #bytes = 0;

  constructor(opts: {
    limits: AcquisitionDescriptor;
    fetch: typeof fetch;
    signal: AbortSignal;
    /** The instant every answer is dated to: the poll's. */
    at: string;
    /** Archives a body as received. */
    capture?: (url: string, body: Buffer) => Promise<void>;
  }) {
    this.#limits = opts.limits;
    this.#fetch = opts.fetch;
    this.#signal = opts.signal;
    this.#at = opts.at;
    this.#capture = opts.capture;
  }

  async perform({ url, descriptor }: PlannedRequest): Promise<PlannedAnswer> {
    const { name, requests, retries = 0 } = this.#limits;
    for (let attempt = 0; ; attempt++) {
      this.#signal.throwIfAborted();
      if (++this.#requests > requests) throw new Error(`${name} request budget exhausted`);
      const response = await this.#fetch(url, {
        headers: {
          ...(descriptor.accept ? { Accept: descriptor.accept } : {}),
          "Accept-Encoding": "gzip",
        },
        signal: this.#signal,
      });
      const { status } = response;
      if (PASSING.has(status) && attempt < retries) {
        await response.body?.cancel();
        await delay(250 * 2 ** attempt, undefined, { signal: this.#signal });
        continue;
      }
      if (descriptor.answers?.includes(status)) {
        await response.body?.cancel();
        return { status, fetchedAt: this.#at };
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`${name} HTTP ${status}`);
      }
      const body = await this.#read(response);
      await this.#capture?.(url, body);
      this.payloadHashes.push(createHash("sha256").update(body).digest("hex"));
      return { status, body, fetchedAt: this.#at };
    }
  }

  async #read(response: Response): Promise<Buffer> {
    const { name, answerBytes, totalBytes } = this.#limits;
    if (!response.body) throw new Error(`${name} missing body`);
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for (;;) {
        this.#signal.throwIfAborted();
        const { value, done } = await reader.read();
        if (done) return Buffer.concat(chunks);
        size += value.byteLength;
        this.#bytes += value.byteLength;
        if (size > answerBytes || this.#bytes > totalBytes) {
          throw new Error(`${name} byte budget exhausted`);
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  }
}
