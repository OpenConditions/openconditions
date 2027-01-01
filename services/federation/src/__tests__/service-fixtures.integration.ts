/**
 * Federation services with a database each, listening on loopback and reaching
 * one another by name, as the network between two installations would carry
 * them. Every request and answer is signed and verified as in production.
 */
import { runMigrations, SecretsKey } from "@openconditions/core/server";
import {
  createInMemoryRateLimiter,
  InMemoryNonceStore,
  type InstanceKey,
  loadActiveKeys,
  loadSigningKey,
  maintainInstanceKey,
  type PeerRatePolicy,
  ratePolicyForTier,
  type WantedSource,
} from "@openconditions/federation";
import { productionRegistry } from "@openconditions/model-registry";
import {
  publishSources,
  type SnapshotDrafts,
  syncSources,
  type WriteContext,
  writeSnapshotIn,
} from "@openconditions/storage";
import {
  createTestDatabase,
  ensurePostgis,
  TEST_SECRETS_KEY,
  type TestDatabase,
} from "@openconditions/test-database";
import type { FastifyInstance } from "fastify";
import type postgres from "postgres";
import { resolveFederationSettings } from "../config.js";
import { implausibleGeometry } from "../geometry.js";
import { PeerBook } from "../peer-book.js";
import { PeerPull } from "../peer-pull.js";
import { refreshPeers } from "../peering.js";
import { build } from "../server.js";
import { actor, peer } from "./peering-fixtures.js";

export const registry = productionRegistry();
const secrets = SecretsKey.parse(TEST_SECRETS_KEY);

/** What one request over the wire looked like. */
export interface Exchanged {
  from: string;
  to: string;
  path: string;
  status: number;
  body: string;
}

/** The network between the services of a suite. */
export class Network {
  readonly ports = new Map<string, number>();
  readonly seen: Exchanged[] = [];
  /** Changes, delays or fails an answer on its way; undefined lets it through. */
  tamper: ((e: Exchanged) => Promise<string | undefined>) | undefined;

  fetchFrom(from: string): typeof fetch {
    return (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const port = this.ports.get(url.host);
      if (port === undefined) throw new TypeError(`fetch failed: no route to ${url.host}`);
      const res = await fetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, init);
      const body = await res.text();
      const exchanged = { from, to: url.host, path: url.pathname, status: res.status, body };
      this.seen.push(exchanged);
      const changed = await this.tamper?.(exchanged);
      return new Response(changed ?? body, { status: res.status, headers: res.headers });
    }) as typeof fetch;
  }

  /** What `to` answered `from` at a path since the last call. */
  take(from: string, to: string, path: string): Exchanged[] {
    const taken = this.seen.filter((e) => e.from === from && e.to === to && e.path === path);
    this.seen.length = 0;
    return taken;
  }
}

export interface Service {
  id: string;
  db: TestDatabase;
  sql: postgres.Sql;
  key: InstanceKey;
  app: FastifyInstance;
  peers: PeerBook;
  settings: ReturnType<typeof resolveFederationSettings>;
  log: string[];
  /**
   * The pull of a peer as the service's process would hold it; a new one is a
   * restarted process, of what is configured unless `wanted` says otherwise.
   */
  pull(origin: string, wanted?: readonly WantedSource[]): PeerPull;
  /** Rounds with a peer until there is nothing left to do. */
  settle(origin: string, pull?: PeerPull): Promise<PeerPull>;
  close(): Promise<void>;
}

/** A database and a signing key for a service that is configured once every key is known. */
export async function prepare(id: string) {
  const db = await createTestDatabase({ pool: { max: 4 } });
  const now = new Date().toISOString();
  await maintainInstanceKey(db.sql, secrets, now, id);
  const [key] = (await loadActiveKeys(db.sql, secrets, now)) as [InstanceKey];
  return { id, db, key };
}

/**
 * The same instance on a blank database, as a restored setup leaves one: its
 * key and its name are there, and nothing it published or read. The schema is
 * created anew, so its journal has an epoch of its own.
 */
export async function restored(
  { id, sql, key }: Pick<Service, "id" | "sql" | "key">,
  opts: { resumed?: boolean } = {},
) {
  const db = await createTestDatabase({ empty: true, pool: { max: 4 } });
  await ensurePostgis(db.url);
  await runMigrations(db.url);
  const keys = await sql`SELECT * FROM conditions.federation_instance_key`;
  await db.sql`INSERT INTO conditions.federation_instance_key ${db.sql([...keys])}`;
  await db.sql`
    INSERT INTO conditions.instance_recovery
      (export_digest, exported_at, exported_revision, report, resumed_at)
    VALUES ('an export', now(), 1, '{}', ${opts.resumed === false ? null : db.sql`now()`})`;
  return { id, db, key };
}

