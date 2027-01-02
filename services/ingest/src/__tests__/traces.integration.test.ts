import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { SecretsKey } from "@openconditions/core/server";
import {
  disposeBatch,
  PROTOCOL_VERSION,
  type PublisherContext,
  readCurrentPage,
  readEvents,
  requestGrants,
  Selection,
} from "@openconditions/federation";
import { digestPayload } from "@openconditions/ingest-framework";
import { productionRegistry } from "@openconditions/model-registry";
import { readRecordArchive } from "@openconditions/publishers";
import {
  enforceErasures,
  eraseRecord,
  pruneOutbox,
  pruneRevisions,
  pruneRollups,
  reconcileFederation,
  refreshFlippedFusions,
  refreshOutdatedFusions,
  rollupObservations,
  sweepRecords,
  syncSources,
} from "@openconditions/storage";
import {
  acceptSource,
  createTestDatabase,
  dumpTable,
  federationRoleUrl,
  type StoredPermissions,
  setPermissions,
  TEST_SECRETS_KEY,
  type TestDatabase,
} from "@openconditions/test-database";
import Fastify, { type FastifyInstance } from "fastify";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { registerApiRoutes } from "../api/routes.js";
import { registerScope } from "../api/scope.js";
import { FeedStatusStore } from "../feed-status.js";
import { buildDailyArchive, pruneWithdrawnArchives } from "../pipeline/archive-build.js";
import { deriveBaselines } from "../pipeline/baseline-derive.js";
import { drainBindingQueue } from "../pipeline/bind-records.js";
import { deriveSegmentProfiles } from "../pipeline/segment-profile.js";
import { refreshSegmentSpeed } from "../pipeline/segment-speed.js";
import { matchSensors } from "../pipeline/sensor-match.js";
import { bindTravelTimeRoutes } from "../pipeline/travel-time-match.js";
import { registerPublishRoutes } from "../publish-routes.js";
import { createRawArchive } from "../raw/archive.js";
import { evictionPolicyFromEnv, evictRawPayloads } from "../raw/evict.js";
import { purgeForbiddenRaw } from "../raw/purge.js";
import { maintainPartitions } from "../record-jobs.js";
import { catalogueSources } from "../sources.js";
import { REPO_CATALOG, testPlan } from "./helpers/catalog.js";
import { FLOW, flowFeed, flowPoller, MODEL_INSTANCE, type Site } from "./helpers/flow-poll.js";
import { seedProfileGraph } from "./helpers/flow-series.js";
import { mvtProperties } from "./helpers/mvt-properties.js";
import { readWholeOutbox } from "./helpers/read-outbox.js";
import { age } from "./helpers/scheduled-worker.js";
import { situationDraft, writeSituations } from "./helpers/situations.js";

/**
 * A record and a reading that can be told anywhere are put through everything
 * the service has, then erased, or their sources withdrawn. Every output, table
 * and file is searched for them: at once, after every job ran, and after the
 * publisher sent them again. The marks are in their ids and words, and in the
 * one speed on a road nothing else measures.
 */
const MARK = /zzmark/i;
const registry = productionRegistry();
const EVENTS = "xx-traces-events";
const REPORT = `oc:situation:${EVENTS}:zzmark-report`;
const SITE = `oc:feature:${FLOW}:zzmark-site`;
const PEER = "peer.example.org";
const TOKEN = "operator-token-of-the-traces-suite-0123456789";
const MINUTE = 60_000;
const start = Math.floor(Date.now() / MINUTE - 1) * MINUTE;
/** An instant so many minutes ago, later with every `tick`. */
let ticks = 0;
const ago = (minutes: number) => new Date(start - minutes * MINUTE + ticks * 1000).toISOString();
const enc = encodeURIComponent;

const SITES: Site[] = [
  {
    id: "zzmark-site",
    line: [
      [5.001, 52],
      [5.099, 52],
    ],
    lanes: [{ key: "l1", speed: 41.5, count: 7 }],
  },
  {
    id: "other",
    line: [
      [5.001, 52.1],
      [5.099, 52.1],
    ],
    lanes: [{ key: "l1", speed: 88, count: 7 }],
  },
];

/** Every use granted, as routing asks it of the record itself. */
const GRANTED = {
  source_redistribution: "yes",
  derived_redistribution: "yes",
  commercial_use: "yes",
  retention: "yes",
  attribution_required: "no",
  reviewed_at: "2026-10-01T00:00:00Z",
  evidence_origin: "https://events.example.test/terms",
  evidence_version: "1",
};

