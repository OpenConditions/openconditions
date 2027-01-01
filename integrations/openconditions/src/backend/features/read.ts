import type { DataSourcePartialReason } from "@openmapx/integration-sdk/data-source";
import type { BBox } from "@openmapx/integration-sdk/geo";
import type { OpenConditionsClient } from "../client.js";
import type { LiveSources } from "../sources.js";
import { isReceived, type LatestReading, memberIdsOf, type Rec, rec, str } from "./record.js";

/** Half the side of the box a remembered feature is read in, in metres. */
const REREAD_HALF_SIDE_M = 100;
const METRES_PER_DEGREE = 111_320;

/** One page of a canonical `/features` read, as the providers map it. */
export interface FeaturePage {
  records: Rec[];
  /** Each feature's readings in effect, by feature id, when `expand` holds `latest`. */
  latest: Record<string, LatestReading[]>;
  /** Each feature's live offers, by feature id, when `expand` holds `offers`. */
  offers: Record<string, Rec[]>;
  /**
   * Features of the area may be missing: a source's coverage was not
   * complete, or the read stopped at `max` with more to read.
   */
  partial: boolean;
  /** A next page follows. */
  more: boolean;
}

export interface FeaturePageQuery {
  bbox: BBox;
  kind: string;
  expand: string;
  /** Features per page; a dense area takes more pages, not bigger ones. */
  pageSize: number;
  /** The largest page read, in bytes. */
  maxBytes: number;
  /** The most records read across all pages. */
  max: number;
}

/**
 * Records a reader reads per item it may keep: a bound on the records read
 * for an area whose records mostly map to nothing (other kinds, excluded
 * survivors), so the item cap is reached without reading on unbounded.
 */
const RECORDS_PER_ITEM = 4;

/** Filtered pages may advance without records. Bound requests even then, allowing long gaps. */
export const MAX_AREA_PAGES = 256;

interface WirePage {
  records?: unknown;
  latest?: Record<string, LatestReading[]>;
  offers?: Record<string, Rec[]>;
  next?: unknown;
  /** What the read's on-demand sources fetched: `partial` when a source that could answer fell short. */
  coverage?: { partial?: unknown; sources?: unknown };
}

/**
 * Whether a page's coverage says features may be missing: a source that did
 * not answer in time, ran out of requests, or (`too_many_cells`) was asked
 * for an area wider than it fetches in one read. A source that cannot run
 * for want of configuration (`missing_configuration`) is no gap: waiting or
 * zooming in never helps it, so it is skipped here as OpenConditions skips it
 * for `partial`. The entries are read as well as the flag so an answer that
 * lists a shortfall without the summary flag is still partial.
 */
export function partialCoverage(coverage: WirePage["coverage"]): boolean {
  if (coverage?.partial === true) return true;
  return (
    Array.isArray(coverage?.sources) &&
    coverage.sources.some((s) => {
      const source = s as Rec | null;
      return source?.["complete"] === false && source["reason"] !== "missing_configuration";
    })
  );
}

const byId = <T>(value: unknown): Record<string, T> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, T>)
    : {};

/** A page that adds nothing and says the area was not read to its end. */
const CUT_SHORT: FeaturePage = {
  records: [],
  latest: {},
  offers: {},
  partial: true,
  more: false,
};

/**
 * Check each next cursor before accepting its page. The record cap bounds
 * the number of nonempty pages, so we can remember all their cursors and
 * discard replays. Egress can filter out every record on any number of pages.
 * Keep a short history for immediate repeats there, plus one checkpoint at
 * powers of two (Brent's algorithm) to catch longer cycles in constant space.
 */
export function createCursorGuard() {
  const nonempty = new Set<string>();
  const recentEmpty: string[] = [];
  let checkpoint: string | undefined;
  let emptyPages = 0;
  let nextCheckpoint = 1;
  return (next: string, recordCount: number): boolean => {
    if (nonempty.has(next) || recentEmpty.includes(next) || next === checkpoint) return true;
    if (recordCount > 0) {
      nonempty.add(next);
    } else {
      if (recentEmpty.length === 8) recentEmpty.shift();
      recentEmpty.push(next);
      if (++emptyPages === nextCheckpoint) {
        checkpoint = next;
        nextCheckpoint *= 2;
      }
    }
    return false;
  };
}

/**
 * The canonical features of `q.kind` in `q.bbox`, page by page, following
 * `next` until the area is read or `q.max` features are. The first page's
 * failure is the read's; a later page's (a timeout behind a slow page) ends
 * the read with the pages it has, as part of the area. Throws on an answer
 * that is not a feature page.
 */
