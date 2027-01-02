import {
  listLatestObservations,
  type ReadingProvenance,
  readGrid,
  readingProvenanceOf,
  readSeries,
} from "@openconditions/core";
import { type EgressRecord, isPublicRecord } from "@openconditions/ingest-framework";
import type { FastifyInstance } from "fastify";
import { GridQuery, LatestObservationQuery, SeriesQuery } from "./query.js";
import { mustRevalidate } from "./revalidation.js";
import {
  type ApiContext,
  addLicenses,
  egress,
  licensesOf,
  parse,
  subjectKeyOf,
  withCoverage,
} from "./route-context.js";
import { scopeOf } from "./scope.js";

/**
 * Registers observation routes: latest readings, low-zoom grids, and series
 * history/rollups.
 */
export function registerObservationRoutes(app: FastifyInstance, ctx: ApiContext): void {
  const { db, deps, now, readOnDemand } = ctx;

  app.get("/observations/latest", async (req, reply) => {
    const q = parse(LatestObservationQuery, req.query, reply);
    if (!q) return reply;
    const scope = scopeOf(req);
    const coverage = await readOnDemand(req, q, "observation");
    const read = await ctx.snapshot(({ db }) =>
      listLatestObservations(db, deps.registry, {
        scope,
        at: q.at ? new Date(q.at) : now(),
        limit: q.limit,
        canonical: q.canonical === "1",
        ...(q.bbox ? { bbox: q.bbox } : {}),
        ...(q.property ? { properties: q.property } : {}),
        ...(q.domain ? { domain: q.domain } : {}),
        ...(q.source ? { sources: q.source } : {}),
        ...(q.origin ? { origins: q.origin } : {}),
        ...(q.since ? { since: new Date(q.since) } : {}),
        ...(q.minConfidence ? { minConfidence: q.minConfidence } : {}),
        ...(q.cursor ? { cursor: q.cursor } : {}),
      }),
    );
    const records = egress(read.records, scope);
    mustRevalidate(reply);
    reply.header("X-Data-License", licensesOf(records));
    return reply.send({ records, next: read.next, ...withCoverage(reply, coverage) });
  });

  // Cells stand for readings a map cannot draw one by one at a low zoom;
  // they pass the scope and the licence egress the readings would.
  app.get("/observations/grid", async (req, reply) => {
    const q = parse(GridQuery, req.query, reply);
    if (!q) return reply;
    const scope = scopeOf(req);
    const licenses = new Set<string>();
    const grid = await readGrid(db, {
      scope,
      property: q.property,
      bbox: q.bbox,
      cellDeg: q.cellDeg,
      since: new Date(q.since),
      at: now(),
      ...(q.source ? { sources: q.source } : {}),
      ...(q.minConfidence ? { minConfidence: q.minConfidence } : {}),
      admits: (provenance) => {
        const shown =
          scope === "operator" || isPublicRecord({ provenance } as unknown as EgressRecord);
        if (shown) addLicenses(licenses, provenance);
        return shown;
      },
    });
    mustRevalidate(reply);
    reply.header("X-Data-License", licenses.size > 0 ? [...licenses].sort().join(", ") : "none");
    return reply.send(grid);
  });

  app.get("/observations", async (req, reply) => {
    const q = parse(SeriesQuery, req.query, reply);
    if (!q) return reply;
    const scope = scopeOf(req);
    const clock = now();
    const to = q.to ? new Date(q.to) : clock;
    const from = q.from ? new Date(q.from) : new Date(to.getTime() - 86_400_000);
    if (from >= to)
      return reply.status(400).send({
        error: "invalid query",
        issues: [{ path: "from", message: "from must be before to" }],
      });
    const read = await readSeries(
      db,
      deps.registry,
      {
        scope,
        subjectKey: subjectKeyOf(q.subject, q.component),
        property: q.property,
        ...(q.qualifiers ? { qualifiers: q.qualifiers } : {}),
        ...(q.source ? { sourceId: q.source } : {}),
      },
      {
        from,
        to,
        now: clock,
        limit: q.limit,
        ...(q.resolution ? { resolution: q.resolution } : {}),
        ...(q.cursor ? { cursor: q.cursor } : {}),
      },
    );
    if (read.status === "ambiguous") {
      return reply.status(400).send({
        error: "several sources report this series; name one with `source`",
        sources: read.sources,
      });
    }
    if (read.status === "no_history") {
      return reply.status(400).send({
        error: `this ${read.property} series keeps no history; its reading in effect is at /observations/latest`,
      });
    }
    if (read.status === "no_such_page") {
      const message = "cursor is not the `next` of a page of this series";
      return reply
        .status(400)
        .send({ error: "invalid query", issues: [{ path: "cursor", message }] });
    }
    if (read.status === "no_rollup") {
      return reply.status(400).send({ error: `${read.property} keeps no ${q.resolution} rollup` });
    }
    // Native source restrictions are checked by the reader. Historical rights
    // belong to each reading/bucket, never the current series template.
    if (read.status === "none") {
      return reply.status(404).send({ error: "no such series" });
    }
    const records = read.records === undefined ? undefined : egress(read.records, scope);
    const rollups = read.rollups
      ?.filter(
        (r) =>
          scope === "operator" ||
          (r.lineageComplete &&
            r.provenance.length > 0 &&
            r.provenance.every((provenance) =>
              isPublicRecord({ provenance } as unknown as EgressRecord),
            )),
      )
      .map((r) => ({
        ...r,
        provenance: egress(
          r.provenance.map((provenance) => ({ provenance })),
          scope,
        ).map((record) =>
          readingProvenanceOf(record["provenance"] as unknown as ReadingProvenance),
        ),
      }));
    const served = [
      ...(records ?? []),
      ...(rollups ?? []).flatMap((r) => r.provenance.map((provenance) => ({ provenance }))),
    ];
    // A range left open ends with the request, whatever is in it.
    mustRevalidate(reply, [
      ...(q.from ? [] : [from.toISOString()]),
      ...(q.to ? [] : [to.toISOString()]),
    ]);
    reply.header(
      "X-Data-License",
      licensesOf(
        served,
        rollups?.some((r) => !r.lineageComplete),
      ),
    );
    return reply.send({
      series: read.series,
      resolution: read.resolution,
      from: from.toISOString(),
      to: to.toISOString(),
      ...(records !== undefined ? { records } : {}),
      ...(rollups !== undefined ? { rollups } : {}),
      ...(read.through !== undefined ? { through: read.through } : {}),
      next: read.next,
    });
  });
}
