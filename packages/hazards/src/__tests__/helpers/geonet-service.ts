import { readFileSync } from "node:fs";
import type { AnsweredRequest, ParseOutput } from "@openconditions/ingest-framework/importer";
import { parseGeonet, planGeonet } from "../../geonet/reader.js";
import { catalogFeed } from "./hazards-feed.js";

const read = (name: string) =>
  readFileSync(new URL(`../fixtures/geonet/${name}`, import.meta.url), "utf8");
const XML = read("event.xml");
const EVENT = /<event publicID=[\s\S]*?<\/event>/.exec(XML)![0];
/** The same without what its stations measured, most of its bytes, which nobody reads. */
const BARE = EVENT.replace(/<(pick|arrival|amplitude|stationMagnitude) [\s\S]*?<\/\1>/g, "");
const [HEADER = ""] = read("catalogue.txt").split("\n");
const ROWS = (JSON.parse(read("history.geojson")) as { features: Row[] }).features;
const CAPTURED = "2026p837394";

interface Row {
  geometry: unknown;
  properties: Record<string, unknown>;
}

/** An earthquake as GeoNet has it at one moment. */
export interface Quake {
  id: string;
  /** Its origin, to the microsecond. */
  time: string;
  /** When GeoNet last touched any part of it, to the microsecond. */
  clock: string;
  magnitude: number;
  /** As the list names it, whose own types QuakeML has as another event. Undefined until classified. */
  type?: string | undefined;
  quality?: string;
  locality?: string;
  /** When GeoNet last touched something of it that none of its answers shows. */
  touched?: string;
  /** What the catalogue's list still says of it while it lags behind. */
  listedAs?: Partial<Quake>;
  /** Whether the catalogue has it. Default yes. */
  listed?: boolean;
  /** Whether the API has it. Default yes. */
  detailed?: boolean;
}

/** Types of the list that QuakeML does not have. */
const LISTED_ONLY = new Set(["outside of network interest", "volcano-tectonic"]);

const micros = (at: number) => new Date(at).toISOString().replace("Z", "000Z");
const collection = (features: unknown[]) =>
  Buffer.from(JSON.stringify({ type: "FeatureCollection", features }));

/** `count` earthquakes one after another over the 71 hours before `at`, the last one the newest. */
export function quakesBefore(at: string, count: number): Quake[] {
  const step = (71 * 3600_000) / count;
  return Array.from({ length: count }, (_, i) => {
    const time = Date.parse(at) - (count - i) * step;
    return {
      id: `2026p${String(100_000 + i)}`,
      time: micros(time),
      clock: micros(time + 180_000),
      magnitude: 1 + (i % 20) / 10,
      type: "earthquake",
    };
  });
}

/** GeoNet's four answers about the earthquakes it has, each in the form of the captures. */
export class GeonetService {
  readonly quakes: Map<string, Quake>;

  constructor(quakes: readonly Quake[]) {
    this.quakes = new Map(quakes.map((quake) => [quake.id, quake]));
  }

  /** Revises an earthquake, or adds one. */
  set(id: string, over: Partial<Quake>): void {
    this.quakes.set(id, { ...this.quakes.get(id), ...over, id } as Quake);
  }