export async function* readFeaturePages(
  client: OpenConditionsClient,
  q: FeaturePageQuery,
): AsyncIterable<FeaturePage> {
  const repeated = createCursorGuard();
  let read = 0;
  let pages = 0;
  let cursor: string | null = null;
  do {
    let page: WirePage;
    try {
      page = await client.get<WirePage>(
        "/features",
        {
          bbox: q.bbox.join(","),
          kind: q.kind,
          canonical: 1,
          expand: q.expand,
          limit: q.pageSize,
          ...(cursor !== null ? { cursor } : {}),
        },
        { maxResponseBytes: q.maxBytes },
      );
    } catch (error) {
      if (cursor === null) throw error;
      yield CUT_SHORT;
      return;
    }
    if (!Array.isArray(page.records) || (page.next != null && typeof page.next !== "string")) {
      throw new Error("Malformed feature page");
    }
    cursor = (page.next as string | null | undefined) ?? null;
    if (cursor !== null && repeated(cursor, page.records.length)) {
      yield CUT_SHORT;
      return;
    }
    const all = page.records as Rec[];
    const records = all.slice(0, q.max - read);
    read += records.length;
    // Stopping at the cap with more to read leaves part of the area out, as incomplete coverage does.
    pages++;
    const stopped =
      records.length < all.length ||
      (cursor !== null && (read >= q.max || pages >= MAX_AREA_PAGES));
    yield {
      records,
      latest: byId(page.latest),
      offers: byId(page.offers),
      partial: partialCoverage(page.coverage) || stopped,
      more: cursor !== null && !stopped,
    };
    if (stopped) return;
  } while (cursor !== null);
}

/**
 * Where searched features were: one entry per feature, found by the
 * feature's id or any of its member records' ids. Once full, the feature
 * used least recently is forgotten with all its ids.
 */
export class FeaturePositions {
  /** Feature id → its position and every id it is found by, least recently used first. */
  private readonly features = new Map<string, { at: [number, number]; ids: string[] }>();
  private readonly byId = new Map<string, string>();

  constructor(private readonly capacity: number) {}

  get(id: string): [number, number] | undefined {
    const key = this.byId.get(id);
    const entry = key === undefined ? undefined : this.features.get(key);
    if (key === undefined || entry === undefined) return undefined;
    this.features.delete(key);
    this.features.set(key, entry);
    return entry.at;
  }

  set(ids: readonly string[], at: [number, number]): void {
    const key = ids[0];
    if (key === undefined) return;
    this.forget(key, ids);
    this.features.set(key, { at, ids: [...ids] });
    for (const id of ids) this.byId.set(id, key);
    if (this.features.size > this.capacity) {
      const oldest = this.features.keys().next().value;
      if (oldest !== undefined) this.forget(oldest);
    }
  }

  private forget(key: string, replacement?: readonly string[]): void {
    const entry = this.features.get(key);
    if (!entry) return;
    this.features.delete(key);
    for (let i = 0; i < entry.ids.length; i++) {
      const id = entry.ids[i];
      // Skip unchanged ids. The caller reindexes moved ids, and another feature may own a former id.
      if (id !== replacement?.[i] && this.byId.get(id) === key) this.byId.delete(id);
    }
  }
}

/** A box twice `halfSideM` across (about 200 m by default) centred on `[lon, lat]`, clamped to the globe. */
export function boxAround(
  [lon, lat]: [number, number],
  halfSideM: number = REREAD_HALF_SIDE_M,
): BBox {
  const dLat = halfSideM / METRES_PER_DEGREE;
  const dLon = dLat / Math.max(Math.cos((lat * Math.PI) / 180), 0.01);
  const clamp = (value: number, limit: number) => Math.min(Math.max(value, -limit), limit);
  return [
    clamp(lon - dLon, 180),
    clamp(lat - dLat, 90),
    clamp(lon + dLon, 180),
    clamp(lat + dLat, 90),
  ];
}

/** Whether a source is left out of a read. */
export type Excluded = (sourceId: string) => boolean;

/**
 * The sources a read leaves out: the query's excluded ones and every one the
 * live list does not hold.
 */
export function excludedBy(
  sources: LiveSources,
  excludedSourceIds: readonly string[] | undefined,
): Excluded {
  const excluded = new Set(excludedSourceIds ?? []);
  return (sourceId) => excluded.has(sourceId) || !sources.has(sourceId);
}

/**
 * Whether a record is left out because a peer sent it of a feed the live list
 * does not hold, and so without a credit to show it under. The answer then
 * has a gap to state. A source the deployment excluded is its own choice, no gap.
 */
