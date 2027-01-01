/**
 * A subscriber written from docs/federation-protocol.md alone. It imports
 * nothing of this repository, so that a rule the document leaves out, or the
 * implementation keeps to itself, shows as a difference from the vectors.
 * It keeps everything in memory and trusts that signatures were checked.
 */
// biome-ignore-all lint/suspicious/noExplicitAny: the messages are read as JSON, as any client would.
import { createHash } from "node:crypto";

export type Json = Record<string, any>;
interface At {
  version: number;
  ordinal: number;
}

const PROTOCOL = "0.4";
const WEEK_MS = 7 * 86_400_000;
const CLASSES = ["feature", "situation", "observation", "offer"];
const JOURNAL = ["feature", "situation", "offer"];
const USES = ["display", "alerts", "routing"];
/** The reasons after which nothing received under a grant is kept. */
const DELETES = ["withdrawn", "unknown"];

interface Held {
  version: number;
  record: Json;
  /** This grant's own limit in ms, or Infinity. A renewal changes only freshness. */
  deadline: number;
  renewed?: number;
}

interface Shown {
  source: string;
  class: string;
  id: string;
  says: unknown;
  until: string;
}

interface Limits {
  readings: number;
  offers: number;
  records: number;
}

interface Walk {
  limits?: Limits;
  gone?: { version: number; places: Set<string> };
  id: string;
  page: number;
  next?: string;
  baseVersion: number | null;
  startVersion?: number;
  /** The class and position read to; -1 before the first class. */
  cls: number;
  through: number;
}

interface Grant {
  selection: Json;
  grant: string;
  generation: number;
  epoch: string;
  projection: string;
  rightsDigest: string;
  uses: string[];
  /** Recheck retained history on reactivation. Only a final page ends a known backlog. */
  controls: "check" | "drain" | "clear";
  baseline: number;
  controlRevision: number;
  until: number;
  state: "pending" | "current" | "ended";
  reason?: string;
  base?: string;
  baseVersion: number | null;
  walk?: Walk;
  records: Map<string, Held>;
  missing: { class: string; at: number }[];
  ended: Map<string, number>;
  /** Instants in ms; null when the source is never polled, undefined before any was heard. */
  evidence?: Limits | null;
  /** Highest version seen on a page or push, even if a walk finished behind it. */
  received?: number;
  events: { at: At; place: string; operation: string; id: string; record?: Json }[];
  gaps: Json[];
  eventsTo?: At;
  controlsTo?: At;
}

export class ProtocolError extends Error {}
const must = (holds: boolean, what: string) => {
  if (!holds) throw new ProtocolError(what);
};

const key = (cls: string, at: number) => `${cls} ${at}`;
const ms = (instant: string) => Date.parse(instant);
const later = (a: At, b: At) =>
  a.version > b.version || (a.version === b.version && a.ordinal > b.ordinal);
const same = (a?: At | null, b?: At | null) =>
  a?.version === b?.version && a?.ordinal === b?.ordinal;

/** Sorts the keys of every object. */
const sorted = (value: any): any =>
  Array.isArray(value)
    ? value.map(sorted)
    : value !== null && typeof value === "object"
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((name) => [name, sorted(value[name])]),
        )
      : value;

export function selectionName(selection: Json): string {
  const plain = { ...selection };
  for (const list of ["kinds", "properties"]) {
    if (plain[list]) plain[list] = [...new Set(plain[list])].sort();
  }
  if (plain["uses"]) plain["uses"] = USES.filter((use) => plain["uses"].includes(use));
  return createHash("sha256")
    .update(JSON.stringify(sorted(plain)))
    .digest("hex")
    .slice(0, 32);
}

/** What is stored of a record: never who reported it. */
function kept(record: Json): Json {
  const { reporter: _reporter, ...provenance } = record["provenance"];
  return { ...record, provenance };
}

const limit = (instant?: string | null) => (instant == null ? Infinity : ms(instant));
const deadlineOf = (record: Json, expiresAt: string | null | undefined) =>
  Math.min(limit(expiresAt), limit(record["validUntil"]));

/** Everything except the one field a renewal may replace. */
function bodyOf(record: Json) {
  const { expiresAt: _expiresAt, ...freshness } = record["freshness"];
  return JSON.stringify(sorted({ ...record, freshness }));
}

