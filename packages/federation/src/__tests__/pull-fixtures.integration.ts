/**
 * Two instances with a database each and a clock they share, exchanging the
 * messages of the pull contract as JSON. Signatures and HTTP are the federation
 * service's: here the messages, the publisher and the receiver are under test.
 */
import { SecretsKey } from "@openconditions/core/server";
import { observationId, type RecordClass, schemaVersions } from "@openconditions/model";
import { productionRegistry } from "@openconditions/model-registry";
import {
  ensureObservationPartitions,
  publishSources,
  retentionClasses,
  type SnapshotDrafts,
  syncEventPublication,
  syncSources,
  type WriteContext,
  writeSnapshotIn,
} from "@openconditions/storage";
import {
  createTestDatabase,
  TEST_SECRETS_KEY,
  type TestDatabase,
  trustedClock,
} from "@openconditions/test-database";
import type postgres from "postgres";
import {
  ChecksAnswer,
  ChecksRequest,
  ControlsPage,
  ControlsRequest,
  CurrentPage,
  CurrentRequest,
  EventsPage,
  GrantRefusal,
  GrantsAnswer,
  type History,
  PROTOCOL_VERSION,
  ProductsPage,
  type Selection,
} from "../contract/index.js";
import { ensureJournalEpoch } from "../journal.js";
import {
  type Answered,
  type PageBudget,
  type PeerOffer,
  type PublisherContext,
  readChecks,
  readControls,
  readCurrentPage,
  readEvents,
  readProducts,
  requestGrants,
} from "../publish/index.js";
import {
  checksRequest,
  controlsRequest,
  type Due,
  type GrantOutcome,
  type HeldGrant,
  heldGrants,
  landControlsPage,
  landCurrentPage,
  landEventsPage,
  nextPageRequest,
  type PageContext,
  takeChecks,
  takeGrants,
  takeHistory,
  takeRefusal,
  type WantedSource,
} from "../receive/index.js";

export type Rec = Record<string, unknown>;

export const registry = productionRegistry();
export const A = "a.example.org";
export const B = "b.example.org";
export const EVENTS = "nl-ndw-events";
export const FLOW = "nl-ndw-flow";
export const PARKING = "de-parking";

/** What a message is after the wire: what JSON and its schema leave of it. */
const wire = <T>(schema: { parse: (value: unknown) => T }, value: unknown): T =>
  schema.parse(JSON.parse(JSON.stringify(value)));

export interface Clock {
  now: string;
  advance(seconds: number): string;
}

export function clockAt(start: string): Clock {
  return {
    now: start,
    advance(seconds) {
      this.now = new Date(Date.parse(this.now) + seconds * 1000).toISOString();
      return this.now;
    },
  };
}

export interface Instance {
  id: string;
  db: TestDatabase;
  sql: postgres.Sql;
  /** What the database takes the time to be, for what may be seen at all; null for no time at all. */
  setClock: (at: string | null) => Promise<void>;
  /** When its history began. */
  since: string;
}

export async function startInstance(
  id: string,
  clock: Clock,
  options: { isolatedJournal?: boolean } = {},
): Promise<Instance> {
  // A publisher that reads the journal needs a server-wide transaction
  // horizon independent of other suites, even when its database is private.
  const db = options.isolatedJournal
    ? await (await import("./record-fixtures.integration.js")).startJournalDatabase()
    : await createTestDatabase();
  try {
    await ensureObservationPartitions(db.sql, {
      classes: retentionClasses(registry),
      now: new Date(clock.now),
    });
    await ensureJournalEpoch(db.sql, { now: clock.now });
    await db.sql`UPDATE conditions.federation_journal SET started_at = ${clock.now}`;
    return { id, db, sql: db.sql, setClock: await trustedClock(db.sql), since: clock.now };
  } catch (error) {
    await db.close();
    throw error;
  }
}

/** Tables a test leaves rows in, each after those that refer to it. */
const WRITTEN = [
  "peer_erasure",
  "peer_event_gap",
  "peer_event",
  "peer_mark",
  "peer_member",
  "peer_reading",
  "peer_series",
  "peer_record",
  "peer_grant",
  "peer_history",
  "source_authority",
  "federation_tombstone",
  "federation_blocklist",
  "federation_subscription",
  "federation_journal_offer",
  "federation_egress",
  "federation_outbox",
  "federation_erasure",
  "federation_grant",
  "situation_revision",
  "situation_effect",
  "situation",
  "feature_revision",
  "feature_component",
  "feature_canonical",
  "feature",
  "offer_revision",
  "offer",
  "record_relation",
  "binding_queue",
  "observation",
  "observation_latest",
  "source_publication",
  "source_status",
  "source",
];

