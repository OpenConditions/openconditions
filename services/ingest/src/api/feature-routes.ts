import {
  clusterOfOne,
  type ExpandedFeature,
  latestOfFeatures,
  listCanonicalFeatures,
  listFeatures,
  listOffers,
  offersOfFeatures,
  readOwnRecord,
  readReceivedRecord,
  type Scope,
  withoutComponents,
} from "@openconditions/core";
import { readCanonical } from "@openconditions/core/server";
import { featuresToGeoJSON, featuresToJsonLd } from "@openconditions/publishers";
import type { FastifyInstance } from "fastify";
import { FeatureExportQuery, FeatureListQuery, FeatureQuery, OfferListQuery } from "./query.js";
import { mustRevalidate } from "./revalidation.js";
import {
  type ApiContext,
  type ApiReader,
  canonicalEgress,
  currentAt,
  egress,
  expansionsOf,
  FEED_INFO,
  filtersOf,
  licensesOf,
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
  const { deps, now, readOnDemand } = ctx;

  /**
   * One page of features as the egress serves them in `scope`: per source,
   * or the canonical view (one feature per cluster, with the members it is
   * built from); components only when asked.
   */
  async function featurePage({ db }: ApiReader, q: FeatureExportQuery, scope: Scope, at: Date) {
    // The kinds of a domain are few and indexed, the domain itself is not. A
    // shared kind takes its domain from the record, so the domain stays a filter.
    const kinds =
      q.domain === undefined || q.kind?.length
        ? q.kind
        : deps.registry
            .kinds("feature")
            .filter((k) => k.domain === undefined || k.domain === q.domain)
            .map((k) => k.code);
    const query = {
      scope,
      at,
      limit: q.limit,
      ...filtersOf(q),
      ...(kinds ? { kinds } : {}),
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
      next: ctx.cursors.after(records, next),
    };
  }

  /**
   * The readings in effect and the live offers of `features` that `expand`
   * asks for, as the egress serves them in `scope`, by feature id; and the
   * records they came from, for the licence header (a member's reading a
   * fused one stands in for included).
   */
  async function expansions(
    { db }: ApiReader,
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

  /**
   * One feature by id as the egress serves it in `scope` at `at`: the
   * canonical feature built from its served members, or the source feature;
   * its cluster and the ids of the members served (current, not tombstoned,
   * not withheld by source or licence), in cluster order; and the on-demand
   * records it would have served had they not expired.
   */
  async function readFeature(reader: ApiReader, id: string, scope: Scope, at: Date) {
    const { sql, db, servable, withheldFeatures, readCurrent } = reader;
    const own = await readCanonical(sql, id);
    // A withheld member is not even read: one of a source withheld from the
    // scope, or whose source is read from a peer.
    const withheld = await withheldFeatures(own?.memberIds ?? [], scope);
    const visible = own?.memberIds.filter((m) => !withheld.has(m)) ?? [];
    const sent =
      visible.length > 0 ? undefined : await readReceivedRecord(db, "feature", id, at, scope);
    const [received] = await servable(sent === undefined ? [] : [sent], scope);
    const cluster = received === undefined ? own : clusterOfOne(received);
    const stored =
      received !== undefined
        ? [received]
        : (await Promise.all(visible.map((m) => readOwnRecord(db, "feature", m, at)))).filter(
            (m): m is Rec => m !== undefined && m["tombstone"] === undefined,
          );
    const live = stored.filter((m) => currentAt(m, at));
    const memberIds = egress(live, scope).map((m) => m["id"] as string);
    const canonical = cluster !== undefined && cluster.canonicalFeatureId === id;
    const expired = canonical ? stored.filter((m) => !currentAt(m, at)) : [];
    let record: Rec | undefined;
    let feature: ExpandedFeature = { id };
    if (canonical) {
      const shown = canonicalEgress(cluster, live, scope);
      record = shown?.record;
      if (shown) feature = shown.feature;
    } else {
      const alone = await readCurrent("feature", id, at, scope);
      const [shown] = egress(await servable(alone === undefined ? [] : [alone], scope), scope);
      // A member ID asks about that member alone, even if its cluster has other expired records.
      if (shown !== undefined && !currentAt(shown, at)) {
        if (!shown["tombstone"]) expired.push(shown);
      } else {
        record = shown;
      }
    }
    return { cluster, canonical, record, feature, memberIds, expired };
  }

  app.get("/features", async (req, reply) => {
    const q = parse(FeatureListQuery, req.query, reply);
    if (!q) return reply;
    const scope = scopeOf(req);
    const coverage = await readOnDemand(req, q, "feature");

    const at = q.at ? new Date(q.at) : now();
    const expand = expansionsOf(q.expand);
    const { records, next, latest, offers, served } = await ctx.snapshot(async (reader) => {
      const { records, features, next } = await featurePage(reader, q, scope, at);
      const expanded = await expansions(reader, features, {
        canonical: q.canonical === "1",
        expand,
        scope,
        at,
      });
      return { records, next, ...expanded };
    });
    mustRevalidate(reply);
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
      const q = parse(FeatureExportQuery, req.query, reply);
      if (!q) return reply;
      const { records, next } = await ctx.snapshot((reader) =>
        featurePage(reader, q, "public", q.at ? new Date(q.at) : now()),
      );
      const info = { ...FEED_INFO, timestamp: now().toISOString() };
      mustRevalidate(reply, [info.timestamp]);
      reply.header("Content-Type", mediaType);
      reply.header("X-Data-License", licensesOf(records));
      return reply.send(serialize(records, info, { next }));
    });
  }

  app.get("/features/:id", async (req, reply) => {
    const q = parse(FeatureQuery, req.query, reply);
    if (!q) return reply;
    const { id } = req.params as { id: string };
    const scope = scopeOf(req);
    const at = q.at ? new Date(q.at) : now();
    const expand = expansionsOf(q.expand);
    const lookup = () =>
      ctx.snapshot(async (reader) => {
        const found = await readFeature(reader, id, scope, at);
        const expanded =
          found.record === undefined
            ? undefined
            : await expansions(reader, [found.feature], {
                canonical: found.canonical,
                expand,
                scope,
                at,
              });
        return { ...found, expanded };
      });
    let read = await lookup();
    const expired = read.expired.flatMap((record) => {
      if ((record["provenance"] as Rec)["accessMode"] !== "on_demand") return [];
      const point = pointOf(record);
      return point ? [{ source: sourceIdOf(record), kind: record["kind"] as string, point }] : [];
    });
    const coverage = expired.length ? await readOnDemand(req, q, expired) : undefined;
    if (coverage) read = await lookup();
    const { cluster, record, expanded, memberIds } = read;
    if (record === undefined || expanded === undefined)
      return reply.status(404).send({ error: "no such feature", ...withCoverage(reply, coverage) });
    const { latest, offers, served } = expanded;
    mustRevalidate(reply);
    reply.header("X-Data-License", licensesOf([record, ...served]));
    return reply.send({
      record,
      ...withCoverage(reply, coverage),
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
    const coverage = await readOnDemand(req, q, "offer");

    const read = await ctx.snapshot(({ db }) =>
      listOffers(db, {
        scope,
        at: q.at ? new Date(q.at) : now(),
        limit: q.limit,
        ...filtersOf(q),
        ...(q.horizonDays !== undefined ? { horizonDays: q.horizonDays } : {}),
        ...(q.cursor ? { cursor: q.cursor } : {}),
      }),
    );
    const records = egress(read.records, scope);
    mustRevalidate(reply);
    reply.header("X-Data-License", licensesOf(records));
    const next = ctx.cursors.after(records, read.next);
    return reply.send({ records, next, ...withCoverage(reply, coverage) });
  });

  app.get("/offers/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const scope = scopeOf(req);
    const at = now();
    const [record] = await ctx.snapshot(async ({ readCurrent, servable }) => {
      const stored = await readCurrent("offer", id, at, scope);
      const live = stored !== undefined && currentAt(stored, at) ? [stored] : [];
      return egress(await servable(live, scope), scope);
    });
    if (record === undefined) return reply.status(404).send({ error: "no such offer" });
    mustRevalidate(reply);
    reply.header("X-Data-License", licensesOf([record]));
    return reply.send({ record });
  });
}
