import {
  canonicalIdOf,
  contentHash,
  type LinkableFeature,
  parseRecordId,
  survivorRank,
} from "@openconditions/model";
import { boundedPage } from "./bounded-page.js";
import type { CanonicalFeature } from "./db/records.js";
import { standingClauses } from "./live-rows.js";
import type { QueryRunner } from "./query-runner.js";
import { pageOverBoth, receivedBoxPage, receivedRelation } from "./received.js";
import {
  binder,
  hasOnlySourceFilter,
  inBox,
  type RecordFilters,
  readExit,
  recordFilterClauses,
} from "./record-filters.js";

type Rec = Record<string, unknown>;

export interface FeatureQuery extends RecordFilters {
  /** The instant features are current at: not tombstoned, not past their expiry. Default now. */
  at?: Date;
  /** The last id of the previous page. */
  cursor?: string;
  limit: number;
}

export interface FeaturePage {
  records: Rec[];
  /** The cursor of the next page; null when this page is the last. */
  next: string | null;
}

/** A feature as a collection lists it by default: without its components. */
export function withoutComponents(record: Rec): Rec {
  if (record["components"] === undefined) return record;
  const { components: _components, ...rest } = record;
  return rest;
}

/** The filters of `q` other than its box that an index of the feature table serves. */
const indexedClauses = (
  t: string,
  { kinds, types, sources }: RecordFilters,
  p: (v: unknown) => string,
): string[] => {
  const any = (column: string, values: readonly string[] | undefined) =>
    values?.length ? [`${t}.${column} = ANY(${p([...values])}::text[])`] : [];
  // The index on the type starts with the kind.
  return [
    ...any("kind", kinds),
    ...(kinds?.length ? any("type", types) : []),
    ...any("source_id", sources),
  ];
};

function liveClauses(t: string, at: string, f: RecordFilters, p: (v: unknown) => string) {
  return [...standingClauses("feature", t, p(at)), ...recordFilterClauses("feature", t, f, p)];
}

/**
 * The live features matching `q`, one keyset page: this instance's own
 * ordered by id, then those received from peers, each whole (components
 * included). Use one snapshot for both parts of the page. A new
 * request can see a different origin.
 */
export async function listFeatures(db: QueryRunner, q: FeatureQuery): Promise<FeaturePage> {
  const page = await pageOverBoth(
    q.cursor,
    q.limit,
    (cursor, limit) => ownFeaturePage(db, { ...q, cursor, limit }),
    (cursor, limit) => receivedFeaturePage(db, { ...q, cursor, limit }),
  );
  return { records: page.rows, next: page.next };
}

type PagedQuery = Omit<FeatureQuery, "cursor"> & { cursor: string | undefined };

/** One page of the features received from peers that match `q`, in id order. */
async function receivedFeaturePage(
  db: QueryRunner,
  q: PagedQuery,
): Promise<{ rows: Rec[]; next: string | null }> {
  const params: unknown[] = [];
  const p = binder(params);
  const relation = receivedRelation.feature(
    p((q.at ?? new Date()).toISOString()),
    readExit(q.scope),
  );
  const { bbox, ...filters } = q;
  const clauses = recordFilterClauses("feature", "f", filters, p);
  if (bbox) return receivedBoxPage(db, "feature", "f", { ...q, bbox, relation, clauses, params });
  if (q.cursor !== undefined) clauses.push(`f.id > ${p(q.cursor)}`);
  const rows = await db.execute<{ id: string; record: Rec }[]>(
    `SELECT f.id, f.record FROM ${relation} f
      WHERE ${clauses.join(" AND ")}
      ORDER BY f.id LIMIT ${p(q.limit + 1)}`,
    params,
  );
  const page = rows.slice(0, q.limit);
  const last = page.at(-1);
  return {
    rows: page.map((r) => r.record),
    next: rows.length > q.limit && last !== undefined ? last.id : null,
  };
}