/** Empties an instance between tests. The tables are small: deleting costs a fraction of truncating. */
export async function clear({ sql, since }: Instance): Promise<void> {
  await sql.begin(async (tx) => {
    for (const table of WRITTEN) await tx.unsafe(`DELETE FROM conditions.${table}`);
    // A test that began another history did so later than the next one starts.
    await tx`UPDATE conditions.federation_journal SET started_at = ${since}`;
  });
}

export const source = (id: string, over: Rec = {}) => ({
  id,
  domain: id === PARKING ? "parking" : "roads",
  format: "datex2",
  product: id === EVENTS ? "events" : id === FLOW ? "flow" : "parking",
  tier: "authoritative",
  country: id === PARKING ? "DE" : "NL",
  operator: `Operator of ${id}`,
  license: "CC0-1.0",
  attribution: id,
  restricted: false,
  cadenceSec: 120,
  freshnessWindowSec: 600,
  ...over,
});

/** The version the first poll of a source takes here. */
export const FIRST_VERSION = 98;

/** Makes an instance's catalogue the sources a test publishes. */
export async function publishCatalogue(
  { sql }: Instance,
  over: Record<string, Rec> = {},
  classes: readonly ("situation" | "feature" | "offer")[] = ["situation"],
) {
  await syncSources(sql, [EVENTS, FLOW, PARKING].map((id) => source(id, over[id])) as never);
  await syncEventPublication(sql, classes);
  // A few polls on, the versions of a source go from two digits to three.
  await sql`
    INSERT INTO conditions.source_publication (source_id, version, events_since)
    SELECT s.id, ${FIRST_VERSION - 1}, ${sql.json(Object.fromEntries(classes.map((cls) => [cls, 1])))}
      FROM conditions.source s ON CONFLICT DO NOTHING`;
}

/** One accepted poll of a source, committed as the ingest commits it: its records, then its status. */
export async function poll(
  { sql, id }: Instance,
  sourceId: string,
  at: string,
  drafts: SnapshotDrafts,
  ctx: Partial<WriteContext> = {},
) {
  return publishSources(sql, [sourceId], async (publication) => {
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
    return summary;
  });
}

const place = (lon: number, lat: number) => ({
  geometry: { type: "Point", coordinates: [lon, lat] },
  extent: "point",
  geometryOrigin: "source",
  fuzziness: "exact",
});

const provenance = (sourceId: string, recordId: string) => ({
  origin: "feed",
  sourceId,
  sourceFormat: "datex2",
  accessMode: "bulk",
  recordId,
  attribution: { provider: "Test publisher", license: "CC0-1.0" },
  privacy: { class: "authoritative" },
});

/** A road closure. */
export function closure(
  local: string,
  at: string,
  {
    lon = 4.9,
    lat = 52.37,
    expiresAt,
    ...over
  }: Rec & { lon?: number; lat?: number; expiresAt?: string } = {},
): Rec {
  return {
    id: `oc:situation:${EVENTS}:${local}`,
    class: "situation",
    kind: "incident",
    type: "accident",
    temporality: "live",
    planned: false,
    certainty: "observed",
    severity: { label: "major", source: "declared", declaredRaw: "high" },
    headline: [{ lang: "en", text: local }],
    validity: { status: "active", start: "2026-10-01T09:00:00Z" },
    effects: [],
    details: { kind: "incident", v: 1 },
    location: place(lon, lat),
    provenance: provenance(EVENTS, local),
    freshness: { fetchedAt: at, ...(expiresAt === undefined ? {} : { expiresAt }) },
    ...over,
  };
}

/** A measurement site. */
export function site(local: string, at: string, lon = 4.9, lat = 52.37): Rec {
  return {
    id: `oc:feature:${FLOW}:${local}`,
    class: "feature",
    kind: "measurement_site",
    type: "traffic",
    temporality: "static",
    lifecycle: "operational",
    details: { kind: "measurement_site", v: 1, measuredProperties: ["traffic.speed"] },
    location: place(lon, lat),
    provenance: provenance(FLOW, local),
    freshness: { fetchedAt: at },
  };
}

