import {
  clusterOfOne,
  type ExpandedFeature,
  latestOfFeatures,
  listCanonicalFeatures,
  listFeatures,
  listOffers,
  offersOfFeatures,
  readReceivedRecord,
  type Scope,
  withoutComponents,
} from "@openconditions/core";
import { readCanonical, readRecord } from "@openconditions/core/server";
import { featuresToGeoJSON, featuresToJsonLd } from "@openconditions/publishers";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { FeatureListQuery, FeatureQuery, OfferListQuery } from "./query.js";
import {
  type ApiContext,
  cacheRecords,
  canonicalEgress,
  currentAt,
  egress,
  expansionsOf,
  FEED_INFO,
  filtersOf,
  licensesOf,
  OBSERVATION_CACHE_SECONDS,
  parse,
  pointOf,
  type Rec,
  sourceIdOf,
  withCoverage,
} from "./route-context.js";
import { scopeOf } from "./scope.js";

/**
 * Registers feature collections (JSON, GeoJSON, JSON-LD), single feature lookup
 * (with canonical clusters, expansions, and expired on-demand refresh), and
 * offer collection/single-record routes.
 */
export function registerFeatureRoutes(app: FastifyInstance, ctx: ApiContext): void {
  const { sql, db, deps, now, readOnDemand, servable, withheldFeatures, readCurrent } = ctx;

  /**
   * One page of features as the egress serves them in `scope`: per source,
   * or the canonical view (one feature per cluster, with the members it is
   * built from); components only when asked.
   */
  async function featurePage(q: FeatureListQuery, scope: Scope, at: Date) {
    const query = {
      scope,
      at,
      limit: q.limit,
      ...filtersOf(q),
      ...(q.cursor ? { cursor: q.cursor } : {}),
    };
    let records: Rec[];
    let features: ExpandedFeature[];
    let next: string | null;
    if (q.canonical === "1") {
      const read = await listCanonicalFeatures(db, query);
      const shown = read.clusters.flatMap((c) => canonicalEgress(c, c.members, scope) ?? []);
      records = shown.map((s) => s.record);
      features = shown.map((s) => s.feature);
      next = read.next;
    } else {
      const read = await listFeatures(db, query);
      records = egress(read.records, scope);
      features = records.map((r) => ({ id: r["id"] as string }));
      next = read.next;
    }
    return {
      records: expansionsOf(q.expand).has("components") ? records : records.map(withoutComponents),
      features,
      next,
    };
  }

  /**
   * The readings in effect and the live offers of `features` that `expand`
   * asks for, as the egress serves them in `scope`, by feature id; and the
   * records they came from, for the licence header (a member's reading a
   * fused one stands in for included).
   */
  async function expansions(
    features: readonly ExpandedFeature[],
    opts: { canonical: boolean; expand: Set<string>; scope: Scope; at: Date },
  ) {
    const served: Rec[] = [];
    const shown = (records: readonly Rec[]) => {
      const out = egress(records, opts.scope);
      served.push(...out);
      return out;
    };
    const latest = opts.expand.has("latest")
      ? await latestOfFeatures(db, {
          registry: deps.registry,
          features,
          canonical: opts.canonical,
          scope: opts.scope,
          at: opts.at,
          egress: shown,
        })
      : undefined;
    let offers: Map<string, Rec[]> | undefined;
    if (opts.expand.has("offers")) {
      offers = await offersOfFeatures(db, { features, scope: opts.scope, at: opts.at });
      for (const [id, records] of offers) offers.set(id, shown(records));
    }
    return { latest, offers, served };
  }

  /** Readings change every poll; features and offers with their source's. */
  function cacheExpanded(reply: FastifyReply, expand: Set<string>): void {
    if (expand.has("latest")) {
      reply.header("Cache-Control", `public, max-age=${OBSERVATION_CACHE_SECONDS}`);
    } else {
      cacheRecords(reply);
    }
  }

  /**
   * One feature by id as the egress serves it in `scope` at `at`: the
   * canonical feature built from its served members, or the source feature;
   * its cluster and the ids of the members served (current, not tombstoned,
   * not withheld by source or licence), in cluster order; and the on-demand
   * records it would have served had they not expired.
   */
  async function readFeature(id: string, scope: Scope, at: Date) {
    const own = await readCanonical(sql, id);
    // A withheld member is not even read: a restricted source's in the public
    // scope, and in either one whose source is read from a peer.
    const withheld = await withheldFeatures(own?.memberIds ?? [], scope);
    const visible = own?.memberIds.filter((m) => !withheld.has(m)) ?? [];
    const sent = visible.length > 0 ? undefined : await readReceivedRecord(db, "feature", id, at);
    const [received] = await servable(sent === undefined ? [] : [sent], scope);
    const cluster = received === undefined ? own : clusterOfOne(received);
    const stored =
      received !== undefined
        ? [received]
        : (await Promise.all(visible.map((m) => readRecord(sql, "feature", m)))).filter(
            (m): m is Rec => m !== undefined && m["tombstone"] === undefined,
          );
    const live = stored.filter((m) => currentAt(m, at));
    const expired = stored.filter((m) => !currentAt(m, at));
    const memberIds = egress(live, scope).map((m) => m["id"] as string);
    const canonical = cluster !== undefined && cluster.canonicalFeatureId === id;
    let record: Rec | undefined;
    let feature: ExpandedFeature = { id };
    if (canonical) {
      const shown = canonicalEgress(cluster, live, scope);
      record = shown?.record;
      if (shown) feature = shown.feature;
    } else {
      const alone = await readCurrent("feature", id, at);
      if (alone !== undefined && !currentAt(alone, at)) {
        if (!expired.some((m) => m["id"] === id)) expired.push(alone);
      } else {
        [record] = egress(await servable(alone === undefined ? [] : [alone], scope), scope);
      }
    }
    return { cluster, canonical, record, feature, memberIds, expired };
  }

  /**
   * Fetches again the cell of each expired on-demand record a single read
   * would serve, from the record's own source only, before the read is
   * answered: the sweep has not removed it yet, and its source may still
   * list it. The read-through's scope, limits and deadline apply, and a read
   * of a past instant (`at`) fetches nothing. True when any source took
   * part, so the read is made again.
   */
  async function refreshExpired(
    req: FastifyRequest,
    expired: readonly Rec[],
    at: Date | undefined,
  ): Promise<boolean> {
    const reads = expired.flatMap((record) => {
      if ((record["provenance"] as Rec)["accessMode"] !== "on_demand") return [];
      const point = pointOf(record);
      if (point === undefined) return [];
      const [lon, lat] = point;
      return [
        readOnDemand(req, {
          bbox: [lon, lat, lon, lat],
          class: "feature",
          kinds: [record["kind"] as string],
          sources: [sourceIdOf(record)],
          at,
        }),
      ];
    });
    if (reads.length === 0) return false;
    const coverages = await Promise.all(reads);
    return coverages.some((c) => c !== undefined);
  }

  app.get("/features", async (req, reply) => {
    const q = parse(FeatureListQuery, req.query, reply);
    if (!q) return reply;
    const scope = scopeOf(req);
    const coverage = await readOnDemand(req, {
      bbox: q.bbox,
      class: "feature",
      kinds: q.kind,
      domain: q.domain,
      sources: q.source,
      at: q.at ? new Date(q.at) : undefined,
      cursor: q.cursor,
    });
    const at = q.at ? new Date(q.at) : now();
    const expand = expansionsOf(q.expand);
    const { records, features, next } = await featurePage(q, scope, at);
    const { latest, offers, served } = await expansions(features, {
      canonical: q.canonical === "1",
      expand,
      scope,
      at,
    });
    cacheExpanded(reply, expand);
    reply.header("X-Data-License", licensesOf([...records, ...served]));
    return reply.send({
      records,
      ...(latest ? { latest: Object.fromEntries(latest) } : {}),
      ...(offers ? { offers: Object.fromEntries(offers) } : {}),
      next,
      ...withCoverage(reply, coverage),
    });
  });

  for (const [path, mediaType, serialize] of [
    ["/features.geojson", "application/geo+json", featuresToGeoJSON],
    ["/features.jsonld", "application/ld+json", featuresToJsonLd],
  ] as const) {
    app.get(path, async (req, reply) => {
      const q = parse(FeatureListQuery, req.query, reply);
      if (!q) return reply;
      const { records, next } = await featurePage(q, "public", q.at ? new Date(q.at) : now());
      cacheRecords(reply);
      reply.header("Content-Type", mediaType);
      reply.header("X-Data-License", licensesOf(records));
      const info = { ...FEED_INFO, timestamp: now().toISOString() };
      return reply.send(serialize(records, info, { next }));
    });
  }

  app.get("/features/:id", async (req, reply) => {
    const q = parse(FeatureQuery, req.query, reply);
    if (!q) return reply;
    const { id } = req.params as { id: string };
    const scope = scopeOf(req);
    const at = q.at ? new Date(q.at) : now();
    let read = await readFeature(id, scope, at);
    if (await refreshExpired(req, read.expired, q.at ? at : undefined)) {
      read = await readFeature(id, scope, at);
    }
    const { cluster, canonical, record, feature, memberIds } = read;
    if (record === undefined) return reply.status(404).send({ error: "no such feature" });
    const expand = expansionsOf(q.expand);
    const { latest, offers, served } = await expansions([feature], {
      canonical,
      expand,
      scope,
      at,
    });
    cacheExpanded(reply, expand);
    reply.header("X-Data-License", licensesOf([record, ...served]));
    return reply.send({
      record,
      ...(latest ? { latest: latest.get(id) ?? [] } : {}),
      ...(offers ? { offers: offers.get(id) ?? [] } : {}),
      canonical:
        cluster === undefined
          ? null
          : {
              canonicalFeatureId: cluster.canonicalFeatureId,
              survivorId: memberIds.includes(cluster.survivorId)
                ? cluster.survivorId
                : memberIds[0],
              memberIds,
            },
    });
  });

  app.get("/offers", async (req, reply) => {
    const q = parse(OfferListQuery, req.query, reply);
    if (!q) return reply;
    const scope = scopeOf(req);
    const coverage = await readOnDemand(req, {
      bbox: q.bbox,
      class: "offer",
      kinds: q.kind,
      domain: q.domain,
      sources: q.source,
      at: q.at ? new Date(q.at) : undefined,
      cursor: q.cursor,
    });
    const read = await listOffers(db, {
      scope,
      at: q.at ? new Date(q.at) : now(),
      limit: q.limit,
      ...filtersOf(q),
      ...(q.horizonDays !== undefined ? { horizonDays: q.horizonDays } : {}),
      ...(q.cursor ? { cursor: q.cursor } : {}),
    });
    const records = egress(read.records, scope);
    cacheRecords(reply);
    reply.header("X-Data-License", licensesOf(records));
    return reply.send({ records, next: read.next, ...withCoverage(reply, coverage) });
  });

  app.get("/offers/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const scope = scopeOf(req);
    const at = now();
    const stored = await readCurrent("offer", id, at);
    const live = stored !== undefined && currentAt(stored, at) ? [stored] : [];
    const [record] = egress(await servable(live, scope), scope);
    if (record === undefined) return reply.status(404).send({ error: "no such offer" });
    cacheRecords(reply);
    reply.header("X-Data-License", licensesOf([record]));
    return reply.send({ record });
  });
}
