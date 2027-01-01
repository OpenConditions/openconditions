/**
 * What a random publisher reports: situations, sites, readings and offers that
 * begin, change, move, turn into another kind, are renewed, end and are
 * erased, as drafts that a poll of either instance states. Test-only.
 */
import { observationId } from "@openconditions/model";
import {
  ensureObservationPartitions,
  retentionClasses,
  syncEventPublication,
} from "@openconditions/storage";
import type postgres from "postgres";
import { situationDraft } from "./ndw-fixtures.js";
import {
  EVENTS,
  FLOW,
  poll,
  publishCatalogue,
  registry,
  type Service,
} from "./service-fixtures.integration.js";

type Rec = Record<string, unknown>;

export { EVENTS, FLOW };
export const PARKING = "de-parking";
export const SOURCES = [EVENTS, FLOW, PARKING] as const;
export type SourceName = (typeof SOURCES)[number];
/** What the receiver asks for of the situations. */
export const AREA = [4.7, 52.2, 5.1, 52.5] as const;
export const KIND = "incident";

/** What the receiver is configured to read of the publisher. */
export const RECEIVE = [
  { source: EVENTS, coverage: { situation: "events" }, kinds: [KIND], area: [...AREA] },
  {
    source: FLOW,
    coverage: { feature: "events", observation: "current" },
    properties: ["traffic.speed"],
  },
  {
    source: PARKING,
    coverage: { offer: "current", observation: "current" },
    properties: ["parking.available"],
  },
];

/** Numbers from a seed, the same for the same seed. */
export class Random {
  #state: number;
  constructor(seed: number) {
    this.#state = seed >>> 0;
  }
  next(): number {
    this.#state = (this.#state + 0x6d2b79f5) >>> 0;
    let t = this.#state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  chance(p: number): boolean {
    return this.next() < p;
  }
  int(from: number, to: number): number {
    return from + Math.floor(this.next() * (to - from + 1));
  }
  pick<T>(from: readonly T[]): T {
    return from[this.int(0, from.length - 1)] as T;
  }
  /** One of the named things, by weight. */
  weighted<T extends string>(weights: Readonly<Record<T, number>>): T {
    const entries = Object.entries(weights) as [T, number][];
    let left = this.next() * entries.reduce((sum, [, weight]) => sum + weight, 0);
    for (const [name, weight] of entries) {
      left -= weight;
      if (left < 0) return name;
    }
    return (entries.at(-1) as [T, number])[0];
  }
}

interface Situation {
  place: [number, number];
  kind: "incident" | "roadworks";
  text: number;
  expiresAt?: string;
}

const location = (coordinates: [number, number]) => ({
  geometry: { type: "Point", coordinates },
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
  attribution: {
    provider: "Test publisher",
    license: "CC0-1.0",
    rights: {
      source_redistribution: "yes",
      derived_redistribution: "yes",
      commercial_use: "yes",
      attribution_required: "no",
      retention: "yes",
      evidence_origin: "test",
      evidence_version: "1",
      reviewed_at: "2026-09-11T00:00:00Z",
    },
  },
  privacy: { class: "authoritative" },
});
const reading = (source: string, local: string, over: Rec, at: string): Rec => {
  const draft = {
    class: "observation",
    kind: "observation",
    subject: { kind: "feature", featureId: `oc:feature:${source}:${local}` },
    aggregation: "instantaneous",
    temporality: "live",
    phenomenonTime: { instant: at },
    provenance: provenance(source, local),
    freshness: { fetchedAt: at },
    ...over,
  };
  return { id: observationId(source, draft as never), ...draft };
};

export class World {
  readonly situations = new Map<string, Situation>();
  /** Sites with their speed, and when it was measured. */
  readonly sites = new Map<string, { place: [number, number]; speed: number; at: string }>();
  /** Car parks with their free spaces, since when, and their price. */
  readonly parks = new Map<string, { free: number; since: string; price: number }>();
  /** The names of all that was erased, which stand in everything that was said of them. */
  readonly erased = new Set<string>();
  #named = 0;

  constructor(readonly random: Random) {}

