import { foldSituations, listSituations, type Scope } from "@openconditions/core";
import { readRevisions } from "@openconditions/core/server";
import {
  hasTraffRoutingEvidence,
  situationsToCifsJson,
  situationsToCifsXml,
  situationsToDatex,
  situationsToGeoJSON,
  situationsToJsonLd,
  situationsToTraff,
} from "@openconditions/publishers";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { z } from "zod";
import { clientKey } from "../rate-limit.js";
import { RecordStreams, type StreamRequest } from "../record-stream.js";
import {
  AtQuery,
  CifsQuery,
  RecordClassParam,
  SituationListQuery,
  StreamQuery,
  TraffQuery,
  windowIssue,
} from "./query.js";
import { mustRevalidate } from "./revalidation.js";
import {
  type ApiContext,
  currentAt,
  egress,
  FEED_INFO,
  filtersOf,
  licensesOf,
  linkNext,
  parse,
  type Rec,
  sourceIdOf,
} from "./route-context.js";
import { scopeOf } from "./scope.js";
import {
  CompleteFeedTooLargeError,
  MAX_COMPLETE_FEED_BYTES,
  readCompletePublicSnapshot,
} from "./traff.js";
import { registerTraffSubscriptions } from "./traff-subscriptions.js";

/** Live streams open at once, `STREAM_MAX_CONNECTIONS` (default 100). */
function streamMaxConnectionsFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env["STREAM_MAX_CONNECTIONS"]);
  return Number.isInteger(n) && n > 0 ? n : 100;
}

/** The newest revisions `/history` answers with. */
const MAX_REVISIONS = 500;

/**
 * Folds the records where the request asks for it, and says in `X-Dedupe` what came
 * of it: `complete`, `partial` where the rest of them took too long to compare, or
 * `none` for simplified geometries, which no longer tell what covers what.
 */
function folded(
  reply: FastifyReply,
  q: { dedupe?: "0" | "1" | undefined; simplify?: number | undefined },
  records: Rec[],
): Rec[] {
  if (q.dedupe !== "1") return records;
  if (q.simplify !== undefined) {
    reply.header("X-Dedupe", "none");
    return records;
  }
  const result = foldSituations(records);
  reply.header("X-Dedupe", result.complete ? "complete" : "partial");
  return result.records;
}

/** The stream reads in pages of this size, and follows at most `STREAM_MAX` situations. */
const STREAM_PAGE = 5000;
const STREAM_MAX = 20_000;

/**
 * Registers situation collections, public emitters (GeoJSON, JSON-LD, TraFF,
 * CIFS, DATEX II), the live SSE stream, single situation lookup, and record
 * revision history.
 */