const report = (local: string, lat: number, over: object = {}) =>
  situationDraft(
    local,
    {
      headline: [{ lang: "de", text: `Sperrung ${local}` }],
      validity: { status: "active", start: "2026-09-06T08:00:00Z" },
      location: {
        geometry: {
          type: "LineString",
          coordinates: [
            [5.02, lat],
            [5.05, lat],
          ],
        },
        extent: "linear",
        geometryOrigin: "source",
        fuzziness: "exact",
        roads: [{ ref: lat === 52 ? "A1" : "A2" }],
        admin: { country: "NL" },
      },
      provenance: {
        origin: "feed",
        sourceId: EVENTS,
        sourceFormat: "datex2",
        accessMode: "bulk",
        recordId: local,
        attribution: { provider: EVENTS, license: "CC0-1.0", rights: GRANTED },
        privacy: { class: "authoritative" },
      },
      ...over,
    },
    EVENTS,
  );
const related = { relations: [{ ref: { class: "situation", id: REPORT }, relation: "related" }] };
const reports = () => [report("zzmark-report", 52), report("other", 52.1, related)];

class Instance {
  readonly raw: string;
  readonly archives: string;
  readonly #poll: ReturnType<typeof flowPoller>;

  constructor(
    readonly db: TestDatabase,
    readonly app: FastifyInstance,
    root: string,
  ) {
    this.raw = join(root, "raw");
    this.archives = join(root, "archive");
    this.#poll = flowPoller(this.sql, undefined, this.#files());
  }

  get sql() {
    return this.db.sql;
  }