async function ownFeaturePage(
  db: QueryRunner,
  q: PagedQuery,
): Promise<{ rows: Rec[]; next: string | null }> {
  const params: unknown[] = [];
  const p = binder(params);
  // What an index serves chooses the features to look at.
  const walked = indexedClauses("f", q, p);
  if (q.bbox) walked.push(inBox("f.geom", q.bbox, p));
  if (q.cursor !== undefined) walked.push(`f.id > ${p(q.cursor)}`);
  const order = hasOnlySourceFilter(q) ? "f.source_id, f.id" : "f.id";
  const features = (columns: string) =>
    `SELECT ${columns} FROM conditions.feature f
      ${walked.length > 0 ? `WHERE ${walked.join(" AND ")}` : ""} ORDER BY ${order}`;
  const walkParams = [...params];
  const clauses = liveClauses("f", (q.at ?? new Date()).toISOString(), q, p);
  const page = await boundedPage<{ id: string; record: Rec }>(q.limit, {
    matches: (most) =>
      db.execute(
        `SELECT f.id, f.record FROM (${features("f.*")} LIMIT ${most}) f
          WHERE ${clauses.join(" AND ")}
          ORDER BY ${order} LIMIT ${q.limit + 1}`,
        params,
      ),
    lastOf: async (most) => {
      const [last] = await db.execute<{ id: string }[]>(
        `${features("f.id")} OFFSET ${most - 1} LIMIT 1`,
        walkParams,
      );
      return last?.id;
    },
    keyOf: (row) => row.id,
  });
  return { rows: page.rows.map((r) => r.record), next: page.next };
}

/** One cluster of the canonical view with the records of its live members. */
export interface CanonicalCluster extends CanonicalFeature {
  members: Rec[];
}

export interface CanonicalPage {
  clusters: CanonicalCluster[];
  /** The cursor of the next page, a canonical feature id; null when this page is the last. */
  next: string | null;
}

/**
 * The member of the cluster aliased `c` that `clauses` match. OFFSET 0 has the
 * members looked up by their ids before any clause is tried: PostgreSQL could
 * otherwise start from the features it takes the clauses to leave, and compare
 * each with every cluster where it takes them for few.
 */
const memberMatching = (clauses: string[]): string =>
  `SELECT 1 FROM (SELECT * FROM conditions.feature WHERE id = ANY(c.member_ids) OFFSET 0) f
    WHERE ${clauses.join(" AND ")}`;

/**
 * The clusters of the features `clauses` match, each found by the member index.
 * In a subplan of its own: a semi-join can walk every cluster for a handful of
 * features.
 */
const clustersOf = (clauses: string[]): string =>
  `ARRAY(SELECT h.canonical_feature_id FROM conditions.feature f
           JOIN conditions.feature_canonical h ON h.member_ids @> ARRAY[f.id]
          WHERE ${clauses.join(" AND ")})`;