  #name(prefix: string): string {
    this.#named += 1;
    return `${prefix}${this.#named}-${Math.floor(this.random.next() * 0xffffff).toString(16)}`;
  }
  #place(inside: boolean): [number, number] {
    const { random } = this;
    const at = inside ? [4.72 + random.next() * 0.36, 52.22 + random.next() * 0.26] : [6, 51];
    return at.map((x) => Math.round(x * 1e5) / 1e5) as [number, number];
  }
  #until(now: string): { expiresAt?: string } {
    if (!this.random.chance(0.4)) return {};
    const seconds = this.random.int(300, 9000);
    return { expiresAt: new Date(Date.parse(now) + seconds * 1000).toISOString() };
  }

  /** Changes one thing of a source, and says what. */
  change(source: SourceName, now: string): string {
    const { random } = this;
    if (source === EVENTS) {
      const local =
        this.situations.size === 0 ? undefined : random.pick([...this.situations.keys()]);
      const held = local === undefined ? undefined : this.situations.get(local);
      const what =
        held === undefined
          ? "begins"
          : random.weighted({
              begins: 30,
              changes: 15,
              moves: 15,
              turns: 10,
              renews: 15,
              ends: 15,
            });
      if (what === "begins" || held === undefined || local === undefined) {
        const name = this.#name("s");
        this.situations.set(name, {
          place: this.#place(random.chance(0.75)),
          kind: random.chance(0.8) ? "incident" : "roadworks",
          text: 1,
          ...this.#until(now),
        });
        return `${name} begins`;
      }
      if (what === "changes") held.text += 1;
      else if (what === "moves") held.place = this.#place(random.chance(0.5));
      else if (what === "turns") held.kind = held.kind === "incident" ? "roadworks" : "incident";
      else if (what === "ends") this.situations.delete(local);
      else {
        delete held.expiresAt;
        Object.assign(held, this.#until(now));
      }
      return `${local} ${what}`;
    }
    const held = source === FLOW ? this.sites : this.parks;
    const local = held.size === 0 ? undefined : random.pick([...held.keys()]);
    if (local === undefined || random.chance(0.25)) {
      const name = this.#name(source === FLOW ? "f" : "p");
      if (source === FLOW) {
        this.sites.set(name, { place: this.#place(true), speed: random.int(5, 130), at: now });
      } else {
        this.parks.set(name, { free: random.int(0, 500), since: now, price: random.int(1, 9) });
      }
      return `${name} begins`;
    }
    if (random.chance(0.15)) {
      held.delete(local);
      return `${local} ends`;
    }
    const site = this.sites.get(local);
    const park = this.parks.get(local);
    if (site) Object.assign(site, { speed: random.int(5, 130), at: now });
    if (park && random.chance(0.7)) Object.assign(park, { free: random.int(0, 500), since: now });
    else if (park) park.price = random.int(1, 9);
    return `${local} changes`;
  }

  /** Takes something the source reported for good, to be erased; undefined when there is nothing. */
  condemn(
    source: typeof EVENTS | typeof FLOW,
  ): { class: "situation" | "feature"; id: string } | undefined {
    const held = source === EVENTS ? this.situations : this.sites;
    if (held.size === 0) return undefined;
    const local = this.random.pick([...held.keys()]);
    held.delete(local);
    this.erased.add(local);
    const cls = source === EVENTS ? "situation" : "feature";
    return { class: cls, id: `oc:${cls}:${source}:${local}` };
  }

  /** The names of all a source reports now. */
  names(source: SourceName): string[] {
    const held = source === EVENTS ? this.situations : source === FLOW ? this.sites : this.parks;
    return [...held.keys()];
  }

  /** What a poll of a source says now. */
  drafts(
    source: SourceName,
    at: string,
  ): { situations?: Rec[]; features?: Rec[]; observations?: Rec[]; offers?: Rec[] } {
    if (source === EVENTS) {
      return {
        situations: [...this.situations].map(([local, { place, kind, text, expiresAt }]) => ({
          ...situationDraft(local, { kind, headline: `${local} says ${text}` }),
          location: location(place),
          freshness: { fetchedAt: at, ...(expiresAt === undefined ? {} : { expiresAt }) },
        })),
      };
    }
    if (source === FLOW) {
      return {
        features: [...this.sites].map(([local, { place }]) => ({
          id: `oc:feature:${FLOW}:${local}`,
          class: "feature",
          kind: "measurement_site",
          type: "traffic",
          temporality: "static",
          lifecycle: "operational",
          details: { kind: "measurement_site", v: 1, measuredProperties: ["traffic.speed"] },
          location: location(place),
          provenance: provenance(FLOW, local),
          freshness: { fetchedAt: at },
        })),
        observations: [...this.sites].map(([local, site]) =>
          reading(
            FLOW,
            local,
            {
              property: "traffic.speed",
              result: { type: "quantity", value: site.speed, unit: "km/h" },
              location: location(site.place),
            },
            site.at,
          ),
        ),
      };
    }
    return {
      offers: [...this.parks].map(([local, { price }]) => ({
        id: `oc:offer:${PARKING}:${local}`,
        class: "offer",
        kind: "parking_rate",
        temporality: "static",
        subject: { class: "feature", id: `oc:feature:${PARKING}:${local}` },
        currency: "EUR",
        elements: [
          {
            components: [
              { type: "parking_time", price: { amount: `${price}.00`, currency: "EUR" } },
            ],
          },
        ],
        validity: { status: "active" },
        location: location([8.4, 49]),
        provenance: provenance(PARKING, local),
        freshness: { fetchedAt: at },
      })),
      observations: [...this.parks].map(([local, { free, since }]) =>
        reading(
          PARKING,
          local,
          {
            property: "parking.available",
            result: { type: "count", value: free },
            location: location([8.4, 49]),
          },
          since,
        ),
      ),
    };
  }

  /** One accepted poll of a source by an instance, of all there is. */
  poll(instance: Service, source: SourceName, at: string): Promise<void> {
    return poll(instance, source, at, this.drafts(source, at), { statesComplete: true });
  }
}

/** The catalogue both instances have, and whose events each journals. */
export async function catalogue(instance: Service): Promise<void> {
  await ensureObservationPartitions(instance.sql, {
    classes: retentionClasses(registry),
    now: new Date(),
  });
  await publishCatalogue(
    instance,
    { [PARKING]: { domain: "parking", product: "parking", country: "DE" } },
    [PARKING],
  );
  await syncEventPublication(instance.sql, [
    { recordClass: "situation", sourceId: EVENTS },
    { recordClass: "feature", sourceId: FLOW },
  ]);
}

/** In which tables of an instance any of the names still stands, in whatever column. */
export async function tablesNaming(sql: postgres.Sql, names: readonly string[]): Promise<string[]> {
  if (names.length === 0) return [];
  const tables = await sql<{ name: string }[]>`
    SELECT c.relname AS name FROM pg_class c
     WHERE c.relnamespace = 'conditions'::regnamespace AND c.relkind = 'r'`;
  const rows = await sql.unsafe<{ name: string; row: string }[]>(
    tables
      .map(
        ({ name }) =>
          `SELECT '${name}' AS name, left(t::text, 300) AS row FROM conditions."${name}" t WHERE t::text ~ $1`,
      )
      .join(" UNION ALL "),
    [names.join("|")],
  );
  return rows.map(({ name, row }) => `${name}: ${row}`);
}