function resetOf(page: Json) {
  const gap = page["gap"];
  if (gap === undefined) return;
  const classes = gap?.classes === undefined ? JOURNAL : gap.classes;
  const priority = page["priorityRestricted"];
  const cursor = page["highWaterMark"];
  if (
    gap?.reset !== true ||
    !["restricted", "oversize", "unproven"].includes(gap.reason) ||
    !/^[0-9a-f]{64}$/.test(gap.scope) ||
    !Array.isArray(classes) ||
    !classes.length ||
    !classes.every((cls) => JOURNAL.includes(cls)) ||
    (priority !== undefined && typeof priority !== "boolean") ||
    !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(page["epoch"]) ||
    typeof cursor !== "string" ||
    !/^[1-9]\d{0,19}\.(0|[1-9]\d{0,15})$/.test(cursor)
  )
    throw new ProtocolError("invalid webhook reset");
  const [transaction, sequence] = cursor.split(".");
  const tx = BigInt(transaction!);
  const seq = Number(sequence);
  must(tx < 2n ** 64n && Number.isSafeInteger(seq), "invalid reset cursor");
  const channel = JSON.stringify([gap.scope, !!priority, [...new Set(classes)].sort()]);
  return { channel, classes, tx, seq };
}

export class Subscriber {
  readonly grants = new Map<string, Grant>();
  history: { epoch: string; startedAt: string } | undefined;
  /** IDs that were erased, which are never taken again. */
  readonly #erased = new Set<string>();
  /** Positions stay erased through a full read, even when the ID was unknown. */
  readonly #erasedPlaces = new Set<string>();
  /** Local request metadata. A page sent before an erasure cannot land even after repair. */
  readonly #issued = new WeakMap<Json, { baseline: number; controls: number }>();
  readonly #resets = new Map<string, { tx: bigint; seq: number }>();
  readonly #switching = new Map<string, string[]>();

  constructor(
    readonly self: string,
    readonly publisher: string,
    readonly selections: readonly Json[],
    readonly newWalk: () => string,
  ) {}

  // What to send.