const observed = (draft: Rec, namespace: string): Rec => ({
  id: observationId(namespace, draft as Parameters<typeof observationId>[1]),
  ...draft,
});

/** A measured speed at a site. */
export function speed(
  local: string,
  value: number,
  at: string,
  { lon = 4.9, lat = 52.37 }: { lon?: number; lat?: number } = {},
): Rec {
  return observed(
    {
      class: "observation",
      kind: "observation",
      property: "traffic.speed",
      subject: { kind: "feature", featureId: `oc:feature:${FLOW}:${local}` },
      result: { type: "quantity", value, unit: "km/h" },
      phenomenonTime: { instant: at },
      aggregation: "instantaneous",
      temporality: "live",
      location: place(lon, lat),
      provenance: provenance(FLOW, local),
      freshness: { fetchedAt: at },
    },
    FLOW,
  );
}

/** The free spaces of a car park: a state that stands until its source says otherwise. */
export function spaces(local: string, value: number, at: string): Rec {
  return observed(
    {
      class: "observation",
      kind: "observation",
      property: "parking.available",
      subject: { kind: "feature", featureId: `oc:feature:${PARKING}:${local}` },
      result: { type: "count", value },
      phenomenonTime: { instant: at },
      aggregation: "instantaneous",
      temporality: "live",
      location: place(8.4, 49),
      provenance: provenance(PARKING, local),
      freshness: { fetchedAt: at },
    },
    PARKING,
  );
}

export const publisherOf = (
  instance: Instance,
  clock: Clock,
  offers: Record<string, PeerOffer> = { [B]: {} },
): PublisherContext => ({
  sql: instance.sql,
  key: SecretsKey.parse(TEST_SECRETS_KEY),
  origin: instance.id,
  now: () => clock.now,
  offerTo: (audience) => offers[audience],
});

export const receiverOf = (instance: Instance, clock: Clock): PageContext => ({
  sql: instance.sql,
  registry,
  localInstanceId: instance.id,
  now: () => clock.now,
  peerVersions: schemaVersions(registry),
});

export interface Walked {
  pages: CurrentPage[];
  written: number;
  ended: number;
  refused: { id: string; reason: string }[];
  /** Why the walk stopped, when it did. */
  refusal?: GrantRefusal;
}

/** A request and what was answered, as their JSON went over the wire. */
export interface Said {
  request: Rec;
  status: 200 | 409;
  answer: Rec;
}

/** One subscriber's side of an exchange with one publisher. */
export class Exchange {
  /** Everything said so far, in order. */
  readonly said: Said[] = [];

  constructor(
    readonly publisher: PublisherContext,
    readonly receiver: PageContext,
  ) {}

