import { createManagedScheduler } from "@openconditions/core/server";
import Fastify, { type FastifyInstance } from "fastify";
import type { FeedMetrics } from "./feed-metrics.js";
import type { SourceStatusReader } from "./pipeline/source-status.js";
import { singleFlight } from "./single-flight.js";

const METRICS_PORT = "OPENCONDITIONS_METRICS_PORT";

/** How often the feed health gauges are read from the database. */
const STATUS_REFRESH_MS = 15_000;

/**
 * The port `OPENCONDITIONS_METRICS_PORT` serves metrics on; undefined, metrics
 * off, while it is unset or empty. Throws on anything but a port, and on the
 * API's own: a proxy that publishes the API must not publish the metrics too.
 */
export function metricsPortFromEnv(
  apiPort: number,
  env: NodeJS.ProcessEnv = process.env,
): number | undefined {
  const raw = env[METRICS_PORT]?.trim() ?? "";
  if (raw === "") return undefined;
  const port = Number(raw);
  if (!/^\d+$/.test(raw) || port < 1 || port > 65_535) {
    throw new Error(`${METRICS_PORT}: "${raw}" is not a port (1 to 65535)`);
  }
  if (port === apiPort) {
    throw new Error(`${METRICS_PORT}: ${port} is the API's port; metrics need one of their own`);
  }
  return port;
}

/** A server of `GET /metrics` alone, which answers from memory. */
export function createMetricsServer(metrics: FeedMetrics): FastifyInstance {
  const app = Fastify();
  app.get("/metrics", async (_req, reply) => {
    reply.header("Content-Type", metrics.registry.contentType);
    reply.header("Cache-Control", "no-store");
    return reply.send(await metrics.registry.metrics());
  });
  return app;
}

/**
 * Refreshes the feed health gauges now and every 15 s, whether or not anyone
 * scrapes, so scrapes cost the database nothing. A failed read keeps the last
 * values, whose age the refresh timestamp shows. Returns a cancel function.
 */
export function startStatusRefresh(metrics: FeedMetrics, read: SourceStatusReader): () => void {
  const refresh = singleFlight("[metrics] feed status refresh", () => metrics.refreshStatus(read));
  void refresh();
  const scheduler = createManagedScheduler();
  scheduler.every("feed-status-refresh", STATUS_REFRESH_MS, refresh, { unref: true });
  return () => scheduler.close();
}