  #message(type: string, rest: Json): Json {
    return { type, protocol: PROTOCOL, origin: this.publisher, audience: this.self, ...rest };
  }
  products = () => this.#message("ProductsRequest", {});
  askForGrants = (selections = this.selections) => this.#message("GrantsRequest", { selections });

  #request(g: Grant, type: string, rest: Json): Json {
    const request = this.#message(type, { grant: g.grant, epoch: g.epoch, ...rest });
    this.#issued.set(request, { baseline: g.baseline, controls: g.controlRevision });
    return request;
  }

  #canLand(g: Grant, request: Json) {
    const sent = this.#issued.get(request);
    return (
      g.controls === "clear" && sent?.baseline === g.baseline && sent.controls === g.controlRevision
    );
  }

  #complete(g: Grant): boolean {
    return (
      g.missing.length === 0 && g.walk === undefined && (g.received ?? 0) <= (g.baseVersion ?? 0)
    );
  }

  /** During an explicit switch, none of the new origin is visible until all selections agree. */
  beginHandover(source: string, selections = this.selections): void {
    this.#switching.set(
      source,
      selections.filter((s) => s["source"] === source).map(selectionName),
    );
  }

  #settle(source: string, now: string) {
    const required = this.#switching.get(source);
    if (
      required?.length &&
      required.every((name) => {
        const g = this.grants.get(name);
        return (
          g?.state === "current" && g.controls === "clear" && g.until > ms(now) && this.#complete(g)
        );
      })
    )
      this.#switching.delete(source);
  }

  check(): Json {
    const checks = [...this.grants.values()].map((g) => ({
      grant: g.grant,
      generation: g.generation,
      epoch: g.epoch,
      // A record that is missing is never said to be unchanged.
      ...(g.base !== undefined && this.#complete(g) ? { base: g.base } : {}),
      ...(g.controlsTo ? { controls: g.controlsTo } : {}),
      ...(g.eventsTo ? { events: g.eventsTo } : {}),
    }));
    return this.#message("ChecksRequest", { checks });
  }

  page(source: string | Json): Json {
    const g = this.#of(source);
    must(g.controls === "clear", "read controls before current records");
    g.walk ??= {
      id: this.newWalk(),
      page: 1,
      baseVersion: g.base === undefined ? null : g.baseVersion,
      cls: -1,
      through: 0,
    };
    return this.#request(g, "CurrentRequest", {
      generation: g.generation,
      walk: g.walk.id,
      page: g.walk.page,
      ...(g.walk.page === 1 && g.base !== undefined ? { base: g.base } : {}),
      ...(g.walk.page > 1 ? { next: g.walk.next } : {}),
      ...(g.missing.length > 0 ? { bodies: g.missing.slice(0, 200) } : {}),
    });
  }

  askForEvents(source: string | Json): Json {
    const g = this.#of(source);
    must(g.controls === "clear", "read controls before events");
    return this.#request(g, "EventsRequest", {
      generation: g.generation,
      ...(g.eventsTo ? { after: g.eventsTo } : {}),
    });
  }

  askForErasures(source: string | Json): Json {
    const g = this.#of(source);
    return this.#request(g, "ControlsRequest", {
      ...(g.controlsTo ? { after: g.controlsTo } : {}),
    });
  }

  // What to make of an answer.

  /** Pass the original request object so its local revision is available at receipt. */
  take(request: Json, answer: Json, now: string): void {
    if (answer["type"] === "CurrentPage") {
      for (const interval of answer["intervals"]) {
        const used = new Set<number>();
        const state = (at: number) => {
          must(at > interval.after && at <= interval.through, "a position outside its stretch");
          must(!used.has(at), "two statements at one position");
          used.add(at);
        };
        for (const item of interval.items) state(item.at);
        for (const at of interval.ends ?? []) state(at);
        for (const renewal of interval.renewals ?? []) for (const at of renewal.at) state(at);
      }
      const asked = new Set(
        ((request["bodies"] ?? []) as Json[]).map((p) => key(p["class"], p["at"])),
      );
      for (const body of answer["bodies"] ?? []) {
        must(body.version <= answer["version"], "a named record newer than its page");
        must(asked.delete(key(body.class, body.at)), "a repeated or unrequested record");
      }
      for (const p of answer["gone"] ?? []) {
        must(asked.delete(key(p.class, p.at)), "a repeated or unrequested absence");
      }
    }
    must(answer["protocol"] === PROTOCOL, "another protocol version");
    must(
      answer["origin"] === this.publisher && answer["audience"] === this.self,
      "a message between two other instances",
    );
    if (answer["type"] === "ChecksAnswer") {
      const expected = new Set(request["checks"].map((item: Json) => item["grant"]));
      for (const result of answer["results"])
        must(expected.delete(result.grant), "unexpected check");
      must(expected.size === 0, "missing check");
    }
    if (answer["type"] === "GrantsAnswer") {
      must(answer["results"].length === request["selections"].length, "incomplete grant answer");
      const ids = new Map<string, string>();
      for (const [i, selection] of request["selections"].entries()) {
        const terms = answer["results"][i].granted;
        if (!terms) continue;
        const name = selectionName(selection);
        const uses = USES.filter((use) => (selection.uses ?? ["display"]).includes(use));
        must(terms.selection === name && terms.source === selection.source, "another grant");
        must(
          !ids.has(terms.grant) || ids.get(terms.grant) === name,
          "one grant for two selections",
        );
        ids.set(terms.grant, name);
        must(JSON.stringify(terms.uses) === JSON.stringify(uses), "another use");
        must(terms.generation > (terms.withdrawnThrough ?? 0), "a withdrawn grant");
        must(ms(terms.expiresAt) > ms(now), "a grant that has run out");
      }
    }
    this.#heed(answer["history"]);
    switch (answer["type"]) {
      case "ProductsPage":
        return;
      case "GrantsAnswer":
        this.#granted(request["selections"], answer, now);
        return;
      case "ChecksAnswer":
        this.#checked(request, answer, now);
        return;
      case "CurrentPage":
        this.#read(request, answer, now);
        return;
      case "EventsPage":
        this.#happened(request, answer, now);
        return;
      case "ControlsPage":
        this.#erase(request, answer);
        return;
      case "GrantRefusal": {
        const g = this.#byId(answer["grant"]);
        if (g) this.#standing(g, answer["status"], answer["reason"]);
        return;
      }
      default:
        throw new ProtocolError(`unknown message ${answer["type"]}`);
    }
  }

  #heed(history: { epoch: string; startedAt: string }): void {
    const known = this.history;
    if (known !== undefined && known.epoch !== history.epoch) {
      must(ms(history.startedAt) > ms(known.startedAt), "an installation that was replaced");
      // Nobody can tell any more what was erased of it, so nothing of it stays.
      for (const g of this.grants.values()) this.#discard(g, "epoch");
      this.#resets.clear();
    }
    this.history = { epoch: history.epoch, startedAt: history.startedAt };
  }

  #discard(g: Grant, reason: string): void {
    this.#void(g);
    g.state = "ended";
    g.reason = reason;
    this.#forgetHistory(g);
    g.ended.clear();
    if (reason !== "withdrawn") {
      g.controlRevision++;
      delete g.controlsTo;
      g.controls = "clear";
    }
  }

  #forgetHistory(g: Grant): void {
    g.events = [];
    g.gaps = [];
    delete g.eventsTo;
  }

  /** Voids what was read as the present; events and the positions read to stay. */
  #void(g: Grant): void {
    g.baseline++;
    g.state = "pending";
    g.records.clear();
    g.missing = [];
    g.baseVersion = null;
    delete g.base;
    delete g.walk;
    delete g.evidence;
    delete g.received;
  }

  #granted(selections: Json[], answer: Json, now: string): void {
    for (const source of this.#switching.keys()) this.beginHandover(source, selections);
    const wanted = new Set<string>();
    for (const [i, selection] of selections.entries()) {
      const result = answer["results"][i];
      const granted = result?.granted;
      const name = selectionName(selection);
      const g = this.grants.get(name);
      if (g && g.generation <= (granted ?? result)?.withdrawnThrough) this.#discard(g, "withdrawn");
      if (granted === undefined) continue;
      wanted.add(name);
      const terms = {
        grant: granted.grant,
        generation: granted.generation,
        epoch: granted.epoch,
        rightsDigest: granted.rights.digest,
        projection: granted.projection,
        uses: granted.uses,
        until: Math.min(ms(granted.expiresAt), ms(now) + WEEK_MS),
      };
      if (g === undefined) {
        this.grants.set(name, {
          selection,
          ...terms,
          controls: "clear",
          baseline: 1,
          controlRevision: 0,
          state: "pending",
          baseVersion: null,
          records: new Map(),
          missing: [],
          ended: new Map(),
          events: [],
          gaps: [],
        });
        continue;
      }
      if (g.epoch !== terms.epoch || g.grant !== terms.grant) this.#discard(g, "epoch");
      const replay = g.rightsDigest !== terms.rightsDigest || g.projection !== terms.projection;
      if (
        replay ||
        g.state === "ended" ||
        g.generation !== terms.generation ||
        g.until <= ms(now)
      ) {
        g.controlRevision++;
        if (replay) this.#forgetHistory(g);
        if (g.controls !== "drain") g.controls = g.eventsTo || g.events.length ? "check" : "clear";
        this.#void(g);
        delete g.reason;
      }
      Object.assign(g, terms);
    }
    for (const [name, g] of this.grants) if (!wanted.has(name)) this.#end(g, "released");
  }

  #end(g: Grant, reason: string): void {
    if (DELETES.includes(reason)) {
      this.#discard(g, reason);
      return;
    }
    if (g.state === "ended") return;
    this.#void(g);
    g.state = "ended";
    g.reason = reason;
  }

  #standing(g: Grant, status: string, reason: string): void {
    if (status === "ended") this.#end(g, reason);
    else if (status === "stale" && reason === "epoch") this.#discard(g, "epoch");
    else if (g.state === "ended") return;
    else if (status === "stale" || status === "pending") this.#void(g);
    else if (status === "invalid") {
      delete g.base;
      delete g.walk;
      g.baseVersion = null;
    }
  }

  #checked(request: Json, answer: Json, now: string): void {
    for (const result of answer["results"] as Json[]) {
      const g = this.#byId(result["grant"]);
      if (g === undefined) continue;
      const asked = request["checks"].find((item: Json) => item["grant"] === g.grant);
      if (g.epoch !== asked.epoch) continue;
      // Erasures follow the source across a release, even if the check was already in flight.
      if (result["controls"]) {
        g.controls = "drain";
        g.controlRevision++;
      }
      if (g.generation !== asked.generation) continue;
      if (result["status"] !== "unchanged" && result["status"] !== "changed") {
        this.#standing(g, result["status"], result["reason"]);
        continue;
      }
      if (g.state === "ended" || g.until <= ms(now)) continue;
      if (g.controls === "check") g.controls = "clear";
      if (g.controls === "drain" || result["status"] === "changed" || !this.#complete(g)) {
        this.#hear(g, result["evidence"], false);
        continue;
      }
      if (g.baseVersion === null || g.base !== asked.base) continue;
      if (result["base"] !== undefined && result["version"] > g.baseVersion) {
        g.base = result["base"];
        g.baseVersion = result["version"];
      }
      this.#hear(g, result["evidence"], true);
    }
  }

  /** What covers everything held takes the place of what was known; anything else only ends it sooner. */
  #hear(g: Grant, evidence: Json | null | undefined, covers: boolean): void {
    if (evidence === undefined) return;
    if (evidence === null) {
      if (covers) g.evidence = null;
      return;
    }
    const said = {
      readings: ms(evidence["readingsUntil"]),
      offers: ms(evidence["offersUntil"]),
      records: ms(evidence["recordsUntil"]),
    };
    const capped = (old: Limits): Limits => ({
      readings: Math.min(old.readings, said.readings),
      offers: Math.min(old.offers, said.offers),
      records: Math.min(old.records, said.records),
    });
    if (g.walk) g.walk.limits = capped(g.walk.limits ?? said);
    if (covers) g.evidence = g.walk?.limits ?? said;
    else if (g.evidence) g.evidence = capped(g.evidence);
  }

  #read(request: Json, page: Json, now: string): void {
    const g = this.#byId(request["grant"]);
    const walk = g?.walk;
    if (g === undefined || walk === undefined || g.state === "ended" || g.until <= ms(now)) return;
    if (!this.#canLand(g, request)) return;
    for (const field of ["grant", "generation", "epoch", "walk", "page"]) {
      must(page[field] === request[field], `the page answers for another ${field}`);
    }
    if (walk.id !== page["walk"] || walk.page !== page["page"]) return;
    const classes = CLASSES.filter((cls) => g.selection["coverage"][cls] !== undefined);
    const { version, startVersion, intervals, done, next } = page as Json;
    must(page["source"] === g.selection["source"], "another source");
    must(page["baseVersion"] === walk.baseVersion, "another base");
    must(walk.startVersion === undefined || walk.startVersion === startVersion, "another start");
    must(
      startVersion >= (walk.baseVersion ?? 0) && startVersion <= version,
      "versions in disorder",
    );
    must((next === undefined) !== (done === undefined), "neither goes on nor ends");
    let { cls, through } = walk;
    for (const interval of intervals) {
      const nth = classes.indexOf(interval.class);
      must(nth === cls || nth === cls + 1, "classes out of order, or one left out");
      if (nth > cls) through = 0;
      must(interval.after === through, "a stretch left out");
      cls = nth;
      through = interval.through;
      must(interval.mode === "whole" || walk.baseVersion !== null, "changes since nothing");
      let last = interval.after;
      for (const item of interval.items) {
        must(item.at > last && item.at <= interval.through, "an item outside its stretch");
        must(item.version <= version, "an item newer than its page");
        last = item.at;
      }
    }
    must(done === undefined || cls === classes.length - 1, "ends before every class was read");

    const asked = new Set(
      ((request["bodies"] ?? []) as Json[]).map((p) => key(p["class"], p["at"])),
    );
    const answered = [
      ...(page["bodies"] ?? []),
      ...(page["gone"] ?? []),
      ...(page["withheld"] ?? []),
    ]
      .map((p: Json) => key(p["class"], p["at"]))
      .filter((place) => asked.has(place));
    must(asked.size === 0 || answered.length > 0, "nothing said of what was asked for");
    // Not even a final page can certify a stretch with a missing record.
    if (page["withheld"]?.length) {
      this.#void(g);
      return;
    }

    const leave = (place: string) => {
      if ((g.records.get(place)?.version ?? 0) <= version) g.records.delete(place);
    };
    const gone =
      walk.gone !== undefined && walk.gone.version === version
        ? walk.gone.places
        : new Set<string>();
    for (const p of page["gone"] ?? []) gone.add(key(p.class, p.at));
    for (const body of page["bodies"] ?? []) {
      if (asked.has(key(body.class, body.at))) this.#store(g, body.class, body);
    }
    for (const place of page["gone"] ?? []) leave(key(place.class, place.at));
    g.missing = g.missing.filter((p) => !answered.includes(key(p.class, p.at)));

    for (const interval of intervals) {
      const inside = (at: number) => at > interval.after && at <= interval.through;
      const stated = new Set<number>(interval.items.map((item: Json) => item["at"]));
      for (const item of interval.items) this.#store(g, interval.class, item);
      const held = [...g.records].filter(([place]) => {
        const [of, at] = place.split(" ");
        return of === interval.class && inside(Number(at)) && !stated.has(Number(at));
      });
      if (interval.mode === "whole") {
        for (const [place] of held) leave(place);
        g.missing = g.missing.filter((p) => p.class !== interval.class || !inside(p.at));
        continue;
      }
      for (const at of interval.ends ?? []) {
        leave(key(interval.class, at));
        stated.add(at);
      }
      g.missing = g.missing.filter((p) => p.class !== interval.class || !stated.has(p.at));
      const renewed = new Set<string>();
      for (const { expiresAt, at: places } of interval.renewals ?? []) {
        for (const at of places) {
          const place = key(interval.class, at);
          const record = g.records.get(place);
          renewed.add(place);
          if (record) {
            if (record.version > version) continue;
            record.deadline = deadlineOf(record.record, expiresAt);
            record.renewed = version;
          } else if (!gone.has(place) && !g.missing.some((p) => key(p.class, p.at) === place)) {
            g.missing.push({ class: interval.class, at });
          }
        }
      }
      for (const [place, { version: since }] of held) {
        if (since > (walk.baseVersion ?? 0) && !renewed.has(place)) leave(place);
      }
    }
    if (done === undefined) {
      g.walk = {
        ...walk,
        gone: { version, places: gone },
        page: walk.page + 1,
        next,
        startVersion,
        cls,
        through,
      };
      this.#hear(g, page["evidence"], false);
      return;
    }
    this.#hear(g, page["evidence"], g.missing.length === 0);
    delete g.walk;
    // A renewal without its body leaves the previous base in force. Request
    // the absent positions from there, keeping any shorter poll deadline.
    if (g.missing.length > 0) return;
    g.state = "current";
    g.base = done.base;
    g.baseVersion = startVersion;
    g.received = Math.max(version, g.received ?? 0);
    for (const [place, since] of g.ended) if (since <= startVersion) g.ended.delete(place);
    this.#settle(g.selection["source"], now);
  }

  #store(g: Grant, cls: string, item: Json): void {
    const place = key(cls, item["at"]);
    const record = item["record"] as Json;
    this.#belongs(record["id"], cls, g);
    if (
      this.#suppressed(g, place, record["id"], record) ||
      (g.ended.get(place) ?? -1) >= item["version"] ||
      (g.records.get(place)?.version ?? -1) > item["version"]
    )
      return;
    const incoming: Held = {
      version: item["version"],
      record: kept(record),
      deadline: deadlineOf(record, record["freshness"]?.expiresAt),
    };
    // The position names one current body. A different body retires the old
    // memberships, even when it came through an alerts-only selection.
    for (const other of this.grants.values()) {
      if (other.epoch !== g.epoch || other.selection["source"] !== g.selection["source"]) continue;
      const held = other.records.get(place);
      if (!held) continue;
      if (held.version === incoming.version) {
        must(
          JSON.stringify(sorted(held.record)) === JSON.stringify(sorted(incoming.record)),
          "conflicting bodies",
        );
        if (other === g) return;
        continue;
      }
      if (other === g) continue;
      const newer = incoming.version > held.version;
      if (bodyOf(held.record) !== bodyOf(incoming.record)) {
        if (!newer) return;
        other.records.delete(place);
        continue;
      }
      // Another selection can shorten a proof, never extend it.
      if (!newer)
        incoming.deadline = Math.min(incoming.deadline, limit(held.record["freshness"]?.expiresAt));
      else if ((held.renewed ?? 0) < incoming.version)
        held.deadline = Math.min(held.deadline, incoming.deadline);
    }
    g.records.set(place, incoming);
  }

  /** An ID is its source's, or one source could replace another's records. */
  #belongs(id: string, cls: string, g: Grant): void {
    must(id.startsWith(`oc:${cls}:${g.selection["source"]}:`), `${id} is another source's`);
  }

  #happened(request: Json, page: Json, now: string): void {
    const g = this.#byId(request["grant"]);
    if (g === undefined || g.state === "ended" || g.until <= ms(now)) return;
    if (!this.#canLand(g, request)) return;
    must(page["source"] === g.selection["source"], "another source");
    const after = (request["after"] ?? null) as At | null;
    if (
      request["generation"] !== g.generation ||
      request["epoch"] !== g.epoch ||
      !same(after, g.eventsTo)
    )
      return;
    must(same(page["after"], after), "goes on from another event");
    let last = after ?? { version: 0, ordinal: 0 };
    must(!later(last, page["through"]), "event cursor went backwards");
    for (const event of page["events"] as Json[]) {
      must(later(event["at"], last) && !later(event["at"], page["through"]), "events in disorder");
      last = event["at"];
      must(g.selection["coverage"][event["class"]] === "events", "events of another class");
      this.#belongs(event["id"], event["class"], g);
      must(event["record"] === undefined || event["record"].id === event["id"], "another record");
    }
    for (const event of page["events"] as Json[]) {
      const place = key(event["class"], event["position"]);
      if (this.#suppressed(g, place, event["id"], event["record"])) continue;
      if (g.events.some((held) => same(held.at, event["at"]))) continue;
      g.events.push({
        at: event["at"],
        place,
        operation: event["operation"],
        id: event["id"],
        ...(event["record"] === undefined ? {} : { record: kept(event["record"]) }),
      });
    }
    for (const gap of page["gaps"]) {
      if (
        !g.gaps.some(
          (old) =>
            old["reason"] === gap.reason &&
            old["class"] === gap.class &&
            same(old["after"], gap.after),
        )
      ) {
        g.gaps.push(structuredClone(gap));
      }
    }
    g.eventsTo = page["through"];
  }

  #erase(request: Json, page: Json): void {
    const asked = this.#byId(request["grant"]);
    if (asked === undefined || this.#issued.get(request)?.controls !== asked.controlRevision)
      return;
    if (asked.epoch !== request["epoch"] || !same(asked.controlsTo, request["after"])) return;
    must(
      page["grant"] === asked.grant && page["epoch"] === asked.epoch,
      "another grant's controls",
    );
    let last = asked.controlsTo;
    for (const control of page["controls"] as Json[]) {
      must(!last || later(control["at"], last), "erasures in disorder");
      last = control["at"];
    }
    must(!last || !later(last, page["through"]), "control cursor went backwards");
    for (const control of page["controls"] as Json[])
      this.#eraseAt(asked, control["class"], control["position"]);
    asked.controlsTo = page["through"];
    asked.controls = page["more"] ? "drain" : "clear";
    asked.controlRevision++;
  }

  #position(g: Grant, place: string) {
    return JSON.stringify([g.selection["source"], g.epoch, place]);
  }

  #suppressed(g: Grant, place: string, id: string, record?: Json) {
    if (this.#erasedPlaces.has(this.#position(g, place)) && !this.#erased.has(id)) {
      this.#erased.add(id);
      this.#purge();
    }
    return this.#mentionsErased(id, record);
  }

  #mentionsErased(id: string, record?: Json) {
    const subject = record?.["subject"];
    const names = [
      id,
      subject?.featureId,
      subject?.situationId,
      subject?.id,
      ...(record?.["provenance"]?.derivedFrom?.records ?? []).map((r: Json) => r["id"]),
      ...(record?.["relations"] ?? []).map((r: Json) => r["ref"]?.id),
    ];
    return names.some((name) => this.#erased.has(name));
  }

  /** Both channels erase the same position. Only a control page advances controlsTo. */
  #eraseAt(source: Grant, cls: string, at: number) {
    const place = key(cls, at);
    const position = this.#position(source, place);
    if (this.#erasedPlaces.has(position)) return;
    this.#erasedPlaces.add(position);
    const affected = [...this.grants.values()].filter((g) => this.#position(g, place) === position);
    const ids = new Set<string>();
    for (const g of affected) {
      const id = g.records.get(place)?.record["id"];
      if (id !== undefined) ids.add(id);
      for (const event of g.events) if (event.place === place) ids.add(event.id);
      g.missing = g.missing.filter((p) => key(p.class, p.at) !== place);
    }
    for (const id of ids) this.#erased.add(id);
    if (!ids.size && cls !== "observation") {
      for (const g of affected) {
        if (g.state !== "ended") this.#void(g);
        const kept = g.events.filter(
          ({ record }) =>
            !record?.["subject"] && !record?.["relations"] && !record?.["provenance"]?.derivedFrom,
        );
        if (kept.length !== g.events.length) delete g.eventsTo;
        g.events = kept;
      }
    }
    this.#purge();
  }

  #purge() {
    for (const g of this.grants.values()) {
      for (const [where, { record }] of g.records) {
        if (this.#mentionsErased(record["id"], record)) g.records.delete(where);
      }
      g.events = g.events.filter((e) => !this.#mentionsErased(e.id, e.record));
    }
  }

  /** What a push brings: early word, under a grant held, of nothing that has ended. */
  pushed(page: Json, now: string): void {
    const reset = resetOf(page);
    for (const entry of page["orderedItems"] as Json[]) {
      for (const g of this.grants.values()) {
        const { recordClass: cls, position, version, operation, recordId, record } = entry as any;
        if (g.selection["source"] !== entry["sourceId"] || g.epoch !== entry["sourceEpoch"])
          continue;
        if (operation === "erase") {
          this.#eraseAt(g, cls, position);
          break;
        }
        if (g.controls !== "clear" || g.state === "ended" || g.until <= ms(now)) continue;
        if (
          g.selection["coverage"][cls] === undefined ||
          version <= Math.max(g.baseVersion ?? 0, g.walk?.startVersion ?? 0)
        )
          continue;
        const place = key(cls, position);
        const held = g.records.get(place);
        if (operation === "exit" || operation === "delete" || !this.#covers(g, record)) {
          const through = operation === "exit" ? version - 1 : version;
          if (operation === "exit") g.received = Math.max(version, g.received ?? 0);
          g.ended.set(place, Math.max(through, g.ended.get(place) ?? 0));
          if (held && held.version <= through) g.records.delete(place);
        } else {
          if (g.state !== "current" || (held && held.version >= version)) continue;
          must(record.id === recordId, "another record than it names");
          this.#store(g, cls, { at: position, version, record });
          if (g.records.get(place)?.version === version)
            g.received = Math.max(version, g.received ?? 0);
        }
      }
    }
    if (!reset || page["epoch"] !== this.history?.epoch) return;
    const previous = this.#resets.get(reset.channel);
    if (
      previous &&
      (previous.tx > reset.tx || (previous.tx === reset.tx && previous.seq >= reset.seq))
    )
      return;
    this.#resets.set(reset.channel, reset);
    for (const g of this.grants.values()) {
      if (g.state !== "ended" && reset.classes.some((cls) => g.selection["coverage"][cls]))
        this.#void(g);
    }
  }

  /** Whether a record is in the selection; of areas, points are enough for these vectors. */
  #covers(g: Grant, record: Json): boolean {
    const { kinds, area } = g.selection as { kinds?: string[]; area?: number[] };
    const [lon, lat] = record["location"].geometry.coordinates;
    const [w, s, e, n] = area ?? [-180, -90, 180, 90];
    return (
      (kinds === undefined || kinds.includes(record["kind"])) &&
      lon >= (w as number) &&
      lon <= (e as number) &&
      lat >= (s as number) &&
      lat <= (n as number)
    );
  }

  // What to show.

  #visible(g: Grant, now: string, use: string) {
    return (
      g.state === "current" &&
      !this.#switching.has(g.selection["source"]) &&
      g.uses.includes(use) &&
      g.until > ms(now)
    );
  }

  holds(now: string, use = "display"): Shown[] {
    const shown = new Map<string, Shown>();
    for (const g of this.grants.values()) {
      if (!this.#visible(g, now, use)) continue;
      for (const [place, { record, deadline }] of g.records) {
        const cls = place.split(" ")[0] as string;
        const carried =
          g.evidence == null || record["provenance"].origin === "crowd"
            ? null
            : cls === "observation"
              ? g.evidence.readings
              : cls === "offer"
                ? g.evidence.offers
                : g.evidence.records;
        const until = Math.min(g.until, deadline, carried ?? Infinity);
        const position = this.#position(g, place);
        const previous = shown.get(position);
        if (until <= ms(now) || (previous && ms(previous.until) >= until)) continue;
        shown.set(position, {
          source: g.selection["source"] as string,
          class: cls,
          id: record["id"] as string,
          says: record["headline"]?.[0]?.text ?? record["result"]?.value ?? null,
          until: new Date(until).toISOString(),
        });
      }
    }
    return [...shown.values()].sort((x, y) => (x.id < y.id ? -1 : 1));
  }

  #history(now: string | undefined, use: string) {
    return [...this.grants.values()].filter(
      (g) => now === undefined || (g.controls === "clear" && this.#visible(g, now, use)),
    );
  }

  gaps(now: string, use = "display"): Json[] {
    return this.#history(now, use).flatMap((g) => g.gaps);
  }

  /** The stored history, or just what is visible at a given instant. */
  happenings(now?: string, use = "display"): [string, string][] {
    return this.#history(now, use)
      .flatMap((g) => g.events)
      .sort((x, y) => (later(x.at, y.at) ? 1 : -1))
      .map(({ operation, id }) => [operation, id]);
  }

  #of(source: string | Json): Grant {
    const [g, other] =
      typeof source === "string"
        ? [...this.grants.values()].filter((grant) => grant.selection["source"] === source)
        : [this.grants.get(selectionName(source))];
    if (other) throw new Error("name the selection when a source has multiple grants");
    if (g === undefined) throw new Error(`no grant of ${source}`);
    return g;
  }
  #byId = (id: string) => [...this.grants.values()].find((g) => g.grant === id);
}