export function registerSituationRoutes(app: FastifyInstance, ctx: ApiContext): void {
  const { sql, db, deps, now, servable } = ctx;

  /**
   * Parses a situation collection query, answering 400 for a time window
   * that, ending now, starts after now or spans too long.
   */
  function parseSituations(req: FastifyRequest, reply: FastifyReply) {
    const q = parse(SituationListQuery, req.query, reply);
    if (!q || q.from === undefined || q.to !== undefined) return q;
    const issue = windowIssue(new Date(q.from), now());
    if (issue === undefined) return q;
    void reply
      .status(400)
      .send({ error: "invalid query", issues: [{ path: "from", message: issue }] });
    return undefined;
  }

  /** One page of situations as the egress serves them in `scope`, and the instant they were read at. */
  async function page(q: z.output<typeof SituationListQuery>, scope: Scope, reply: FastifyReply) {
    const at = q.at ? new Date(q.at) : now();
    const read = await ctx.snapshot(({ db }) =>
      listSituations(db, {
        scope,
        at,
        limit: q.limit,
        ...filtersOf(q),
        ...(q.subtype ? { subtypes: q.subtype } : {}),
        ...(q.horizonDays !== undefined ? { horizonDays: q.horizonDays } : {}),
        ...(q.from ? { from: new Date(q.from), to: q.to ? new Date(q.to) : at } : {}),
        ...(q.simplify !== undefined ? { simplify: q.simplify } : {}),
        ...(q.use ? { use: q.use } : {}),
        ...(q.order === "closures" ? { closuresFirst: true } : {}),
        ...(q.cursor ? { cursor: q.cursor } : {}),
      }),
    );
    const records = folded(reply, q, egress(read.records, scope));
    return { at, records, next: ctx.cursors.after(records, read.next) };
  }

  /** Every live situation a stream query matches now, as the public egress serves them; false past the cap. */
  function liveSituations(q: StreamQuery): StreamRequest["read"] {
    return (accept) =>
      ctx.snapshot(async ({ db }) => {
        const at = now();
        let left = deps.streamMaxSituations ?? STREAM_MAX;
        let cursor: string | null = null;
        do {
          const read: Awaited<ReturnType<typeof listSituations>> = await listSituations(db, {
            scope: "public",
            at,
            limit: Math.min(STREAM_PAGE, left),
            ...filtersOf(q),
            ...(cursor !== null ? { cursor } : {}),
          });
          if (!accept(egress(read.records, "public"))) return true;
          left -= read.records.length;
          cursor = read.next;
        } while (cursor !== null && left > 0);
        return cursor === null;
      });
  }

  const streams = new RecordStreams({
    most: deps.streamMaxConnections ?? streamMaxConnectionsFromEnv(),
    ...(deps.streamPollMs !== undefined ? { pollMs: deps.streamPollMs } : {}),
  });
  app.addHook("preClose", async () => streams.close());

  // The emitters (GeoJSON, JSON-LD, TraFF, DATEX II, the stream) are public
  // feeds: they read in the public scope whoever asks.
  app.get("/situations", async (req, reply) => {
    const q = parseSituations(req, reply);
    if (!q) return reply;
    const { records, next } = await page(q, scopeOf(req), reply);
    mustRevalidate(reply);
    reply.header("X-Data-License", licensesOf(records));
    return reply.send({ records, next });
  });

  for (const [path, mediaType, serialize] of [
    ["/situations.geojson", "application/geo+json", situationsToGeoJSON],
    ["/situations.jsonld", "application/ld+json", situationsToJsonLd],
  ] as const) {
    app.get(path, async (req, reply) => {
      const q = parseSituations(req, reply);
      if (!q) return reply;
      const { at, records, next } = await page(q, "public", reply);
      const info = { ...FEED_INFO, timestamp: now().toISOString() };
      mustRevalidate(reply, [info.timestamp]);
      reply.header("Content-Type", mediaType);
      reply.header("X-Data-License", licensesOf(records));
      return reply.send(serialize(records, info, { at, next }));
    });
  }

  registerTraffSubscriptions(app, ctx);
  app.get("/traff.xml", async (req, reply) => {
    const q = parse(TraffQuery, req.query, reply);
    if (!q) return reply;
    const at = q.at ? new Date(q.at) : now();
    if (q.from !== undefined && q.to === undefined) {
      const issue = windowIssue(new Date(q.from), at);
      if (issue !== undefined)
        return reply.status(400).send({
          error: "invalid query",
          issues: [{ path: "from", message: issue }],
        });
    }
    try {
      const read = await readCompletePublicSnapshot(sql, "TraFF", {
        at,
        ...filtersOf(q),
        ...(q.subtype ? { subtypes: q.subtype } : {}),
        ...(q.horizonDays !== undefined ? { horizonDays: q.horizonDays } : {}),
        ...(q.from ? { from: new Date(q.from), to: q.to ? new Date(q.to) : at } : {}),
        ...(q.simplify !== undefined ? { simplify: q.simplify } : {}),
      });
      const shown = egress(read.records, "public").filter(hasTraffRoutingEvidence);
      const records = folded(reply, q, shown);
      const xml = situationsToTraff(deps.registry, records, at, undefined, {
        includePartialSpeedLimits: q.includePartialSpeedLimits === "1",
        matchedDirections: read.matchedDirections,
      });
      if (Buffer.byteLength(xml, "utf8") > MAX_COMPLETE_FEED_BYTES)
        throw new CompleteFeedTooLargeError("TraFF");
      mustRevalidate(reply);
      reply.header("Content-Type", "application/xml; charset=utf-8");
      reply.header("X-Data-License", licensesOf(records));
      return reply.send(xml);
    } catch (error) {
      if (!(error instanceof CompleteFeedTooLargeError)) throw error;
      reply.header("Cache-Control", "no-store");
      return reply.status(413).send({ error: error.message });
    }
  });

  async function serveCifs(req: FastifyRequest, reply: FastifyReply, wire: "xml" | "json") {
    const q = parse(CifsQuery, req.query, reply);
    if (!q) return reply;
    const at = q.at ? new Date(q.at) : now();
    try {
      const read = await readCompletePublicSnapshot(sql, "CIFS", {
        at,
        ...filtersOf(q),
        ...(q.subtype ? { subtypes: q.subtype } : {}),
        ...(q.horizonDays !== undefined ? { horizonDays: q.horizonDays } : {}),
      });
      const records = folded(reply, q, egress(read.records, "public"));
      // CIFS states whole seconds.
      const info = { timestamp: at.toISOString().replace(/\.\d{3}Z$/, "Z") };
      const body =
        wire === "xml"
          ? situationsToCifsXml(records, at, info)
          : JSON.stringify(situationsToCifsJson(records, at, info));
      if (Buffer.byteLength(body, "utf8") > MAX_COMPLETE_FEED_BYTES)
        throw new CompleteFeedTooLargeError("CIFS");
      mustRevalidate(reply, [info.timestamp]);
      reply.header(
        "Content-Type",
        wire === "xml" ? "application/xml; charset=utf-8" : "application/json; charset=utf-8",
      );
      reply.header("X-Data-License", licensesOf(records));
      return reply.send(body);
    } catch (error) {
      if (!(error instanceof CompleteFeedTooLargeError)) throw error;
      reply.header("Cache-Control", "no-store");
      return reply.status(413).send({ error: error.message });
    }
  }

  app.get("/cifs.xml", (req, reply) => serveCifs(req, reply, "xml"));
  app.get("/cifs.json", (req, reply) => serveCifs(req, reply, "json"));

  app.get("/datex2/situations.xml", async (req, reply) => {
    const q = parseSituations(req, reply);
    if (!q) return reply;
    const { at, records, next } = await page(q, "public", reply);
    const info = { ...FEED_INFO, timestamp: now().toISOString() };
    mustRevalidate(reply, [info.timestamp]);
    linkNext(reply, req.url, next);
    reply.header("Content-Type", "application/xml; charset=utf-8");
    reply.header("X-Data-License", licensesOf(records));
    return reply.send(situationsToDatex(records, at, info));
  });

  app.get("/stream", (req, reply) => {
    const q = parse(StreamQuery, req.query, reply);
    if (!q) return reply;
    const client = scopeOf(req) === "operator" ? undefined : clientKey(req);
    const filter = JSON.stringify(filtersOf(q));
    const busy = (error: string) => reply.status(503).header("Retry-After", "30").send({ error });
    const refused = streams.refusal({ filter, client });
    if (refused !== undefined) return busy(refused);
    // The answer waits for the first read: only then is it known whether all of
    // the selection can be followed.
    return new Promise<FastifyReply>((answered) => {
      const begin = () => {
        reply.hijack();
        answered(reply);
      };
      // A client that did not wait for it is answered nothing.
      reply.raw.once("close", begin);
      streams.open({
        filter,
        client,
        output: reply.raw,
        read: liveSituations(q),
        begin: () => {
          reply.raw.off("close", begin);
          begin();
          reply.raw.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive",
            "X-Accel-Buffering": "no",
            // Later ticks may add sources, so no licence list up front; every
            // record sent passes the same egress as the collections.
            "X-Data-License": "public (withheld sources and licences left out)",
          });
        },
        refuse: ({ reason, message }) => {
          reply.raw.off("close", begin);
          answered(
            reason === "too_many" ? reply.status(413).send({ error: message }) : busy(message),
          );
        },
        onError: (err) => req.log.error(err, "[stream] poll failed"),
      });
    });
  });

  app.get("/situations/:id", async (req, reply) => {
    const q = parse(AtQuery, req.query, reply);
    if (!q) return reply;
    const { id } = req.params as { id: string };
    const scope = scopeOf(req);
    const at = q.at ? new Date(q.at) : now();
    const found = await ctx.snapshot(async ({ sql, readCurrent, servable }) => {
      const stored = await readCurrent("situation", id, at, scope);
      const live = stored !== undefined && currentAt(stored, at) ? [stored] : [];
      const [record] = egress(await servable(live, scope), scope);
      if (record === undefined) return undefined;
      // The situation's place binds as effect '', and each effect with a place
      // or a direction of its own binds on its own: that binding is the one
      // routing reads. A record a peer sent is bound to nothing here.
      const bindings = await sql<
        {
          effect_id: string;
          status: string;
          confidence: number | null;
          direction_mode: string;
          reason: string | null;
          bound_at: Date;
        }[]
      >`
      SELECT effect_id, status, confidence, direction_mode, reason, bound_at
        FROM conditions.record_binding
       WHERE record_class = 'situation' AND record_id = ${id}
         AND NOT conditions.source_is_received(${sourceIdOf(record)})
       ORDER BY effect_id`;
      return { record, bindings };
    });
    if (!found) return reply.status(404).send({ error: "no such situation" });
    const { record, bindings } = found;
    // `reason` says why a location was not bound, or why a binding was kept
    // off routing; null on a binding that needs no explaining.
    const shown = (b: (typeof bindings)[number]) => ({
      status: b.status,
      confidence: b.confidence,
      directionMode: b.direction_mode,
      reason: b.reason,
      boundAt: b.bound_at.toISOString(),
    });
    const situationBinding = bindings.find((b) => b.effect_id === "");
    mustRevalidate(reply);
    reply.header("X-Data-License", licensesOf([record]));
    return reply.send({
      record,
      binding: situationBinding ? shown(situationBinding) : null,
      effectBindings: Object.fromEntries(
        bindings.filter((b) => b.effect_id !== "").map((b) => [b.effect_id, shown(b)]),
      ),
    });
  });

  app.get("/history/:class/:id", async (req, reply) => {
    const { class: raw, id } = req.params as { class: string; id: string };
    const cls = parse(RecordClassParam, raw, reply);
    if (!cls) return reply;
    const scope = scopeOf(req);
    const stored = await readRevisions(db, cls, id, MAX_REVISIONS);
    const shown = new Set(
      await servable(
        stored.map((r) => r.record),
        scope,
        { past: true },
      ),
    );
    const revisions = stored.flatMap((r) => {
      if (!shown.has(r.record)) return [];
      const [record] = egress([r.record], scope);
      return record === undefined ? [] : [{ ...r, record }];
    });
    if (revisions.length === 0) return reply.status(404).send({ error: "no such record" });
    mustRevalidate(reply);
    reply.header("X-Data-License", licensesOf(revisions.map((r) => r.record)));
    return reply.send({ class: cls, id, revisions });
  });
}