  #row({ id, time, clock, magnitude, quality = "best", locality }: Quake, dated?: number) {
    const { modificationTime: _, ...properties } = ROWS[dated ?? 0]!.properties;
    const now = dated === undefined || dated === 0;
    return {
      ...ROWS[dated ?? 0]!,
      properties: {
        ...properties,
        publicID: id,
        time: `${time.slice(0, 23)}Z`,
        quality: now ? quality : properties["quality"],
        ...(now ? { magnitude } : {}),
        ...(now && locality ? { locality } : {}),
        ...(dated === undefined
          ? {}
          : { modificationTime: new Date(Date.parse(clock) - dated * 1000).toISOString() }),
      },
    };
  }

  #line({ id, time, magnitude, type = "" }: Quake): string {
    const tenth = magnitude.toFixed(1);
    return `${id}|${time.slice(0, 19)}|-38.027|176.992|4.0|GNS|GNS|GNS|${id}|MLv|${tenth}|GNS|5 km south of Whakatane|${type}`;
  }

  #event({ id, time, clock, magnitude, type }: Quake): string {
    return BARE.replaceAll(CAPTURED, id)
      .replace("2026-11-06T20:03:41.541356Z", time)
      .replace("2.1407037605271118", String(magnitude))
      .replace(
        "<type>earthquake</type>",
        type === undefined ? "" : `<type>${LISTED_ONLY.has(type) ? "other event" : type}</type>`,
      )
      .replace(/<creationTime>[^<]*/g, `<creationTime>${clock}`)
      .replace(/(<scs:modificationTime[^>]*>)[^<]*/g, `$1${clock}`);
  }

  /** Its answer at the instant `now`, of what has happened until then. */
  answer(
    operation: string,
    args: Readonly<Record<string, string | number>>,
    now: string,
  ): Pick<AnsweredRequest, "status" | "body"> {
    const quake = this.quakes.get(String(args["item"]));
    const at = (key: string) => Date.parse(String(args[key]));
    const all = [...this.quakes.values()].filter((q) => Date.parse(q.time) <= Date.parse(now));
    switch (operation) {
      case "recent": {
        const newest = all
          .filter((q) => q.detailed !== false && q.quality !== "deleted")
          .sort((a, b) => (a.time < b.time ? 1 : -1));
        return { status: 200, body: collection(newest.slice(0, 100).map((q) => this.#row(q))) };
      }
      case "window": {
        const lines = all
          .filter(
            (q) =>
              q.listed !== false &&
              Date.parse(q.time) >= at("start") &&
              !(Date.parse(q.touched ?? q.clock) < at("updated")),
          )
          .map((q) => this.#line({ ...q, ...q.listedAs }));
        if (lines.length === 0) return { status: 204 };
        return { status: 200, body: Buffer.from([HEADER, ...lines, ""].join("\n")) };
      }
      case "solution":
        if (quake === undefined || quake.listed === false) return { status: 204 };
        return { status: 200, body: Buffer.from(XML.replace(EVENT, this.#event(quake))) };
      default:
        if (quake === undefined || quake.detailed === false) return { status: 204 };
        return {
          status: 200,
          body: collection(
            operation === "detail"
              ? [this.#row(quake)]
              : ROWS.map((_, age) => this.#row(quake, age)),
          ),
        };
    }
  }
}

/** What one poll asked, what it cost its publisher and what came of it. */
export interface Polled {
  out: ParseOutput;
  /** The requests by operation. */
  asked: Record<string, number>;
  /** The events whose detail it asked for, in that order. */
  items: string[];
  requests: number;
  bytes: number;
  /** When each record in force after it expires, by GeoNet's id. */
  inForce: Map<string, string>;
  asOf: string;
  /** What it says that it leaves out. */
  lacks: string | undefined;
}

/** One poll of `service` at `at`, on top of `before`. */
export function pollGeonet(service: GeonetService, at: string, before?: Polled): Polled {
  const feed = catalogFeed("nz-geonet-quakes");
  const inForce = new Map(
    [...(before?.inForce ?? [])].filter(([, until]) => Date.parse(until) > Date.parse(at)),
  );
  const ctx = {
    fetchedAt: at,
    reference: {},
    retained: [...inForce.keys()],
    ...(before ? { state: { ...before.out.state!, asOf: before.asOf } } : {}),
  };
  const answers: AnsweredRequest[] = [];
  let round: AnsweredRequest[] = [];
  let progress: unknown;
  let lacks: string | undefined;
  for (;;) {
    const step = planGeonet(feed, round, { ...ctx, progress });
    if ("finish" in step) lacks = step.lacks;
    if (!("operations" in step)) break;
    // As the host carries it from one round to the next.
    progress = structuredClone(step.progress);
    round = step.operations.map(({ operation, arguments: args }) => ({
      operation,
      arguments: args,
      fetchedAt: at,
      ...service.answer(operation, args, at),
    }));
    answers.push(...round);
  }
  const out = parseGeonet(feed, {}, { ...ctx, answers });
  for (const { provenance, freshness } of out.situations) {
    const { recordId } = provenance as { recordId: string };
    inForce.set(recordId, (freshness as { expiresAt: string }).expiresAt);
  }
  for (const id of out.ended ?? []) inForce.delete(id);
  const asked: Record<string, number> = {};
  for (const { operation } of answers) asked[operation] = (asked[operation] ?? 0) + 1;
  return {
    out,
    asked,
    items: answers.flatMap((a) => (a.operation === "detail" ? [String(a.arguments["item"])] : [])),
    requests: answers.length,
    bytes: answers.reduce((sum, { body: b }) => sum + (b?.length ?? 0), 0),
    inForce,
    asOf: at,
    lacks,
  };
}