function boxedClusterIds(
  q: PagedQuery,
  clauses: string[],
  after: string,
  limit: number,
  p: (value: unknown) => string,
) {
  const spatial = clustersOf(clauses);
  // Reserve the extra planning work for unfiltered, country-sized boxes
  // up to the API's default page size.
  if (
    !q.bbox ||
    q.bbox[2] - q.bbox[0] < 4 ||
    q.bbox[3] - q.bbox[1] < 4 ||
    q.kinds?.length ||
    q.types?.length ||
    q.domain ||
    q.sources?.length ||
    q.origins?.length ||
    q.limit > 500
  ) {
    return spatial;
  }

  // Try up to three pages in key order. First check for enough overlapping
  // envelopes, then bail out if a sample of eight clusters has fewer than
  // two matches. Only a full page including lookahead or exhaustion of the
  // key range can replace the spatial lookup in this snapshot.
  const envelope = `ST_MakeEnvelope(${q.bbox.map(p).join(", ")}, 4326)`;
  const budget = 3 * limit;
  return `(WITH probe AS MATERIALIZED (
              SELECT c.canonical_feature_id, EXISTS (${memberMatching(clauses)}) AS matched
                FROM conditions.feature_canonical c ${after ? `WHERE ${after}` : ""}
               ORDER BY c.canonical_feature_id LIMIT ${budget}
            ), page AS MATERIALIZED (
              SELECT canonical_feature_id FROM probe WHERE matched
               ORDER BY canonical_feature_id LIMIT ${limit}
            )
            SELECT CASE
              WHEN EXISTS (SELECT 1 FROM conditions.feature f WHERE f.geom && ${envelope}
                    OFFSET ${budget} LIMIT 1)
               AND (SELECT count(*) < 8 OR count(*) FILTER (WHERE matched) >= 2
                      FROM (SELECT matched FROM probe LIMIT 8) sample)
               AND ((SELECT count(*) FROM page) = ${limit} OR (SELECT count(*) FROM probe) < ${budget})
              THEN ARRAY(SELECT canonical_feature_id FROM page)
              ELSE ${spatial}
            END)::text[]`;
}

/**
 * The clusters of the canonical view with a live member matching `q`, one
 * keyset page ordered by canonical feature id, each with all its live
 * members the scope allows (whether they match or not). Every feature has a
 * cluster, a lone one included, so the view is complete. Features received
 * from peers follow, each a cluster of its own: whether one is the same thing
 * as a feature here is not decided on a peer's word.
 */
export async function listCanonicalFeatures(
  db: QueryRunner,
  q: FeatureQuery,
): Promise<CanonicalPage> {
  const page = await pageOverBoth(
    q.cursor,
    q.limit,
    (cursor, limit) => clusterPage(db, { ...q, cursor, limit }),
    async (cursor, limit) => {
      const received = await receivedFeaturePage(db, { ...q, cursor, limit });
      return { rows: received.rows.map(clusterOfOne), next: received.next };
    },
  );
  return { clusters: page.rows, next: page.next };
}

/** A feature that is linked to no other, as the canonical view holds one. */
export function clusterOfOne(feature: Rec): CanonicalCluster {
  const id = feature["id"] as string;
  const components = (feature["components"] as Rec[] | undefined) ?? [];
  return {
    canonicalFeatureId: id,
    survivorId: id,
    memberIds: [id],
    components: components.map((c) => ({
      key: c["key"] as string,
      kind: c["kind"] as string,
      ...(c["parentKey"] === undefined ? {} : { parentKey: c["parentKey"] as string }),
      members: [{ featureId: id, key: c["key"] as string }],
    })),
    members: [feature],
  };
}

// Looking up the clusters of this many features takes about as long as the
// longest walk does. For more of them the walk is the shorter way to a page.
const FEW_FEATURES = 5000;