export async function start(
  net: Network,
  { id, db, key }: Awaited<ReturnType<typeof prepare>>,
  peers: { id: string; key: InstanceKey; over?: Record<string, unknown> }[],
  clock: { now: () => string } = { now: () => new Date().toISOString() },
  opts: { policyForTier?: (tier: 0 | 1 | 2) => PeerRatePolicy } = {},
): Promise<Service> {
  const settings = resolveFederationSettings({
    OPENCONDITIONS_FEDERATION_ENABLED: "true",
    OPENCONDITIONS_SECRETS_KEY: TEST_SECRETS_KEY,
    OPENCONDITIONS_INSTANCE_ID: id,
    OPENCONDITIONS_FEDERATION_ACTOR: JSON.stringify(actor(id)),
    OPENCONDITIONS_FEDERATION_PEERS: JSON.stringify(
      peers.map((p) => peer(p.id, p.key, p.over ?? {})),
    ),
  });
  const book = await PeerBook.load(db.sql, settings.peers);
  const app = await build({
    sql: db.sql,
    settings,
    logger: false,
    peers: book,
    now: clock.now,
    rateLimiter: createInMemoryRateLimiter({
      policyForTier: opts.policyForTier ?? ratePolicyForTier,
    }),
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  if (address === null || typeof address === "string") throw new Error("the service has no port");
  net.ports.set(id, address.port);
  const log: string[] = [];
  const service: Service = {
    id,
    db,
    sql: db.sql,
    key,
    app,
    peers: book,
    settings,
    log,
    pull: (origin, wanted) =>
      new PeerPull(
        {
          sql: db.sql,
          registry,
          localInstanceId: id,
          signingKey: () => loadSigningKey(db.sql, secrets, new Date().toISOString()),
          fetchImpl: net.fetchFrom(id),
          nonceStore: new InMemoryNonceStore(),
          now: clock.now,
          implausible: implausibleGeometry,
          log: { info: (line) => log.push(line), warn: (line) => log.push(`warn: ${line}`) },
          random: () => 0,
        },
        wanted ?? settings.peers.find((p) => p.instanceId === origin)?.receive ?? [],
      ),
    async settle(origin, pull = service.pull(origin)) {
      for (let i = 0; i < 50; i += 1) {
        const known = [...book.forExchange("all")].find((p) => p.instanceId === origin);
        if (known === undefined) throw new Error(`${origin} is not a peer of ${id}`);
        if ((await pull.round(known)) > 0) return pull;
      }
      throw new Error("the pull does not settle");
    },
    async close() {
      await app.close();
      await db.close();
    },
  };
  return service;
}

/** Has every service verify what its peers run, as the upkeep does. */
export async function introduce(net: Network, services: readonly Service[]): Promise<void> {
  for (const service of services) {
    const results = await refreshPeers(service.sql, service.settings, service.peers, {
      fetchImpl: net.fetchFrom(service.id),
      now: new Date().toISOString(),
    });
    for (const { peer: known, capabilities } of results) {
      if (!capabilities.ok) throw new Error(`${known}: ${capabilities.reason}`);
    }
  }
}

export const EVENTS = "nl-ndw-events";
export const FLOW = "nl-ndw-flow";

export async function publishCatalogue(
  { sql }: Pick<Service, "sql">,
  over: Record<string, Record<string, unknown>> = {},
  extra: readonly string[] = [],
): Promise<void> {
  await syncSources(
    sql,
    [EVENTS, FLOW, ...extra].map((id) => ({
      id,
      domain: "roads",
      format: "datex2",
      product: id === FLOW ? "flow" : "events",
      tier: "authoritative",
      country: "NL",
      operator: `Operator of ${id}`,
      license: "CC0-1.0",
      attribution: id,
      restricted: false,
      cadenceSec: 120,
      freshnessWindowSec: 600,
      ...over[id],
    })) as never,
  );
}

/** One accepted poll of a source, with its status in the same commit. */
export async function poll(
  { sql, id }: Pick<Service, "sql" | "id">,
  sourceId: string,
  at: string,
  drafts: SnapshotDrafts,
  ctx: Partial<WriteContext> = {},
): Promise<void> {
  await publishSources(sql, [sourceId], async (publication) => {
    const summary = await writeSnapshotIn(publication, sourceId, drafts, {
      registry,
      instanceId: id,
      now: at,
      complete: true,
      ...ctx,
    });
    if (summary.rejected.length > 0) throw new Error(JSON.stringify(summary.rejected));
    await publication.tx`
      INSERT INTO conditions.source_status
        (source, last_success_at, last_publication_at, accepted_finished_at, accepted_cadence_sec,
         accepted_slowest_cadence_sec, accepted_freshness_window_sec, updated_at)
      SELECT s.id, t.at, t.at, t.at, s.cadence_sec, s.cadence_sec, s.freshness_window_sec, t.at
        FROM conditions.source s, (SELECT ${at}::timestamptz AS at) t WHERE s.id = ${sourceId}
      ON CONFLICT (source) DO UPDATE
        SET last_success_at = excluded.last_success_at,
            last_publication_at = excluded.last_publication_at,
            accepted_finished_at = excluded.accepted_finished_at,
            accepted_cadence_sec = excluded.accepted_cadence_sec,
            accepted_slowest_cadence_sec = excluded.accepted_slowest_cadence_sec,
            accepted_freshness_window_sec = excluded.accepted_freshness_window_sec`;
    await publication.tx`SELECT conditions.settle_authority(${sourceId}, ${at})`;
  });
}
