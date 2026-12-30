import type { Readable } from "node:stream";
import type { ZodRawShape } from "zod";
import type { ParseOutput, StatusIndex, StatusOutput } from "../parse-output.js";
import type { DigestTee, PayloadDigest } from "../payload.js";
import type { Cell } from "./cells.js";
import type { CatalogResolver } from "./resolvers.js";
import type { CatalogFeed, FeedDefinition } from "./types.js";

/**
 * One endpoint role a format reads. A role with `decoders` holds reference data
 * (a site table, a station registry) that one of those decoders reads; a role
 * without is a payload the format parses itself.
 */
export interface EndpointRole {
  /**
   * Whether a poll needs the role: an optional role that fails with nothing
   * held leaves the poll to go on without it.
   */
  required: boolean;
  decoders?: readonly string[];
  /**
   * A role whose answers hold only the changes since the previous one, over
   * the snapshot the named role holds: a poll parses every answer since that
   * role's last fetch, oldest first, and a fresh snapshot starts them anew.
   */
  accumulatesSince?: string;
  /**
   * How far back an answer of changes reaches (the publisher's window): a
   * role failing for longer has missed changes, so its snapshot is fetched
   * afresh. Unset, any failure is such a gap.
   */
  changesWindowSec?: number;
  /**
   * A role of live states only, of what the other data roles describe: a
   * poll that fetches no other role reads it through the format's
   * `parseStatus`, without the snapshot.
   */
  status?: boolean;
  /**
   * A `status` role whose every answer lists all the states its publisher
   * holds now, so that the readings `parseStatus` gives it are every polled
   * change-only reading of the source: one stored and not among them has
   * ended. That takes an index placing every point the full parse published,
   * so one built without a fresh list, or while a shrink was withheld, ends
   * none. Unset, a poll of live states alone ends none. Never set on a role
   * of changes (`accumulatesSince`).
   */
  statesComplete?: boolean;
  /**
   * An optional role the format's offers are read from. A poll that goes on
   * without it cannot state them: the stored offers still valid stay, with
   * the components' references to them, instead of being withdrawn.
   */
  offers?: boolean;
}

/** Role → the payloads of that role's latest fetch. */
export type FeedPayloads = Readonly<Record<string, readonly Buffer[]>>;

export interface ParseContext {
  /** When the poll fetched its payloads (ISO instant); dates readings the source leaves undated. */
  fetchedAt: string;
  /** Optional acquisition upper bound; does not date observations or identify source revisions. */
  publicationExpiresAt?: string;
  cadenceSec: number;
  /** Decoded reference data by role. */
  reference: Readonly<Record<string, unknown>>;
  /**
   * Reports that the payload names something the reference data of `role` does
   * not hold, such as a newer revision of a site. The data is then loaded
   * again before its cadence is up, though not on every poll. Only a format
   * that streams its payload is given it.
   */
  referenceOutdated?(role: string): void;
  /** Acquisition URL and decoded-byte identity, by role; never source document metadata. */
  payloadEvidence?: Readonly<Record<string, readonly PayloadDigest[]>>;
  /**
   * The grid cell an on-demand read fetched the payloads for: a source whose
   * answer reaches past the cell's edges keeps only what lies inside it.
   */
  cell?: Cell;
}

/**
 * A digesting tee for one streamed body and what to do when the stream ends:
 * keep what passed through (`ok`, e.g. archive it as a raw payload), or drop it
 * (a failed attempt, which a retry replaces with a fresh tee).
 */
export interface StreamTee {
  tee: DigestTee;
  finish(ok: boolean): Promise<void>;
}

/** The document of a feed's main endpoint, as the caller downloaded it. */
export interface StreamInput {
  /** The endpoint URL with credentials scrubbed: what logs and the payload digest name. */
  url: string;
  /** Opens the document, decoded when the endpoint is `gzip`. */
  open(): Promise<Readable>;
  /** A fresh tee for the decoded body: its digest is the poll's payload identity. */
  tee(): Promise<StreamTee>;
}

/**
 * A format whose payload is too large to buffer: it reads the main endpoint's
 * body as a stream (through the tee, for the digest and raw archive) and
 * returns what the buffered `parse` would, plus the payload's digest. Throws
 * on a truncated or unreadable document so the last good publication stands.
 */