async function clusterPage(
  db: QueryRunner,
  q: PagedQuery,
): Promise<{ rows: CanonicalCluster[]; next: string | null }> {
  const params: unknown[] = [];
  const p = binder(params);
  const at = (q.at ?? new Date()).toISOString();
  const after = q.cursor === undefined ? "" : `c.canonical_feature_id > ${p(q.cursor)}`;
  const clusters = (columns: string) =>
    `SELECT ${columns} FROM conditions.feature_canonical c ${after ? `WHERE ${after}` : ""}
      ORDER BY c.canonical_feature_id`;
  const walkParams = [...params];
  const matching = liveClauses("f", at, q, p);
  // A member the scope withholds lends the cluster neither its record nor,
  // through it, its components or credit.
  const live = liveClauses("m", at, { scope: q.scope }, p);
  const limit = q.limit + 1;
  const page = (from: string, chosen: string) =>
    db.execute<ClusterRow[]>(
      `SELECT c.canonical_feature_id, c.survivor_id, c.member_ids, c.components,
              (SELECT jsonb_agg(m.record ORDER BY m.id) FROM conditions.feature m
                WHERE m.id = ANY(c.member_ids) AND ${live.join(" AND ")}) AS members
         FROM ${from} c WHERE ${chosen}
        ORDER BY c.canonical_feature_id LIMIT ${limit}`,
      params,
    );
  const among = (ids: string) =>
    page(
      "conditions.feature_canonical",
      `c.canonical_feature_id = ANY(${ids}) ${after ? `AND ${after}` : ""}`,
    );
  const shown = (r: ClusterRow): CanonicalCluster => ({
    canonicalFeatureId: r.canonical_feature_id,
    survivorId: r.survivor_id,
    memberIds: r.member_ids,
    components: r.components,
    members: r.members ?? [],
  });
  if (q.bbox) {
    const rows = await among(boxedClusterIds(q, matching, after, limit, p));
    const last = rows.length > q.limit ? rows[q.limit - 1] : undefined;
    return {
      rows: rows.slice(0, q.limit).map(shown),
      next: last?.canonical_feature_id ?? null,
    };
  }
  const { rows, next } = await boundedPage<ClusterRow>(q.limit, {
    matches: (most) =>
      page(`(${clusters("c.*")} LIMIT ${most})`, `EXISTS (${memberMatching(matching)})`),
    lastOf: async (most) => {
      const [last] = await db.execute<Pick<ClusterRow, "canonical_feature_id">[]>(
        `${clusters("c.canonical_feature_id")} OFFSET ${most - 1} LIMIT 1`,
        walkParams,
      );
      return last?.canonical_feature_id;
    },
    lookup: async () => ((await hasFewFeatures(db, q)) ? among(clustersOf(matching)) : undefined),
    keyOf: (row) => row.canonical_feature_id,
  });
  return { rows: rows.map(shown), next };
}

interface ClusterRow {
  canonical_feature_id: string;
  survivor_id: string;
  member_ids: string[];
  components: CanonicalFeature["components"];
  members: Rec[] | null;
}

/** Whether an index can name every feature `q` may ask for, and they are few. */
async function hasFewFeatures(db: QueryRunner, q: RecordFilters): Promise<boolean> {
  const params: unknown[] = [];
  const clauses = indexedClauses("f", q, binder(params));
  if (clauses.length === 0) return false;
  const rows = await db.execute<unknown[]>(
    `SELECT 1 FROM conditions.feature f WHERE ${clauses.join(" AND ")}
     OFFSET ${FEW_FEATURES} LIMIT 1`,
    params,
  );
  return rows.length === 0;
}

/**
 * The canonical feature of a cluster as a record: the survivor's record
 * under the cluster's canonical id, with the canonical component set (the
 * union of the members' components, keyed as the fused and crowd rows key
 * them), the other members credited in `provenance.mergedSources` (each with
 * its own upstream publishers) and every member named in
 * `provenance.derivedFrom`. A survivor without a name takes the first name
 * another member has, publisher feeds before OSM. Built from `members` only, so a
 * caller that withholds a member (scope, licence egress) withholds its components
 * and credit too; the cluster's survivor is replaced by the highest-ranked
 * member left (`survivorRank`, then id) when it is withheld. Undefined when no
 * member is left.
 */
