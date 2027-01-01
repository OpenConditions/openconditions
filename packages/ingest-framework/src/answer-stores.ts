import { createHash } from "node:crypto";
import type { AnswerStore, HeldAnswer, PortRequest } from "./acquisition-port.js";
import type { FetchState } from "./fetch-types.js";
import { type HeldPayload, heldBuffer, holdPayload } from "./held.js";

/** What a feed's memory holds of one URL. */
interface Kept {
  etag?: string | undefined;
  lastModified?: string | undefined;
  body: HeldPayload;
}

/** A store in a feed's own memory, which holds only what a published poll was made of. */
export interface FeedAnswers extends AnswerStore {
  /** Makes the answers kept in this poll the base of the next, and drops every other URL's. */
  accept(urls: readonly string[]): void;
}

const kept = async ({ body, etag, lastModified }: HeldAnswer): Promise<Kept> => ({
  body: await holdPayload(body),
  etag,
  lastModified,
});

const held = async ({ body, etag, lastModified }: Kept): Promise<HeldAnswer> => ({
  body: await heldBuffer(body),
  etag,
  lastModified,
});

/** Keeps `staged` under `prefix` in place of everything there that `urls` no longer names. */
function commit(
  state: FetchState,
  prefix: string,
  urls: readonly string[],
  staged: ReadonlyMap<string, Kept>,
): void {
  const named = new Set(urls);
  for (const key of state.conditional.keys()) {
    if (key.startsWith(prefix) && !named.has(key.slice(prefix.length))) {
      state.conditional.delete(key);
    }
  }
  for (const [url, answer] of staged) {
    if (named.has(url)) state.conditional.set(prefix + url, answer);
  }
}

/** Every answer of a feed's role is asked for again, conditionally on the one a published poll read. */
export function roleAnswers(state: FetchState, prefix: string): FeedAnswers {
  const staged = new Map<string, Kept>();
  return {
    async hold({ url }) {
      const { body, ...validators } = state.conditional.get(prefix + url) ?? {};
      return body && { answer: await held({ ...validators, body }), stands: false };
    },
    async keep({ url }, _read, answer) {
      if (answer) staged.set(url, await kept(answer));
    },
    accept: (urls) => commit(state, prefix, urls, staged),
  };
}

const GENERATION = "generation\0";

/** The size and digest an index lists a file with. */
const listedAs = ({ arguments: { size, md5 } }: PortRequest) => ({ size, md5 });

const isListed = (request: PortRequest, body: Buffer): boolean => {
  const { size, md5 } = listedAs(request);
  return body.length === size && createHash("md5").update(body).digest("hex") === md5;
};

/**
 * The files of a generation stand while an index lists them under their size
 * and digest. Those a pass verified are kept apart from a published
 * generation's until they are part of one, so a pass that failed need not be
 * repeated from its start.
 */
export function generationAnswers(state: FetchState): FeedAnswers & {
  /** Drops what was verified of any other generation than the one these requests are of. */
  begin(files: readonly PortRequest[]): void;
  /** Forgets files verified in this pass. */
  forget(files: readonly PortRequest[]): void;
} {
  const staged = new Map<string, Kept>();
  state.verifiedFiles ??= new Map();
  const verified = state.verifiedFiles;
  return {
    begin(files) {
      const listed = new Map(files.map((file) => [file.url, listedAs(file).md5]));
      for (const [url, { md5 }] of verified) if (listed.get(url) !== md5) verified.delete(url);
    },
    forget(files) {
      for (const { url } of files) verified.delete(url);
    },
    async hold(request) {
      if (request.operation === "index") return undefined;
      const { url } = request;
      const { body, ...validators } = state.conditional.get(GENERATION + url) ?? {};
      const published = body && (await held({ ...validators, body }));
      if (published && isListed(request, published.body)) {
        return { answer: published, stands: true };
      }
      const earlier = verified.get(url);
      if (earlier !== undefined && earlier.md5 === listedAs(request).md5) {
        const answer = await held(earlier.held);
        if (isListed(request, answer.body)) {
          staged.set(url, earlier.held);
          return { answer, stands: true };
        }
      }
      return published && { answer: published, stands: false };
    },
    check(request, body) {
      if (request.operation !== "index" && !isListed(request, body)) {
        throw new Error(`generation: size/digest mismatch: ${request.url}`);
      }
    },
    async keep(request, _read, answer) {
      if (answer === undefined || request.operation === "index") return;
      const file = await kept(answer);
      staged.set(request.url, file);
      verified.set(request.url, { md5: String(listedAs(request).md5), held: file });
    },
    accept(urls) {
      commit(state, GENERATION, urls, staged);
      verified.clear();
    },
  };
}