  #files() {
    return createRawArchive(this.sql, { dir: this.raw });
  }

  /** What both publishers state, polled and captured as at `minutes` ago. */
  async poll(minutes: number): Promise<void> {
    const at = ago(minutes);
    const polled = await this.#poll(at, SITES);
    if (polled.error) throw new Error(polled.error);
    const drafts = reports();
    await writeSituations(this.sql, EVENTS, drafts, at);
    const body = Buffer.from(JSON.stringify(drafts));
    const url = "https://events.example.test/all";
    await this.#files().capture(
      { sourceId: EVENTS, fetchId: 1, fetchedAt: new Date(at), tier: "situation", url },
      body,
      digestPayload(url, body),
    );
    // The readings were polled just now. The reports were written by hand, and so is their acceptance.
    await age(this.sql, FLOW, minutes);
    await acceptSource(this.sql, EVENTS, at, { cadenceSec: 60 });
    await this.sql`
      UPDATE conditions.source_status SET freshness_deadline = now() + interval '1 day'
       WHERE source = ${EVENTS}`;
  }

  /** Every job of a primary, in an order that lets each see what the ones before left. */
  async jobs(night: string): Promise<void> {
    const { sql } = this;
    const now = new Date();
    const clock = () => now.toISOString();
    const ctx = { registry, instanceId: MODEL_INSTANCE };
    await enforceErasures(sql, { ...ctx, now: clock });
    await purgeForbiddenRaw(sql, { dir: this.raw, role: "primary", now });
    await evictRawPayloads(sql, {
      dir: this.raw,
      policy: evictionPolicyFromEnv(now, {}),
      historyDays: 7,
    });
    await maintainPartitions(sql, registry, now);
    for (const period of ["hourly", "daily"] as const) {
      await rollupObservations(sql, { registry, period, now });
    }
    await pruneRollups(sql, { now, hourlyDays: 35, dailyDays: 400, registry });
    await matchSensors(sql, clock);
    await bindTravelTimeRoutes(sql, clock);
    await refreshSegmentSpeed(sql, clock, { travelTimes: true });
    await deriveBaselines(sql, { minSamples: 1 });
    await deriveSegmentProfiles(sql, clock, { minSamples: 1 });
    await drainBindingQueue(sql, { now: clock });
    await sweepRecords(sql, { ...ctx, now: clock(), historyDays: 7 });
    await pruneRevisions(sql, { now: clock(), historyDays: 7 });
    await pruneOutbox(sql, { now: clock() });
    await reconcileFederation(sql);
    await refreshOutdatedFusions(sql, { ...ctx, now: clock });
    await refreshFlippedFusions(sql, registry, { ...ctx, now: clock() });
    await buildDailyArchive(sql, {
      outputDir: this.archives,
      now: () => new Date(`${night}T03:30:00Z`),
    });
    await pruneWithdrawnArchives(sql, this.archives);
  }

  /** What every output says now, by its name. */
  async outputs(): Promise<Record<string, string>> {
    const said: Record<string, string> = {};
    const range = `from=${ago(24 * 60)}`;
    const box = "bbox=4.9,51.9,5.2,52.2";
    for (const url of [
      "/situations",
      `/situations/${enc(REPORT)}`,
      "/situations.geojson",
      "/situations.jsonld",
      "/traff.xml",
      "/cifs.xml",
      "/cifs.json",
      "/datex2/situations.xml",
      `/history/situation/${enc(REPORT)}`,
      "/features?expand=components,latest",
      "/features?canonical=1",
      `/features/${enc(SITE)}?expand=latest`,
      "/features.geojson",
      "/features.jsonld",
      `/history/feature/${enc(SITE)}`,
      "/observations/latest",
      `/observations?subject=${enc(SITE)}&property=traffic.speed&${range}&resolution=raw`,
      `/observations?subject=${enc(SITE)}&property=traffic.speed&${range}&resolution=hourly`,
      `/observations/grid?property=traffic.speed&${box}&cellDeg=0.05&since=${ago(60)}`,
      `/segments/conditions.json?${box}`,
      `/valhalla/exclusions.json?${box}`,
      `/segments.geojson?${box}`,
      "/segments/speed.csv?coverage=1",
      "/segments/speed-ways.csv",
      "/segments/profiles.json?coverage=1",
    ]) {
      for (const scope of ["public", "operator"]) {
        const headers = scope === "operator" ? { authorization: `Bearer ${TOKEN}` } : {};
        const res = await this.app.inject({ url, headers });
        if (![200, 404].includes(res.statusCode)) throw new Error(`${url}: ${res.body}`);
        // No cache may go on saying it: it asks each time, or keeps nothing.
        if (res.statusCode === 200) {
          expect(res.headers["cache-control"], url).toMatch(/no-cache|no-store/);
        }
        said[`${url} for the ${scope}`] = res.statusCode === 200 ? marked(url, res.body) : "";
      }
    }
    said["the stream"] = await this.#stream();
    said["the tile"] = await this.#tile();
    const { orderedItems } = await readWholeOutbox(this.sql, ago(0));
    said["the outbox"] = JSON.stringify(orderedItems.filter((e) => e.operation !== "delete"));
    said["a peer's pull"] = await this.#pull();
    return said;
  }

  async #stream(): Promise<string> {
    const { port } = this.app.server.address() as { port: number };
    const stop = new AbortController();
    const res = await fetch(`http://127.0.0.1:${port}/stream`, { signal: stop.signal });
    let text = "";
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      text += Buffer.from(chunk).toString();
      // A snapshot has gone out whole once nothing new is left to say.
      if (text.includes(": ping")) break;
    }
    stop.abort();
    return text;
  }

  async #tile(): Promise<string> {
    const n = 2 ** 9;
    const x = Math.floor(((5.05 + 180) / 360) * n);
    const lat = (52 * Math.PI) / 180;
    const y = Math.floor(((1 - Math.asinh(Math.tan(lat)) / Math.PI) / 2) * n);
    const [row] = await this.sql<{ mvt: Buffer }[]>`
      SELECT conditions.segment_flow(9, ${x}, ${y}, '{}'::json) AS mvt`;
    return marked("tile", JSON.stringify(mvtProperties(row!.mvt)));
  }

  async #pull(): Promise<string> {
    const ctx: PublisherContext = {
      sql: this.sql,
      key: SecretsKey.parse(TEST_SECRETS_KEY),
      origin: MODEL_INSTANCE,
      now: () => ago(0),
      offerTo: () => ({}),
    };
    const wanted = [
      { source: EVENTS, coverage: { situation: "events" as const } },
      {
        source: FLOW,
        coverage: { feature: "current" as const, observation: "current" as const },
        properties: ["traffic.speed"],
      },
    ].map((selection) => Selection.parse(selection));
    const sent: unknown[] = [];
    for (const answer of (await requestGrants(ctx, PEER, wanted)).results) {
      if (!("granted" in answer)) continue;
      const { grant, generation, epoch } = answer.granted;
      const ref = {
        protocol: PROTOCOL_VERSION as typeof PROTOCOL_VERSION,
        origin: PEER,
        audience: MODEL_INSTANCE,
        grant,
        generation,
        epoch,
      };
      const walk = { walk: randomUUID(), page: 1 };
      const current = await readCurrentPage(ctx, PEER, { type: "CurrentRequest", ...ref, ...walk });
      const events = await readEvents(ctx, PEER, { type: "EventsRequest", ...ref });
      if (current.ok) sent.push(current.value.page);
      if (events.ok) sent.push(events.value.events.filter((event) => "record" in event));
    }
    return JSON.stringify(sent);
  }

  /** What every file says, unpacked, by its name; the erased may be in none. */
  async files(): Promise<Record<string, string>> {
    const said: Record<string, string> = {};
    for (const name of await readdir(this.archives).catch(() => [])) {
      const pages: unknown[] = [];
      for await (const page of readRecordArchive(join(this.archives, name))) pages.push(page);
      said[name] = JSON.stringify(pages);
    }
    for (const entry of await readdir(this.raw, { recursive: true }).catch(() => [])) {
      if (entry.endsWith(".zst")) {
        said[entry] = zstdDecompressSync(await readFile(join(this.raw, entry))).toString();
      }
    }
    return said;
  }

  /** The rows of every table that hold a mark, by table, the partitions of the history each by itself. */
  async tables(): Promise<Record<string, string[]>> {
    const names = await this.sql<{ name: string }[]>`
      SELECT c.relname AS name FROM pg_class c
       WHERE c.relnamespace = 'conditions'::regnamespace AND c.relkind = 'r' ORDER BY 1`;
    const held: Record<string, string[]> = {};
    for (const { name } of names) {
      const rows = (await dumpTable(this.sql, name))
        .split("\n")
        // `bytea` is dumped in hex, which hides what it says.
        .filter((row) => MARK.test(row) || row.includes(Buffer.from("zzmark").toString("hex")));
      if (rows.length > 0) held[name] = rows;
    }
    return held;
  }

  /**
   * Puts the record and the site wherever a row can name one or hold what it says, where
   * nothing above did: what reporters, peers, other readers and a failed poll leave.
   */
  async fill(): Promise<void> {
    const { sql } = this;
    const key = `feature:${SITE}`;
    const held = sql`SELECT source_id, record, expires_at FROM conditions.feature WHERE id = ${SITE}`;
    await sql.begin(async (tx) => {
      const [series] = await tx<{ id: string }[]>`
        SELECT series_id::text AS id FROM conditions.observation_latest
         WHERE feature_id = ${SITE} AND property = 'traffic.speed' AND component_key IS NULL`;
      await tx`INSERT INTO conditions.reporter (key_id, pub_jwk, reputation_alpha, reputation_beta,
          entitlement_expires_at, created_at, last_active_at)
        VALUES ('reporter', '{}', 1, 1, now(), now(), now())`;
      const evidence = (cls: string, id: string, details: object) => tx`
        INSERT INTO conditions.report_evidence
          (record_class, record_id, evidence_kind, actor_key_id, occurred_at, details)
        VALUES (${cls}, ${id}, 'report', 'reporter', now(), ${tx.json(details as never)})`;
      // One of the record, one of a reading that another replaced since, and one that the record speaks for.
      await evidence("situation", REPORT, {});
      await evidence("observation", "oc:observation:x:replaced", {
        series: series!.id,
        result: "zzmark",
      });
      await evidence("situation", "oc:situation:x:spoken-for", {
        matchedRecord: { class: "situation", id: REPORT },
      });
      await tx`INSERT INTO conditions.sub_claim
          (id, subject_class, subject_id, claim_type, key_id, reason, signature, created_at)
        VALUES ('a', 'situation', ${REPORT}, 'flag', 'reporter', 'zzmark', 's', now()),
               ('b', 'observation', 'oc:observation:x:replaced', 'flag', 'reporter', 'zzmark', 's', now())`;
      await tx`INSERT INTO conditions.binding_queue (record_class, record_id, record_revision)
        VALUES ('situation', ${REPORT}, 1) ON CONFLICT DO NOTHING`;
      await tx`INSERT INTO conditions.sensor_match_failure (subject_key, reason)
        VALUES (${key}, 'unmatched') ON CONFLICT DO NOTHING`;
      await tx`INSERT INTO conditions.feature_link (a_id, b_id, method, confidence, status, decided_at)
        VALUES (${`oc:feature:${FLOW}:other`}, ${SITE}, 'manual', 1, 'pending', now())`;
      await tx`INSERT INTO conditions.observation_revision
          (source_id, feature_id, property, measured_at, rank, signature, suppressed)
        VALUES (${FLOW}, ${SITE}, 'traffic.speed', now(), '1', 's', false) ON CONFLICT DO NOTHING`;
      await tx`INSERT INTO conditions.travel_time_binding
          (feature_id, definition_hash, graph_generation, rules_version, location_hash, reason, bound_at)
        VALUES (${SITE}, 'd', 'g1', 1, 'l', 'unmatched', now()) ON CONFLICT DO NOTHING`;
      await tx`INSERT INTO conditions.observation_rollup_daily (series_id, day_utc, sample_count, min, max, mean)
        VALUES (${series!.id}, current_date - 1, 1, 41.5, 41.5, 41.5) ON CONFLICT DO NOTHING`;
      await tx`INSERT INTO conditions.travel_time_speed (segment_id, from_fraction, to_fraction, series_id,
          definition_hash, current_kph, los, contributing, observed_at, expires_at)
        VALUES ('1:f', 0, 0.5, ${series!.id}, 'd', 41.5, 'heavy', ${[FLOW]}, now(), now())`;
      await tx`INSERT INTO conditions.offer (id, record, canonical_id, source_record_id, kind, domain, temporality, source_id,
          origin, access_mode, privacy_class, instance_id, revision, recorded_at, content_hash,
          fetched_at, publication_version, selection_version, deadline_version, subject_class,
          subject_id, currency)
        SELECT 'oc:offer:x:zzmark-offer', ${tx.json({
          id: "oc:offer:x:zzmark-offer",
          class: "offer",
          kind: "parking_rate",
          revision: 1,
          subject: { class: "feature", id: SITE },
          provenance: { origin: "feed", sourceId: EVENTS, accessMode: "bulk" },
          freshness: { fetchedAt: ago(0) },
        })}, 'c', 'r', 'parking_rate', 'parking', 'static', ${EVENTS}, 'feed', 'bulk', 'authoritative',
               'x', 1, now(), 'h', now(), 1, 1, 1, 'feature', ${SITE}, 'EUR'`;
      // An earlier tariff of an offer that is another site's now.
      await tx`INSERT INTO conditions.offer_revision (offer_id, revision, recorded_at, change_kinds, snapshot)
        VALUES ('oc:offer:x:zzmark-offer', 1, now(), '{}', ${tx.json({ subject: { class: "feature", id: SITE } })})`;
      // What a poller keeps of what its publisher sent.
      await tx`INSERT INTO conditions.report_clock (source_id, item_id, sent, published, content, expiry)
        VALUES (${EVENTS}, 'zzmark-report', '', '', '', '')`;
      await tx`INSERT INTO conditions.bulletin_message (source_id, identifier, retrieval, body, retain_until)
        VALUES (${EVENTS}, 'zzmark', '{}', 'zzmark', now() + interval '1 day')`;
      await tx`INSERT INTO conditions.bulletin_decision (source_id, decided_at, decision)
        VALUES (${EVENTS}, now(), '{"suppress": ["zzmark"]}')`;
      await tx`INSERT INTO conditions.jma_download (url, source_id, value) VALUES ('u', ${EVENTS}, '"zzmark"')`;
      await tx`INSERT INTO conditions.importer_checkpoint
          (source_id, scope, slot, version, revision, as_of, coverage, importer, data, documents)
        VALUES (${EVENTS}, 'source', 's', 1, 1, now(), '{}', 'i',
                ${Buffer.from('{"documents":"zzmark"}')}, 'documents')`;
      await tx`INSERT INTO conditions.source_poll_attempt (source, attempted_at, outcome, network_validated, error)
        VALUES (${EVENTS}, now() - interval '1 day', 'failed', true, 'conflicting item zzmark-report')`;
      await tx`UPDATE conditions.raw_payload SET url_key = 'https://events.example.test/zzmark'
        WHERE source_id = ${EVENTS}`;
      await tx`UPDATE conditions.source_status SET last_error = 'conflicting item zzmark-report'
        WHERE source = ${EVENTS}`;
      // What a peer sent of them.
      const [grant] = await tx<{ ref: string; epoch: string }[]>`
        INSERT INTO conditions.peer_grant (origin, source_id, selection, selection_hash, grant_id,
          generation, epoch, terms, authority_generation, expires_at, shown_until)
        VALUES (${PEER}, 'theirs', '{}', 'h', gen_random_uuid(), 1, gen_random_uuid(), '{}', 1, now(), now())
        RETURNING ref::text, epoch::text`;
      await tx`INSERT INTO conditions.peer_record (class, origin, source_id, projection, record_id, epoch,
          version, digest, received_at, kind, domain, record_origin, record)
        SELECT 'feature', ${PEER}, 'theirs', 'p', ${SITE}, ${grant!.epoch}, 1, 'd', now(), 'k', 'd', 'feed', record
          FROM (${held}) f`;
      await tx`INSERT INTO conditions.peer_event (grant_ref, epoch, version, ordinal, position, operation, class,
          record_id, revision, journalled_at, received_at, record)
        SELECT ${grant!.ref}, ${grant!.epoch}, 1, 1, 1, 'create', 'feature', ${SITE}, 1, now(), now(), record
          FROM (${held}) f`;
      const [theirs] = await tx<{ ref: string }[]>`
        INSERT INTO conditions.peer_series (origin, source_id, projection, subject_key, property,
          subject_kind, feature_id, polled_state, template_hash, template)
        VALUES (${PEER}, 'theirs', 'p', ${key}, 'traffic.speed', 'feature', ${SITE}, false, 'h',
                ${tx.json({ subject: { kind: "feature", featureId: SITE } })})
        RETURNING ref::text`;
      await tx`INSERT INTO conditions.peer_reading (series, version, effective_from, fetched_at, received_at,
          epoch, digest, reading)
        VALUES (${theirs!.ref}, 1, now(), now(), now(), ${grant!.epoch}, 'd', '{"id": "zzmark"}')`;
    });
  }

  /** How many rows each table has that knows the marked site by the numbers of its series alone. */
  async numbered(series: readonly string[]): Promise<Record<string, number>> {
    const counts: Record<string, number> = {};
    for (const table of BY_SERIES) {
      const [row] = await this.sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM ${this.sql(`conditions.${table}`)}
         WHERE series_id = ANY(${series as string[]}::bigint[])`;
      counts[table] = row!.n;
    }
    return counts;
  }

  /** The summaries of the one road only the marked site measures. */
  async road(): Promise<Record<string, number>> {
    const counts: Record<string, number> = {};
    for (const table of BY_ROAD) {
      const [row] = await this.sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM ${this.sql(`conditions.${table}`)} WHERE segment_id = '1:f'`;
      counts[table] = row!.n;
    }
    return counts;
  }

  async listed(): Promise<number> {
    return (await this.sql`SELECT 1 FROM conditions.archive_file`).length;
  }
}