export function canonicalFeatureRecord(
  cluster: Pick<CanonicalFeature, "canonicalFeatureId" | "survivorId" | "memberIds" | "components">,
  members: readonly Rec[],
): Rec | undefined {
  const byId = new Map(members.map((m) => [m["id"] as string, m]));
  const present = cluster.memberIds.filter((id) => byId.has(id));
  const presentMembers = present.flatMap((id) => {
    const m = byId.get(id);
    return m === undefined ? [] : [m];
  });
  if (presentMembers.length === 0) return undefined;
  const rankOf = (m: Rec) => survivorRank(m as unknown as LinkableFeature);
  const byRank = (x: Rec, y: Rec) =>
    rankOf(y) - rankOf(x) || (x["id"] as string).localeCompare(y["id"] as string);
  const survivor = byId.get(cluster.survivorId) ?? [...presentMembers].sort(byRank)[0];
  if (survivor === undefined) return undefined;
  const survivorId = survivor["id"] as string;
  // A large member can supply thousands of canonical components. Index only
  // the prefix each lookup needs, keeping the first occurrence of each key.
  const indexes = new Map<
    string,
    { lookups: number; byKey: Map<unknown, Rec>; remaining: ArrayIterator<Rec> }
  >();
  const componentOf = (featureId: string, key: string) => {
    const list = byId.get(featureId)?.["components"] as Rec[] | undefined;
    if (list == null) return undefined;
    let index = indexes.get(featureId);
    if (!index && Array.isArray(list) && Math.min(cluster.components.length, list.length) >= 48) {
      index = { lookups: 0, byKey: new Map(), remaining: list.values() };
      indexes.set(featureId, index);
    }
    // A large cluster may only need a handful of keys from this member.
    if (!index || index.lookups++ < 8) return list.find((c) => c["key"] === key);
    const found = index.byKey.get(key);
    if (found !== undefined) return found;
    for (const component of index.remaining) {
      const sourceKey = component["key"];
      if (!index.byKey.has(sourceKey)) index.byKey.set(sourceKey, component);
      if (sourceKey === key) return component;
    }
    return undefined;
  };
  const keys = new Set<string>();
  const components: Rec[] = [];
  for (const canonical of cluster.components) {
    const source = canonical.members
      .map((m) => componentOf(m.featureId, m.key))
      .find((c) => c !== undefined);
    if (source === undefined) continue;
    const { parentKey: _parent, ...rest } = source;
    keys.add(canonical.key);
    components.push({
      ...rest,
      key: canonical.key,
      ...(canonical.parentKey !== undefined ? { parentKey: canonical.parentKey } : {}),
    });
  }
  // A child whose parent no member left holds would dangle.
  const kept = components.filter(
    (c) => c["parentKey"] === undefined || keys.has(c["parentKey"] as string),
  );
  const provenance = survivor["provenance"] as Rec;
  const others = presentMembers.filter((m) => (m["id"] as string) !== survivorId).sort(byRank);
  const merged = [
    ...((provenance["mergedSources"] as Rec[] | undefined) ?? []),
    ...others.map((m) => {
      const p = m["provenance"] as Rec;
      const upstream = p["upstream"] as Rec[] | undefined;
      return {
        source: p["sourceId"],
        recordId: m["id"],
        attribution: p["attribution"],
        ...(upstream === undefined || upstream.length === 0 ? {} : { upstream }),
        link: "same_asset",
      };
    }),
  ];
  const id = cluster.canonicalFeatureId;
  const parts = parseRecordId(id);
  const { components: _components, ...record } = survivor;
  // A survivor without a name takes the first name a member has, in rank order.
  const named = (m: Rec) => ((m["name"] as unknown[] | undefined) ?? []).length > 0;
  const name = named(survivor) ? undefined : others.find(named)?.["name"];
  const canonical: Rec = {
    ...record,
    ...(name === undefined ? {} : { name }),
    id,
    ...(parts ? { canonicalId: canonicalIdOf(parts.namespace, parts.localId) } : {}),
    ...(kept.length > 0 ? { components: kept } : {}),
    provenance: {
      ...provenance,
      ...(merged.length > 0 ? { mergedSources: merged } : {}),
      derivedFrom: {
        records: present.map((m) => ({ class: "feature", id: m })),
        method: "canonical_view",
        version: "1",
      },
    },
  };
  // This is a new complete model, not the survivor's content identity. Partial
  // collection views may subsequently omit components while referencing it.
  if (canonical["contentHash"] !== undefined) canonical["contentHash"] = contentHash(canonical);
  return canonical;
}