  #heardOf(request: unknown, answer: unknown, status: 200 | 409 = 200): void {
    this.said.push(JSON.parse(JSON.stringify({ request, status, answer })) as Said);
  }

  #request<T extends string, S extends object>(type: T, rest: S) {
    return {
      type,
      protocol: PROTOCOL_VERSION,
      origin: this.publisher.origin,
      audience: this.receiver.localInstanceId,
      ...rest,
    };
  }

  /** Lists what the publisher offers. */
  async products(): Promise<ProductsPage> {
    const read = await readProducts(this.publisher, this.receiver.localInstanceId, undefined);
    this.#heardOf(this.#request("ProductsRequest", {}), read);
    return this.heard(wire(ProductsPage, read));
  }

  async ask(wanted: readonly (Selection | WantedSource)[]): Promise<GrantOutcome[]> {
    const asked = wanted.map((w) => ("selection" in w ? w : { selection: w }));
    const selections = asked.map((w) => w.selection);
    const read = await requestGrants(this.publisher, this.receiver.localInstanceId, selections);
    this.#heardOf(this.#request("GrantsRequest", { selections }), read);
    const answer = wire(GrantsAnswer, read);
    await this.heard(answer);
    return takeGrants(this.receiver, this.publisher.origin, asked, answer);
  }

  /** What is done with every answer before anything else: its history is taken. */
  async heard<T extends { history: History }>(answer: T): Promise<T> {
    const { sql, now } = this.receiver;
    await takeHistory(sql, this.publisher.origin, answer.history, now());
    return answer;
  }

  /** An answer under a grant as it arrives, its refusal taken over as the service does. */
  async answered<T extends { history: History }>(
    held: HeldGrant,
    schema: { parse: (value: unknown) => T },
    read: Answered<unknown>,
  ): Promise<Answered<T>> {
    if (read.ok) return { ok: true, value: await this.heard(wire(schema, read.value)) };
    const refusal = await this.heard(wire(GrantRefusal, read.refusal));
    await takeRefusal(this.receiver, held, refusal);
    return { ok: false, refusal };
  }

  async grants(closed = false): Promise<HeldGrant[]> {
    return heldGrants(this.receiver.sql, this.publisher.origin, {
      closed,
      now: this.receiver.now(),
    });
  }

  async grant(sourceId: string): Promise<HeldGrant> {
    const held = (await this.grants()).find((g) => g.source_id === sourceId);
    if (held === undefined) throw new Error(`no grant of ${sourceId} is held`);
    return held;
  }

  async check(): Promise<{ answer: ChecksAnswer; due: Due[] }> {
    const held = await this.grants(true);
    const request = wire(ChecksRequest, checksRequest(this.receiver, this.publisher.origin, held));
    const read = await readChecks(this.publisher, this.receiver.localInstanceId, request);
    this.#heardOf(request, read);
    const answer = wire(ChecksAnswer, read);
    await this.heard(answer);
    return { answer, due: await takeChecks(this.receiver, held, answer) };
  }

  /** Asks for the next page of a grant's walk, without landing it. */
  async fetchPage(
    sourceId: string,
    budget?: PageBudget,
  ): Promise<{ held: HeldGrant; request: CurrentRequest; answer: Answered<CurrentPage> }> {
    const next = await nextPageRequest(this.receiver, await this.grant(sourceId));
    if (next === undefined) throw new Error("no walk can go on");
    const request = wire(CurrentRequest, next.request);
    const read = await readCurrentPage(
      this.publisher,
      this.receiver.localInstanceId,
      request,
      budget,
    );
    if (read.ok) this.#heardOf(request, read.value.page);
    else this.#heardOf(request, read.refusal, 409);
    return {
      held: next.grant,
      request,
      answer: await this.answered(
        next.grant,
        CurrentPage,
        read.ok ? { ok: true, value: read.value.page } : read,
      ),
    };
  }

  land(held: HeldGrant, request: CurrentRequest, page: CurrentPage) {
    return landCurrentPage(this.receiver, held, request, page);
  }

  /** Reads a grant's walk to its end, calling `between` after each page landed. */
  async walk(
    sourceId: string,
    opts: { budget?: PageBudget; between?: (page: CurrentPage) => Promise<void> } = {},
  ): Promise<Walked> {
    const walked: Walked = { pages: [], written: 0, ended: 0, refused: [] };
    for (let i = 0; i < 500; i += 1) {
      const { held, request, answer } = await this.fetchPage(sourceId, opts.budget);
      if (!answer.ok) return { ...walked, refusal: answer.refusal };
      const landed = await this.land(held, request, answer.value);
      if (landed.status !== "landed") throw new Error(JSON.stringify(landed));
      walked.pages.push(answer.value);
      walked.written += landed.written;
      walked.ended += landed.ended;
      walked.refused.push(...landed.refused);
      if (landed.done) return walked;
      await opts.between?.(answer.value);
    }
    throw new Error("the walk does not end");
  }

  async controls(sourceId?: string) {
    const results = [];
    for (const { ref } of await this.grants(true)) {
      // An erasure told under one grant is taken note of in the others of its source.
      const held = (await this.grants(true)).find((g) => g.ref === ref);
      if (held === undefined || (sourceId ?? held.source_id) !== held.source_id) continue;
      const request = wire(ControlsRequest, controlsRequest(this.receiver, held));
      const read = await readControls(this.publisher, this.receiver.localInstanceId, request);
      if (read.ok) this.#heardOf(request, read.value);
      else this.#heardOf(request, read.refusal, 409);
      const answer = await this.answered(held, ControlsPage, read);
      // One the publisher has forgotten, or whose history it has no more, is told of nothing.
      if (!answer.ok) continue;
      const page = answer.value;
      results.push({ page, landed: await landControlsPage(this.receiver, held, request, page) });
    }
    return results;
  }

  /** Reads a grant's events to the last. */
  async events(sourceId: string): Promise<EventsPage[]> {
    const pages: EventsPage[] = [];
    for (let i = 0; i < 100; i += 1) {
      const held = await this.grant(sourceId);
      const request = this.#request("EventsRequest", {
        grant: held.grant_id,
        generation: held.generation,
        epoch: held.epoch,
        ...(held.event_version === null || held.event_ordinal === null
          ? {}
          : { after: { version: held.event_version, ordinal: held.event_ordinal } }),
      });
      const read = await readEvents(
        this.publisher,
        this.receiver.localInstanceId,
        request as never,
      );
      if (read.ok) this.#heardOf(request, read.value);
      else this.#heardOf(request, read.refusal, 409);
      const answer = await this.answered(held, EventsPage, read);
      if (!answer.ok) throw new Error(JSON.stringify(answer.refusal));
      const page = answer.value;
      const landed = await landEventsPage(this.receiver, held, request as never, page);
      if (landed.status !== "landed") throw new Error(JSON.stringify(landed));
      pages.push(page);
      if (!page.more) return pages;
    }
    throw new Error("the events do not end");
  }

  /** One round as the service makes it: checks, then what they left to do, controls first. */
  async round(): Promise<Due[]> {
    const { due } = await this.check();
    if (due.some((d) => d.controls)) await this.controls();
    const held = await this.grants();
    for (const { ref, walk, events } of due) {
      const grant = held.find((g) => g.ref === ref);
      if (grant === undefined) continue;
      if (walk) await this.walk(grant.source_id);
      if (events) await this.events(grant.source_id);
    }
    return due;
  }
}