export function unlistedOfPeer(
  record: Rec,
  sources: LiveSources,
  excludedSourceIds: readonly string[] | undefined,
): boolean {
  const sourceId = str(rec(record["provenance"])["sourceId"]) ?? "";
  return isReceived(record) && !sources.has(sourceId) && !excludedSourceIds?.includes(sourceId);
}

/** Why an answer misses records, if it does; a closer view helps only against `area`, so that wins. */
export function partialOf(
  partArea: boolean,
  unlisted: boolean,
): { partial?: DataSourcePartialReason } {
  if (partArea) return { partial: "area" };
  return unlisted ? { partial: "unavailable" } : {};
}

/** A feature as a contract item: placed, and found by its id. */
interface Placed {
  id: string;
  coordinates: [number, number];
}

/** Maps a record with its readings and offers to a contract item, or null for none. */
export type FeatureMapper<T> = (
  record: Rec,
  latest: LatestReading[],
  offers: Rec[],
  excluded: Excluded,
) => T | null;

export interface FeatureReaderOptions<T> extends Omit<FeaturePageQuery, "bbox"> {
  /**
   * The most items a search keeps, counted after mapping; the records read
   * are bounded at four times as many.
   */
  max: number;
  /** How many searched features to remember the position of. */
  remembered: number;
  map: FeatureMapper<T>;
}

export interface FeatureReader<T> {
  /**
   * The area's features of the listed sources that are not excluded, and why some
   * may be missing; `max` replaces the reader's cap for this read.
   */
  search(
    bbox: BBox,
    sources: LiveSources,
    excludedSourceIds: readonly string[] | undefined,
    max?: number,
  ): Promise<{ items: T[]; partial?: DataSourcePartialReason }>;
  /** The feature with this id, or one of its members' ids; null when OpenConditions holds none. */
  open(id: string, excluded: Excluded): Promise<T | null>;
}

/**
 * Searches and opens the canonical features of one kind.
 *
 * A cluster can change as on-demand members expire or are linked again.
 * Reopen a searched feature near its last position, matching its id or a
 * member id. Fall back to the id endpoint when the area no longer contains
 * a match. Both reads use stored records.
 */
export function createFeatureReader<T extends Placed>(
  client: OpenConditionsClient,
  options: FeatureReaderOptions<T>,
): FeatureReader<T> {
  const seen = new FeaturePositions(options.remembered);
  const { kind, expand, pageSize, maxBytes } = options;

  async function readBbox(
    bbox: BBox,
    excluded: Excluded,
    max: number = options.max,
    leftOut: (record: Rec) => void = () => {},
  ) {
    const found: { item: T; ids: string[] }[] = [];
    let partArea = false;
    const maxRecords = max * RECORDS_PER_ITEM;
    const pages = readFeaturePages(client, {
      bbox,
      kind,
      expand,
      pageSize,
      maxBytes,
      max: maxRecords,
    });
    reading: for await (const page of pages) {
      partArea ||= page.partial;
      for (const [i, record] of page.records.entries()) {
        const id = String(record["id"]);
        const item = options.map(record, page.latest[id] ?? [], page.offers[id] ?? [], excluded);
        if (!item) {
          leftOut(record);
          continue;
        }
        const ids = [...new Set([item.id, id, ...memberIdsOf(record)])];
        seen.set(ids, item.coordinates);
        found.push({ item, ids });
        if (found.length >= max) {
          // Stopping at the cap with more to read leaves part of the area out.
          partArea ||= i < page.records.length - 1 || page.more;
          break reading;
        }
      }
    }
    return { found, partArea };
  }

  return {
    async search(bbox, sources, excludedSourceIds, max) {
      let unlisted = false;
      const { found, partArea } = await readBbox(
        bbox,
        excludedBy(sources, excludedSourceIds),
        max,
        (record) => {
          unlisted ||= unlistedOfPeer(record, sources, excludedSourceIds);
        },
      );
      return { items: found.map((f) => f.item), ...partialOf(partArea, unlisted) };
    },
    async open(id, excluded) {
      const at = seen.get(id);
      if (at !== undefined) {
        const { found } = await readBbox(boxAround(at), excluded);
        const match = found.find((f) => f.ids.includes(id));
        if (match) return { ...match.item, id };
      }
      const answer = await client.getOptional<{ record?: Rec; latest?: unknown; offers?: unknown }>(
        `/features/${encodeURIComponent(id)}`,
        { expand },
      );
      if (!answer?.record) return null;
      const latest = Array.isArray(answer.latest) ? (answer.latest as LatestReading[]) : [];
      const offers = Array.isArray(answer.offers) ? (answer.offers as Rec[]) : [];
      return options.map(answer.record, latest, offers, excluded);
    },
  };
}