/** A speed has no name: on the first road and within the grid's lower row it is the marked site's. */
function marked(what: string, text: string): string {
  const speeds: [RegExp, RegExp][] = [
    [/grid/, /\[5\.\d+,52\.025,/],
    [/speed\.csv/, /\n1,f,/],
    [/speed-ways/, /\n1(\n|$)/],
    [/profiles/, /"way_id":"1"/],
    [/segments\.geojson|tile/, /41\.5/],
    [/resolution=hourly/, /"sampleCount"/],
  ];
  const found = speeds.some(([name, speed]) => name.test(what) && speed.test(text));
  return found ? `${text} zzmark` : text;
}

const saying = (said: Record<string, string>) =>
  Object.keys(said).filter((name) => MARK.test(said[name] as string));

const open: { close(): Promise<unknown> }[] = [];

async function startInstance(): Promise<Instance> {
  const db = await createTestDatabase({ pool: { max: 6 } });
  const { sql } = db;
  const root = await mkdtemp(join(tmpdir(), "oc-traces-"));
  const app = Fastify({ forceCloseConnections: true });
  open.push(app, db, { close: () => rm(root, { recursive: true, force: true }) });
  await sql`SELECT conditions.grant_consumer_roles()`;
  await maintainPartitions(sql, registry, new Date());
  await syncSources(sql, [
    ...catalogueSources({ ...testPlan([]).catalog, feeds: [flowFeed()] }),
    {
      ...catalogueSources({ ...testPlan([]).catalog, feeds: [flowFeed()] })[0]!,
      id: EVENTS,
      product: "events",
    },
  ]);
  for (const id of [FLOW, EVENTS]) await setPermissions(sql, id, {});
  await seedProfileGraph(sql, "g1");
  for (const [way, lat] of [
    [1, 52],
    [2, 52.1],
  ] as const) {
    const line = `LINESTRING(5 ${lat}, 5.1 ${lat})`;
    await sql`INSERT INTO conditions.osm_road (way_id, geom, highway, oneway, region, imported_at)
      VALUES (${way}, ST_GeomFromText(${line}, 4326), 'motorway', true, 'nl', now())`;
    await sql`INSERT INTO conditions.road_segment
      (segment_id, way_id, dir, geom, highway, ref, length_m, min_zoom, free_flow_kph, computed_at)
      VALUES (${`${way}:f`}, ${way}, 'f', ST_GeomFromText(${line}, 4326), 'motorway', ${`A${way}`},
              6850, 5, 120, now())`;
  }
  registerScope(app, TOKEN);
  registerApiRoutes(app, sql, { registry, streamPollMs: 50 });
  registerPublishRoutes(app, sql, new FeedStatusStore(), REPO_CATALOG);
  await app.listen({ port: 0, host: "127.0.0.1" });
  const instance = new Instance(db, app, root);
  // Hours that closed, which are rolled up, and one of now.
  for (const minutes of [9 * 60, 8 * 60]) await instance.poll(minutes);
  await instance.jobs("2026-09-07");
  await instance.poll(0);
  await instance.jobs("2026-09-08");
  return instance;
}

beforeAll(() => {
  vi.stubEnv(
    "SEGMENT_REGIONS",
    JSON.stringify([{ id: "nl", bbox: [3, 50, 8, 54], tz: "Europe/Amsterdam" }]),
  );
});

afterAll(async () => {
  vi.unstubAllEnvs();
  for (const one of open.splice(0)) await one.close();
}, 60_000);

/** What names an erased record without saying anything of it, and the one table it may be in for each. */
const TELLING = {
  /** Its row, until the history window is over, so that whoever walks the source sees it ended. */
  situation: REPORT,
  feature: SITE,
  /** The tariff of an erased site, which ended with it. */
  offer: "oc:offer:x:zzmark-offer",
};

/** The tables that can name a record, or hold what one says. Each holds a mark before the erasure. */
const NAMING = [
  ...["situation", "situation_revision", "situation_effect"],
  ...["feature", "feature_canonical", "feature_component", "feature_link", "feature_revision"],
  ...["offer", "offer_revision", "record_relation", "federation_outbox"],
  ...["record_binding", "record_segment", "binding_queue"],
  ...["observation_latest", "observation_descriptor", "observation_revision"],
  ...["sensor_baseline", "sensor_match_failure", "sensor_segment", "travel_time_binding"],
  ...["report_evidence", "sub_claim"],
  ...[
    "report_clock",
    "bulletin_decision",
    "bulletin_message",
    "importer_checkpoint",
    "jma_download",
  ],
  ...["raw_payload", "source_poll_attempt", "source_status"],
  ...["peer_event", "peer_reading", "peer_record", "peer_series"],
];
/** What was measured at the site, which has the numbers of its series or the road for a name. */
const BY_SERIES = [
  ...["observation", "observation_rollup_hourly", "observation_rollup_daily"],
  "travel_time_speed",
] as const;
const BY_ROAD = ["segment_observation", "segment_speed", "segment_profile"] as const;
/** Every other table, by what it has instead. */
const NAMELESS: Readonly<Record<string, readonly string[]>> = {
  "a digest or a place of what was erased, or of what is about to be": [
    ...["federation_tombstone", "federation_erasure", "peer_erasure", "peer_mark", "peer_member"],
    ...["archive_erasure", "archive_withdrawal"],
  ],
  "a file by the digest of its content, or by its source": [
    ...["raw_purge", "checkpoint_purge", "archive_file", "release_content"],
  ],
  "who reported, and not what": [
    "reporter",
    "report_refusal",
    "block_list",
    "token_quota",
    "spent_token",
  ],
  "credits that the readings of a source share": ["contributor_receipt"],
  "roads, and which speeds there are of how many": [
    ...["osm_road", "road_graph_state", "road_segment", "segment_speed_publication"],
    ...["speed_coverage", "travel_time_coverage", "observation_rollup_progress"],
  ],
  "a source: its rights, its requests and how its polls went, in counts, clocks and digests": [
    ...["source", "source_approval", "source_authority", "source_endpoint", "source_publication"],
    ...[
      "source_shrink",
      "source_unread",
      "observation_turnover",
      "event_publication",
      "on_demand_fetch",
    ],
    ...["on_demand_quota", "dispatch_reservation", "provider_account", "jma_budget"],
    ...["storage_qualification", "storage_reservation", "observation_cleanup", "derivation_gate"],
  ],
  "a peer, and what it is given or asked for": [
    ...["federation_blocklist", "federation_egress", "federation_grant", "federation_journal"],
    ...["federation_nonce", "federation_peer_capabilities", "federation_peer_key"],
    ...["federation_settings", "federation_instance_key", "peer_event_gap", "peer_grant"],
    "peer_history",
  ],
  "what the operator chose, in their own words": [
    ...["feed_setting", "local_feed", "instance_decision", "instance_recovery", "instance_request"],
    ...["instance_state", "instance_identity", "public_license_policy"],
  ],
  "keys, credentials and importers": [
    ...["issuer_key", "secrets_key_check", "oauth_grant", "provider_credential"],
    ...["provider_credential_value", "importer_release", "importer_release_content"],
    ...["importer_trust", "importer_withdrawal", "release_preflight", "release_preflight_answer"],
    ...["ingest_role_lease", "__drizzle_migrations"],
  ],
};

const NO_ROAD = { segment_observation: 0, segment_speed: 0, segment_profile: 0 };

describe("a record that can be told anywhere", () => {
  it("is looked for in every table there is", async () => {
    const db = await createTestDatabase();
    open.push(db);
    const tables = await db.sql<{ name: string }[]>`
      SELECT c.relname AS name FROM pg_class c
       WHERE c.relnamespace = 'conditions'::regnamespace AND c.relkind IN ('r', 'p')
         AND NOT c.relispartition ORDER BY 1`;
    // A new table has to be put on one side or the other, and one that can name a record
    // belongs to what an erasure goes by (`erasure-places.ts` of the storage package).
    const judged = [...NAMING, ...BY_SERIES, ...BY_ROAD, ...Object.values(NAMELESS).flat()];
    expect(tables.map(({ name }) => name)).toEqual(judged.sort());
  });

  it("is in every output, table and file until it is erased, and then in none", async () => {
    const instance = await startInstance();
    const before = await instance.outputs();
    expect(Object.keys(before).filter((name) => !saying(before).includes(name))).toEqual([]);
    // In the first night both records had been stale for hours, so it holds the readings only.
    expect(saying(await instance.files())).toEqual([
      "archive-feature-2026-09-08.parquet",
      "archive-feature.parquet",
      "archive-observation-2026-09-07.parquet",
      "archive-observation-2026-09-08.parquet",
      "archive-observation.parquet",
      "archive-situation-2026-09-08.parquet",
      "archive-situation.parquet",
      expect.stringMatching(new RegExp(`^${FLOW}/`)),
      expect.stringMatching(new RegExp(`^${EVENTS}/`)),
    ]);
    expect(await instance.road()).toEqual({
      segment_observation: 1,
      segment_speed: 1,
      segment_profile: expect.any(Number),
    });

    await instance.fill();
    expect(Object.keys(await instance.tables()).sort()).toEqual([...NAMING].sort());
    const series = (
      await instance.sql<{ id: string }[]>`
        SELECT series_id::text AS id FROM conditions.observation_latest WHERE feature_id = ${SITE}`
    ).map(({ id }) => id);
    const measured = await instance.numbered(series);
    expect(BY_SERIES.filter((table) => measured[table] === 0)).toEqual([]);

    // By the federation service's own role, whose command it is.
    const admin = postgres(federationRoleUrl(instance.db), { max: 1, onnotice: () => {} });
    open.push({ close: () => admin.end() });
    for (const ref of [
      { class: "situation" as const, id: REPORT },
      { class: "feature" as const, id: SITE },
    ]) {
      const ctx = { registry, instanceId: MODEL_INSTANCE, now: ago(0) };
      expect(await eraseRecord(admin, ref, ctx)).toBe("erased");
    }
    while (await disposeBatch(admin));

    const nowhere = async (when: string) => {
      expect(saying(await instance.outputs()), when).toEqual([]);
      expect(await instance.road(), when).toEqual(NO_ROAD);
      expect(
        Object.values(await instance.numbered(series)).some((n) => n > 0),
        when,
      ).toBe(false);
      const tables = await instance.tables();
      expect(Object.keys(tables).sort(), when).toEqual(Object.keys(TELLING).sort());
      for (const [table, rows] of Object.entries(tables)) {
        const telling = TELLING[table as keyof typeof TELLING];
        for (const row of rows) {
          expect(row, when).toContain(telling);
          expect(row, when).not.toMatch(/Sperrung|41\.5|LineString/);
        }
      }
    };
    await nowhere("at once");
    expect(await instance.listed()).toBe(0);
    await instance.jobs("2026-09-09");
    await nowhere("after every job");
    expect(saying(await instance.files())).toEqual([]);
    ticks++;
    await instance.poll(0);
    await instance.jobs("2026-09-10");
    await nowhere("after the publisher sent it again");
    expect(saying(await instance.files())).toEqual([]);
    expect(await instance.listed()).toBe(4);
    // What was not erased is where it was.
    const [other] = await instance.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM conditions.segment_speed WHERE segment_id = '2:f'`;
    expect(other?.n).toBe(1);
  }, 120_000);

  it("is in no output and no file once its sources are withdrawn", async () => {
    const instance = await startInstance();
    const { sql } = instance;
    const none: StoredPermissions = {
      display: "no",
      redistribute: "no",
      derive: "no",
      retain: "no",
    };
    for (const id of [EVENTS, FLOW]) await setPermissions(sql, id, none);
    await sql`UPDATE conditions.source SET effective_reason = 'operator', effective_since = now()
               WHERE id IN (${EVENTS}, ${FLOW})`;
    expect(saying(await instance.outputs()), "at once").toEqual([]);
    await instance.jobs("2026-09-09");
    expect(saying(await instance.outputs()), "after every job").toEqual([]);
    expect(saying(await instance.files())).toEqual([]);
    ticks++;
    await instance.poll(0);
    await instance.jobs("2026-09-10");
    expect(saying(await instance.outputs()), "after another poll").toEqual([]);
    expect(saying(await instance.files())).toEqual([]);
    // Its records stay stored for the day it is allowed again; nothing is made of them meanwhile.
    expect(await instance.road()).toEqual(NO_ROAD);
  }, 120_000);
});