export interface StreamingParse<F extends CatalogFeed = CatalogFeed> {
  read(
    feed: F,
    input: StreamInput,
    ctx: ParseContext,
  ): Promise<{ output: ParseOutput; payload: PayloadDigest }>;
}

/** How a domain reads one feed format. */
export interface FeedFormat<F extends CatalogFeed = CatalogFeed> {
  id: string;
  /** Source qualification gate, enforced before any worker or live checker acquisition. */
  acquisitionBlocked?: string;
  /** Hold acquisition roles provisionally until publication succeeds. */
  transactionalRoles?: boolean;
  kind: "situations" | "measurements" | "features";
  /** Blocks worker acquisition until full-scope operator qualification is recorded. */
  acquisitionBlockedReason?: string;
  /** The products a feed of this format may carry. */
  products: readonly string[];
  /** The feature and offer kinds and the properties the format emits, which on-demand routing reads. */
  produces?: { kinds: readonly string[]; properties: readonly string[] };
  /**
   * A measurements format whose publisher may rightly answer with no reading
   * (a fleet with no vehicle out): a poll that parses to none is a complete
   * empty answer, not a failure that keeps the last publication.
   */
  mayBeEmpty?: true;
  /** Reject the whole candidate if any canonical record fails; retain role state until publication. */
  atomicCandidate?: true;
  /** Revalidate source-clock freshness even when HTTP confirms held bytes unchanged. */
  reparseUnchanged?: true;
  /** Fail the whole measurement publication on any canonical rejection. */
  atomicMeasurements?: true;
  /**
   * A measurements format whose every poll restates each transient reading
   * still in effect (the latest position of every vehicle out): a transient
   * series of its source that a poll with readings does not restate has
   * ended, such as the place a vehicle has since moved on from.
   */
  restatesTransient?: true;
  /** Retained responses must be parsed and their publisher clock validated even after HTTP 304. */
  sourceClock?: true;
  endpoints: Readonly<Record<string, EndpointRole>>;
  /** What the service asks the publisher for besides the feed's endpoints, which an operator reviews with them. */
  alsoRequests?: readonly string[];
  /** One poll's payloads as record drafts; throws when a payload cannot be read. */
  parse(feed: F, payloads: FeedPayloads, ctx: ParseContext): ParseOutput;
  /**
   * The readings the full parse would give the status records of `payloads`
   * (its `status` roles only), placed through the index the last full parse
   * returned; a record the index does not name is rejected. No features, no
   * offers.
   */
  parseStatus?(
    feed: F,
    payloads: FeedPayloads,
    ctx: ParseContext,
    index: StatusIndex,
  ): StatusOutput;
  stream?: StreamingParse<F>;
}

/**
 * A domain plugin (roads, transit, places, …): its product list, the feed fields
 * it adds to the base shape, its formats by code and its catalogue resolvers.
 */
export interface IngestDomain<F extends CatalogFeed = CatalogFeed> {
  id: string;
  products: readonly string[];
  feedShape: ZodRawShape;
  formats: Readonly<Record<string, FeedFormat<F>>>;
  resolvers: readonly CatalogResolver[];
  /**
   * The domain's own checks of one feed as its region file writes it, beyond
   * what the feed shape can say (a field a format needs); one message per
   * issue, each an error of the catalogue lint.
   */
  lintFeed?(feed: FeedDefinition): string[];
}

/**
 * Checks a domain's internal consistency and returns it unchanged: it names at
 * least one product, every format serves only the domain's products, and no two
 * resolvers share an id.
 */
export function defineIngestDomain<F extends CatalogFeed>(d: IngestDomain<F>): IngestDomain<F> {
  if (d.products.length === 0) throw new Error(`domain ${d.id} names no product`);
  for (const [code, format] of Object.entries(d.formats)) {
    for (const product of format.products) {
      if (!d.products.includes(product)) {
        throw new Error(
          `domain ${d.id}: format ${code} serves product ${product}, which the domain lacks`,
        );
      }
    }
  }
  const seen = new Set<string>();
  for (const resolver of d.resolvers) {
    if (seen.has(resolver.id)) {
      throw new Error(`domain ${d.id}: catalogue resolver ${resolver.id} is defined twice`);
    }
    seen.add(resolver.id);
  }
  return d;
}
