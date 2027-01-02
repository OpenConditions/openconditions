import { isIPv4 } from "node:net";
import {
  bearerOf,
  createManagedScheduler,
  tokenFromEnv,
  tokenVerifier,
} from "@openconditions/core/server";
import Fastify, { type FastifyInstance } from "fastify";
import type { AttentionReader, FeedMetrics } from "./feed-metrics.js";
import type { SourceStatusReader } from "./pipeline/source-status.js";
import { singleFlight } from "./single-flight.js";

const METRICS_PORT = "OPENCONDITIONS_METRICS_PORT";
const METRICS_HOST = "OPENCONDITIONS_METRICS_HOST";
const METRICS_TOKEN = "OPENCONDITIONS_METRICS_TOKEN";

/** How often the feed health gauges are read from the database. */
const STATUS_REFRESH_MS = 15_000;

export interface MetricsListener {
  host: string;
  port: number;
  /** The bearer token a scrape must present; absent on a loopback address only. */
  token?: string;
}

const LOOPBACK = "127.0.0.1";

/** Numeric addresses only: what a name resolves to is the resolver's to say. */
const isLoopback = (host: string) => host === "::1" || (isIPv4(host) && host.startsWith("127."));

/**
 * Where metrics are served; undefined, metrics off, while
 * `OPENCONDITIONS_METRICS_PORT` is unset or empty. They listen on
 * `OPENCONDITIONS_METRICS_HOST`, the loopback address unless set and never
 * the API's `HOST` by default; `localhost` is read as 127.0.0.1, whatever it
 * resolves to. Any other address needs
 * `OPENCONDITIONS_METRICS_TOKEN`, so no other machine reads them without it.
 * Throws on such an address without a token, on anything but a port, and on
 * the API's own: a proxy that publishes the API must not publish the metrics.
 */
export function metricsListenerFromEnv(
  apiPort: number,
  env: NodeJS.ProcessEnv = process.env,
): MetricsListener | undefined {
  const raw = env[METRICS_PORT]?.trim() ?? "";
  if (raw === "") return undefined;
  const port = Number(raw);
  if (!/^\d+$/.test(raw) || port < 1 || port > 65_535) {
    throw new Error(`${METRICS_PORT}: "${raw}" is not a port (1 to 65535)`);
  }
  if (port === apiPort) {
    throw new Error(`${METRICS_PORT}: ${port} is the API's port; metrics need one of their own`);
  }
  const named = env[METRICS_HOST]?.trim() || LOOPBACK;
  const host = named.toLowerCase() === "localhost" ? LOOPBACK : named;
  const token = tokenFromEnv(env, METRICS_TOKEN);
  if (token === undefined && !isLoopback(host)) {
    throw new Error(`${METRICS_HOST}: "${host}" is not a loopback address; set ${METRICS_TOKEN}`);
  }
  return { host, port, ...(token === undefined ? {} : { token }) };
}

/** A server of `GET /metrics` alone, which answers from memory, to `token`'s bearers only if set. */
export function createMetricsServer(metrics: FeedMetrics, token?: string): FastifyInstance {
  const app = Fastify();
  const isScraper = token === undefined ? undefined : tokenVerifier(token);
  app.get("/metrics", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    if (isScraper && !isScraper(bearerOf(req.headers.authorization) ?? "")) {
      reply.header("WWW-Authenticate", "Bearer");
      return reply.status(401).send({ error: "invalid metrics token" });
    }
    reply.header("Content-Type", metrics.registry.contentType);
    return reply.send(await metrics.registry.metrics());
  });
  return app;
}

/**
 * Refreshes the feed health gauges now and every 15 s, whether or not anyone
 * scrapes, so scrapes cost the database nothing. A failed read keeps the last
 * values, whose age the refresh timestamp shows. Returns a cancel function.
 */
export function startStatusRefresh(
  metrics: FeedMetrics,
  read: SourceStatusReader,
  readAttention?: AttentionReader,
): () => void {
  const refresh = singleFlight("[metrics] feed status refresh", () =>
    metrics.refreshStatus(read, readAttention),
  );
  void refresh();
  const scheduler = createManagedScheduler();
  scheduler.every("feed-status-refresh", STATUS_REFRESH_MS, refresh, { unref: true });
  return () => scheduler.close();
}
