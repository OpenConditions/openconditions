import { type CoverageRow, coverageBasis, readCoverage } from "@openconditions/core";
import { createJsonSchemaResolver, RECORD_ID_MAX_BYTES } from "@openconditions/model";
import { readSourceStandings } from "@openconditions/storage";
import type { FastifyInstance } from "fastify";
import type postgres from "postgres";
import { registerFeatureRoutes } from "./feature-routes.js";
import { registerObservationRoutes } from "./observation-routes.js";
import { openApiDocument } from "./openapi.js";
import { mustRevalidate, registerRevalidation } from "./revalidation.js";
import { type ApiRoutesDeps, createApiContext } from "./route-context.js";
import { scopeOf } from "./scope.js";
import { sharedAnswer } from "./shared-answer.js";
import { registerSituationRoutes } from "./situation-routes.js";
import { crowdSourceOf, sourcesOf } from "./sources.js";
import { taxonomyOf } from "./taxonomy.js";

const COVERAGE_MAX_AGE_MS = 30_000;

// Fastify checks decoded parameters. Each UTF-16 code unit needs at least one UTF-8 byte.
export const recordRouterOptions = { maxParamLength: RECORD_ID_MAX_BYTES };

/**
 * The record API: situation, feature and offer collections (JSON; GeoJSON
 * and JSON-LD for situations and features) paginated by a keyset cursor on
 * id, the latest readings paginated by series, one series' readings or
 * rollups, one situation with its evidence and binding, one feature with its
 * canonical cluster (features, listed or one, expanded on request with their
 * readings in effect and live offers), one offer, a record's history, the registry's taxonomy
 * and JSON Schemas, coverage and the OpenAPI document. Every record leaves
 * through the request's scope (`registerScope`): the public scope withholds
 * a restricted source's records and records whose licence is not public (a
 * canonical feature is built from its served members only), the operator
 * scope withholds nothing. The emitters (`/situations.geojson`,
 * `/situations.jsonld`, `/traff.xml`, `/traff/comaps.xml`, `/datex2/situations.xml`, `/stream`,
 * `/features.geojson`, `/features.jsonld`) always read in the public scope.
 * A crowd reporter's key is stripped in every scope. Reads use stored data.
 * Only explicit operator searches of the JSON feature, offer and latest
 * observation collections or an expired feature detail can request a refresh.
 * Each search names the sources it may contact separately from its filters.
 */
export function registerApiRoutes(
  app: FastifyInstance,
  sql: postgres.Sql,
  deps: ApiRoutesDeps,
): void {
  const ctx = createApiContext(sql, deps);
  const { db, now } = ctx;
  let resolveSchema: ReturnType<typeof createJsonSchemaResolver> | undefined;
  let taxonomy: ReturnType<typeof taxonomyOf> | undefined;
  let openApi: ReturnType<typeof openApiDocument> | undefined;

  registerRevalidation(app);
  // PostgreSQL keeps no text with a NUL in it, so nothing here has such a name.
  app.addHook("onRequest", async (req, reply) => {
    if (/%00/.test(req.url)) return reply.status(400).send({ error: "a request names no NUL" });
  });
  app.addHook("preHandler", async (req) => {
    const query = req.query as Record<string, unknown> | undefined;
    if (typeof query?.["cursor"] === "string") query["cursor"] = ctx.cursors.open(query["cursor"]);
  });
  registerSituationRoutes(app, ctx);
  registerFeatureRoutes(app, ctx);
  registerObservationRoutes(app, ctx);

  app.get("/taxonomy", async (_req, reply) => {
    taxonomy ??= taxonomyOf(deps.registry);
    reply.header("Cache-Control", "public, max-age=3600");
    return reply.send(taxonomy);
  });

  app.get("/schemas/*", async (req, reply) => {
    resolveSchema ??= createJsonSchemaResolver(deps.registry);
    const path = (req.params as { "*": string })["*"];
    const schema = resolveSchema(path);
    if (schema === undefined) return reply.status(404).send({ error: "no such schema" });
    reply.header("Content-Type", "application/schema+json");
    reply.header("Cache-Control", "public, max-age=3600");
    return reply.send(schema);
  });

  // It counts everything there is, so requests share one count for a while. What may
  // be shown at all is no part of that: once it changed, the next request counts anew.
  const counted = sharedAnswer<{ generatedAt: string; coverage: CoverageRow[] }>(
    deps.coverageMaxAgeMs ?? COVERAGE_MAX_AGE_MS,
  );
  app.get("/coverage", async (req, reply) => {
    const scope = scopeOf(req);
    const basis = await coverageBasis(db, { scope, at: now() });
    const answer = await counted(scope, basis, async () => {
      const at = now();
      return { generatedAt: at.toISOString(), coverage: await readCoverage(db, { scope, at }) };
    });
    mustRevalidate(reply, [answer.generatedAt]);
    return reply.send(answer);
  });

  // The list is the same in every scope; `scope` tells a consumer whether
  // the restricted sources it names are served to it.
  app.get("/sources", async (req, reply) => {
    // It states what a consumer may do now.
    const at = now();
    const generatedAt = at.toISOString();
    mustRevalidate(reply, [generatedAt]);
    const standings = await readSourceStandings(sql);
    return reply.send({
      generatedAt,
      scope: scopeOf(req),
      sources: deps.catalog ? sourcesOf(deps.catalog, at, standings) : [],
      ...(deps.crowd ? { crowd: crowdSourceOf(deps.crowd) } : {}),
    });
  });

  app.get("/openapi.json", async (_req, reply) => {
    openApi ??= openApiDocument();
    reply.header("Cache-Control", "public, max-age=3600");
    return reply.send(openApi);
  });
}