/** What the receiver shows of a class at an instant, by record id, without the receipt and the deadline it adds. */
export async function shown(
  { sql }: Instance,
  cls: RecordClass,
  at: string,
): Promise<Map<string, Rec>> {
  const rows =
    cls === "observation"
      ? await sql<{ record: Rec }[]>`SELECT record FROM conditions.peer_readings(${at})`
      : await sql<{ record: Rec }[]>`
          SELECT record FROM conditions.peer_records(${at}) WHERE class = ${cls}`;
  return new Map(
    rows.map(({ record }) => {
      const { originChain: _receipt, ...origin } = record["provenance"] as Rec;
      const { expiresAt: _until, ...freshness } = record["freshness"] as Rec;
      const { validUntil: _valid, ...rest } = record;
      return [record["id"] as string, { ...rest, provenance: origin, freshness }];
    }),
  );
}

/**
 * What a selection should show, selected from the publisher's own tables with
 * PostGIS alone: none of the code under test is asked.
 */
export async function expected(
  { sql }: Instance,
  cls: RecordClass,
  sourceId: string,
  at: string,
  opts: { area?: [number, number, number, number]; kinds?: string[]; properties?: string[] } = {},
): Promise<Map<string, Rec>> {
  const [w, s, e, n] = opts.area ?? [-180, -90, 180, 90];
  const inArea = sql`ST_Intersects(r.geom, ST_MakeEnvelope(${w}, ${s}, ${e}, ${n}, 4326))`;
  const rows =
    cls === "observation"
      ? await sql<{ record: Rec }[]>`
          SELECT conditions.observation_record(r.template, r.reading) AS record
            FROM conditions.observation_latest r
           WHERE r.source_id = ${sourceId} AND ${inArea}
             AND r.property = ANY(${opts.properties ?? []}::text[])
             AND (r.expires_at IS NULL OR r.expires_at > ${at})
             AND r.effective_from <= ${at}::timestamptz + interval '60 seconds'`
      : await sql<{ record: Rec }[]>`
          SELECT r.record FROM conditions.${sql(cls)} r
           WHERE r.source_id = ${sourceId} AND ${inArea} AND r.tombstoned_at IS NULL
             AND (${opts.kinds === undefined} OR r.kind = ANY(${opts.kinds ?? []}::text[]))
             AND (r.expires_at IS NULL OR r.expires_at > ${at})`;
  return new Map(
    rows.map(({ record }) => {
      const { expiresAt: _until, ...freshness } = record["freshness"] as Rec;
      const { validUntil: _valid, ...rest } = record;
      return [record["id"] as string, { ...rest, freshness }];
    }),
  );
}
