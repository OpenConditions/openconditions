import Fastify, { type FastifyInstance } from "fastify";
import type postgres from "postgres";
import { registerApiRoutes } from "../../api/routes.js";
import { registry } from "./situations.js";

/** The record API as the public reads it, over a database and at a clock of the test's. Test-only. */
export async function recordApi(sql: postgres.Sql, now: () => Date): Promise<FastifyInstance> {
  const app = Fastify();
  registerApiRoutes(app, sql, { registry, now });
  await app.ready();
  return app;
}
