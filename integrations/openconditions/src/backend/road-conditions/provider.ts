import type { DataSourcePartialReason } from "@openmapx/integration-sdk/data-source";
import type { BBox } from "@openmapx/integration-sdk/geo";
import type {
  RoadConditionBinding,
  RoadConditionEvent,
  RoadConditionRoutingEvidence,
  RoadConditionsProvider,
  RoadConditionsQuery,
  RoadFlowSegment,
} from "@openmapx/integration-sdk/road";
import type { OpenConditionsClient } from "../client.js";
import { operationalEvidenceOf, statusOf } from "../evidence/read.js";
import { partialOf } from "../features/read.js";
import { isReceived } from "../features/record.js";
import type { LiveSources } from "../sources.js";
import { featureCollectionToRoadFlowSegments } from "./flow.js";
import { situationToRoadConditionEvent } from "./situation.js";

const PROVIDER_ID = "road-conditions-openconditions";

/** How far one read goes: situations to a page and in all, and when it asks for no further page. */
interface Budget {
  page: number;
  situations: number;
  ms: number;
}

/**
 * What a read may cost for each use. OpenConditions lists what closes a road
 * before everything else, so a read that stops at its budget lacks the least
 * of it, and its answer says that it is not all. A map has no room for more
 * than it shows; a trip and a planned route get what an area of lorry limits
 * and works holds, within the time a request of theirs may take.
 */
const BUDGETS: Readonly<Record<RoadConditionUse, Budget>> = {
  display: { page: 1000, situations: 2000, ms: 20_000 },
  alerts: { page: 5000, situations: 20_000, ms: 10_000 },
  routing: { page: 5000, situations: 20_000, ms: 10_000 },
};
/** A read that promises every situation fails beyond this rather than stop. */
const WHOLE: Budget = { page: 5000, situations: 100_000, ms: Number.POSITIVE_INFINITY };
/** How often a box with more measured stretches than one answer holds is halved. */
const MAX_FLOW_SPLITS = 2;
/** Bound the read even when the server keeps returning empty pages with new cursors. */
const MAX_SITUATION_PAGES = 20;

type Rec = Record<string, unknown>;

/** What a host does with the situations it reads; a peer grants each use on its own. */
export type RoadConditionUse = "display" | "alerts" | "routing";

/** The road provider with the read by use, which the pinned SDK's contract does not state. */
export interface RoadConditionsByUse extends RoadConditionsProvider {
  /**
   * The situations the host may put to `use`. `partial` says that some may be
   * missing, so an empty list asserts a clear road only without it.
   */
  getEventsFor(
    use: RoadConditionUse,
    bbox: BBox,
    opts?: RoadConditionsQuery,
  ): Promise<{ events: RoadConditionEvent[]; partial?: DataSourcePartialReason }>;
}

export interface RoadConditionsProviderOptions {
  /** Where a feed is named whose situations have to be left out. */
  log?: { warn(message: string): void };
  /** The clock a read's time is measured by, in milliseconds. */
  now?: () => number;
}

/**
 * The severity thresholds `/situations` takes. Any other threshold is left
 * to the orchestrator, which applies every threshold again after the read.
 */
const SEVERITY_THRESHOLDS = new Set<string>(["minor", "moderate", "major", "critical"]);

type SituationPage = { records?: unknown; next?: unknown };

type SegmentConditionEvidenceResponse = {
  schema_version?: unknown;
  complete?: unknown;
  conditions?: Array<{ routing_evidence?: RoadConditionRoutingEvidence }>;
};

/** One binding as the record API serves it, keeping its status and reason; null when unreadable. */
function bindingOf(raw: unknown): RoadConditionBinding | null {
  if (raw === null || typeof raw !== "object") return null;
  const { status, reason } = raw as Rec;
  if (typeof status !== "string" || status.length === 0 || status.length > 64) return null;
  return {
    status,
    reason: typeof reason === "string" && reason.length > 0 && reason.length <= 64 ? reason : null,
  };
}

/** Whether a record comes from a source, or a catalogue child of a source, the deployment excluded. */
function excluded(record: Rec, sources: ReadonlySet<string>): boolean {
  const provenance = (record["provenance"] ?? {}) as Rec;
  const attribution = (provenance["attribution"] ?? {}) as Rec;
  return (
    sources.has(String(provenance["sourceId"])) ||
    sources.has(String(attribution["parentSourceId"] ?? ""))
  );
}

/**
 * Whether a record may be served under the live source list: one whose source,
 * or whose catalogue child's parent, is listed. A crowd report's source is
 * `crowd`, which is listed while the instance states a credit for its reports;
 * a record OpenConditions derived names the feed it was derived from.
 */
function listed(record: Rec, sources: LiveSources): boolean {
  const provenance = (record["provenance"] ?? {}) as Rec;
  const attribution = (provenance["attribution"] ?? {}) as Rec;
  const parent = attribution["parentSourceId"];
  return (
    sources.has(String(provenance["sourceId"])) ||
    (typeof parent === "string" && sources.has(parent))
  );
}

/**
 * A `road-conditions` provider backed by the OpenConditions record API:
 * situations from `GET /situations`, their routing evidence from
 * `GET /segments/conditions.json`, flow from `GET /segments.geojson` and
 * operational evidence from `GET /feeds/status`. The `road-conditions`
 * orchestrator merges it with any other providers and serves the result to
 * the overlay and navigation.
 *
 * It fails closed on the live source list: until the first list arrives every
 * read rejects, as it does when OpenConditions is down, since an empty answer
 * would say there are no conditions; after it, a feed record whose source is
 * not listed is left out. One a peer sent then leaves a gap the answer states.
 *
 * A peer's grant to display its situations is none to warn of them or to route
 * by them. OpenConditions tells the uses apart, so each read names its own, and
 * routing evidence, which this instance's own copies alone have, never attaches
 * to a received one.
 */
export function createRoadConditionsProvider(
  client: OpenConditionsClient,
  sources: LiveSources,
  options: RoadConditionsProviderOptions = {},
): RoadConditionsByUse {
  const now = options.now ?? Date.now;
  const named = new Set<string>();

  /** Names each feed of a peer that cannot be credited once: its records stay missing until it is listed. */
  function reportUnlisted(records: readonly Rec[]): void {
    const ids = new Set(
      records
        .map((r) => String(((r["provenance"] ?? {}) as Rec)["sourceId"]))
        .filter((id) => !named.has(id)),
    );
    if (ids.size === 0) return;
    for (const id of ids) named.add(id);
    options.log?.warn(
      `OpenConditions: road situations of ${[...ids].sort().join(", ")} come from a peer and are left out, because /sources does not list the feed to credit it`,
    );
  }

  /**
   * The road situations in `bbox` for `use`, what closes a road first, page
   * after page until `next` is null. A read stops at the budget of its use
   * unless it is `complete`: that one reads every page or fails. Otherwise a
   * page that fails after the first ends the read with what it has, and a page
   * that does not parse fails it. Situations of peers are left out when only the
   * `own` ones are wanted, or their feed is not in the live list; `gap` says that
   * some were, or that a page is missing, and `cut` that the budget ran out.
   */
  async function readSituations(
    use: RoadConditionUse,
    bbox: BBox,
    opts: RoadConditionsQuery | undefined,
    { complete = false, own = false } = {},
  ): Promise<{ records: Rec[]; events: RoadConditionEvent[]; gap: boolean; cut: boolean }> {
    const budget = complete ? WHOLE : BUDGETS[use];
    const started = now();
    let lost = false;
    const records: Rec[] = [];
    const capturedEvents = new Map<Rec, RoadConditionEvent>();
    const cursors = new Set<string>();
    let without = new Set<string>();
    let cursor: string | null = null;
    let readNextPage: boolean;
    do {
      const answer = client.get<SituationPage>(
        "/situations",
        {
          bbox: bbox.join(","),
          // The same store holds weather alerts, earthquakes and floods.
          domain: "roads",
          order: "closures",
          limit: budget.page,
          // OpenConditions reads for display unless told otherwise, and refuses a use it does not know.
          ...(use === "display" ? {} : { use }),
          ...(opts?.kinds?.length ? { kind: opts.kinds.join(",") } : {}),
          ...(opts?.excludeKinds?.length ? { excludeKind: opts.excludeKinds.join(",") } : {}),
          ...(opts?.types?.length ? { type: opts.types.join(",") } : {}),
          ...(opts?.minSeverity && SEVERITY_THRESHOLDS.has(opts.minSeverity)
            ? { minSeverity: opts.minSeverity }
            : {}),
          // Only narrow when the caller asked: routing reads unfiltered so it
          // can evaluate future closures at the chosen travel time.
          ...(opts?.horizonDays != null ? { horizonDays: opts.horizonDays } : {}),
          ...(cursor !== null ? { cursor } : {}),
        },
        use === "display" ? undefined : { timeoutMs: 5000, maxResponseBytes: 64 * 1024 * 1024 },
      );
      let page: SituationPage;
      try {
        page = await answer;
      } catch (error) {
        // What was read first matters most, and a closure known is not to be forgotten for a page that is not.
        if (complete || cursor === null) throw error;
        lost = true;
        cursor = null;
        without = new Set(opts?.excludedSourceIds);
        break;
      }
      if (!Array.isArray(page.records) || (page.next !== null && typeof page.next !== "string")) {
        throw new Error("Malformed situation page");
      }
      // Count the whole page toward the budget, including excluded records.
      readNextPage =
        page.next !== null &&
        records.length + page.records.length < budget.situations &&
        cursors.size + 1 < MAX_SITUATION_PAGES &&
        now() - started < budget.ms;
      if (complete && page.next !== null && !readNextPage) {
        throw new Error("Incomplete situation read: page limit exceeded");
      }
      // Exclusions can change across awaits. Capture earlier events with their original
      // credits and skip conversion only once the final page has arrived.
      if (!readNextPage && opts?.excludedSourceIds?.length)
        without = new Set(opts.excludedSourceIds);
      for (const record of page.records as Rec[]) {
        if (without.size > 0 && excluded(record, without)) continue;
        records.push(record);
        const event = situationToRoadConditionEvent(record, PROVIDER_ID);
        if (event) capturedEvents.set(record, { ...event, routingEvidence: {} });
      }
      cursor = page.next;
      if (cursor !== null) {
        if (cursors.has(cursor)) throw new Error("Incomplete situation read: repeated cursor");
        cursors.add(cursor);
      }
    } while (readNextPage);
    const admitted = records.filter((r) => !excluded(r, without));
    const allowed = admitted.filter((r) => listed(r, sources) && !(own && isReceived(r)));
    const unlisted = admitted.filter((r) => isReceived(r) && !listed(r, sources));
    reportUnlisted(unlisted);
    return {
      records: allowed,
      events: allowed.flatMap((r) => capturedEvents.get(r) ?? []),
      gap: lost || unlisted.length > 0 || (own && admitted.some(isReceived)),
      cut: cursor !== null,
    };
  }

  /**
   * The situations of `records` with the routing evidence of their effects.
   * The evidence is read after the situations, so a situation that changed in
   * between fails a strict read rather than routing on stale evidence; a
   * display read keeps the situation and leaves its evidence out. Both reads
   * match a situation by its own place or any of its effects', so evidence of
   * a situation the walk did not return names one that appeared after the
   * walk; it is left out and routes from the next read. Evidence of a situation
   * the walk took from a peer is of this instance's own copy, which took over in
   * between with the same id and revision; that too waits for the next read.
   */
  async function withEvidence(
    bbox: BBox,
    records: readonly Rec[],
    strict: boolean,
    capturedEvents: readonly RoadConditionEvent[],
  ): Promise<RoadConditionEvent[]> {
    const snapshot = await client.get<SegmentConditionEvidenceResponse>(
      "/segments/conditions.json",
      { bbox: bbox.join(",") },
      strict ? { timeoutMs: 2000, maxResponseBytes: 32 * 1024 * 1024 } : undefined,
    );
    if (
      snapshot.schema_version !== 2 ||
      snapshot.complete !== true ||
      !Array.isArray(snapshot.conditions)
    ) {
      throw new Error("Incomplete routing evidence snapshot");
    }
    const byId = new Map(records.map((r) => [String(r["id"]), r]));
    const received = new Set(records.filter(isReceived).map((r) => String(r["id"])));
    const events = new Map(capturedEvents.map((e) => [e.id, { ...e, routingEvidence: {} }]));
    const effectIds = new Map<string, Set<string>>();
    function hasEffect(event: RoadConditionEvent, id: string): boolean {
      if (event.effects.length === 1) return event.effects[0].id === id;
      let ids = effectIds.get(event.id);
      if (!ids) {
        ids = new Set(event.effects.map((effect) => effect.id));
        effectIds.set(event.id, ids);
      }
      return ids.has(id);
    }

    const changed = new Set<string>();
    for (const condition of snapshot.conditions) {
      const evidence = condition.routing_evidence;
      if (evidence == null) continue;
      const record = byId.get(evidence.record_id);
      const event = events.get(evidence.record_id);
      if (record === undefined || event === undefined || received.has(event.id)) continue;
      const current =
        record["revision"] === evidence.record_revision && hasEffect(event, evidence.effect_id);
      if (!current) {
        if (strict) throw new Error(`Situation changed during routing read: ${evidence.record_id}`);
        changed.add(event.id);
        continue;
      }
      // Define an own data property even for "__proto__", without copying earlier evidence.
      Object.defineProperty(event.routingEvidence, evidence.effect_id, {
        value: evidence,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    // A display read never attaches part of a changed situation's evidence.
    for (const id of changed) {
      const event = events.get(id);
      if (event) event.routingEvidence = {};
    }
    return [...events.values()];
  }

  /**
   * The flow in `bbox`. OpenConditions lists measured stretches first and says
   * when a box has more than one answer holds. A cut that reaches them would
   * leave out a jam, so the box is read in halves then, and fails when it is
   * too dense even so.
   */
  async function readFlow(bbox: BBox, splits: number): Promise<RoadFlowSegment[]> {
    const body = await client.get<{ features?: unknown[]; truncated?: unknown }>(
      "/segments.geojson",
      { bbox: bbox.join(",") },
    );
    const segments = featureCollectionToRoadFlowSegments(body, PROVIDER_ID, sources);
    const last = (body.features?.at(-1) as Rec | undefined)?.["properties"] as Rec | undefined;
    if (body.truncated !== true || last?.["los"] == null) return segments;
    if (splits === 0) throw new Error("Incomplete flow read: too many measured stretches");
    const [west, south, east, north] = bbox;
    const wide = east - west > north - south;
    const middle = wide ? (west + east) / 2 : (south + north) / 2;
    const halves: BBox[] = wide
      ? [
          [west, south, middle, north],
          [middle, south, east, north],
        ]
      : [
          [west, south, east, middle],
          [west, middle, east, north],
        ];
    const parts = await Promise.all(halves.map((half) => readFlow(half, splits - 1)));
    return [...new Map(parts.flat().map((s) => [`${s.id}:${s.direction}`, s])).values()];
  }

  /** The situations with their routing evidence, or without any while that cannot be read. */
  async function withEvidenceIfRead(
    bbox: BBox,
    records: readonly Rec[],
    events: RoadConditionEvent[],
  ): Promise<RoadConditionEvent[]> {
    if (events.length === 0) return events;
    try {
      return await withEvidence(bbox, records, false, events);
    } catch {
      return events;
    }
  }

  return {
    id: PROVIDER_ID,
    /** Evidence is optional here; the situations stay available while the evidence read recovers. */
    async getEventsFor(use, bbox, opts) {
      if (!sources.ready) throw new Error("OpenConditions source list not read yet");
      const { records, events, gap, cut } = await readSituations(use, bbox, opts);
      return {
        events: await withEvidenceIfRead(bbox, records, events),
        ...partialOf(cut, gap),
      };
    },
    /**
     * For a host that does not say what it reads for, and so may warn of what it
     * is given: this instance's own situations alone. Such a host cannot be told
     * of a gap either, so an area of which only peers know is not known to it.
     */
    async getEvents(bbox, opts) {
      if (!sources.ready) throw new Error("OpenConditions source list not read yet");
      const { records, events, gap } = await readSituations("display", bbox, opts, { own: true });
      if (events.length === 0 && gap) {
        throw new Error("OpenConditions has only situations of peers here, and no use was named");
      }
      return withEvidenceIfRead(bbox, records, events);
    },
    async getRoutingEvents(bbox) {
      if (!sources.ready) throw new Error("OpenConditions source list not read yet");
      const { records, events, gap } = await readSituations("routing", bbox, undefined, {
        complete: true,
      });
      if (gap) throw new Error("Incomplete situation read: an unlisted feed of a peer");
      return { complete: true, events: await withEvidence(bbox, records, true, events) };
    },
    /** Fused flow carries captured per-field contributor receipts when the producer supports them. */
    async getFlow(bbox) {
      if (!sources.ready) throw new Error("OpenConditions source list not read yet");
      return readFlow(bbox, MAX_FLOW_SPLITS);
    },
    /**
     * A situation's bindings from `GET /situations/{id}`: its own place's and
     * each effect's bound on its own, with the resolver's reason. A situation
     * the live source list does not serve, or of an excluded source, has none
     * to show. Until the source list is read it cannot tell, and fails rather
     * than answer "none".
     */
    async getBindings(eventId, opts) {
      if (!sources.ready) throw new Error("OpenConditions source list not read yet");
      if (!eventId.startsWith("oc:situation:")) return null;
      const answer = await client.getOptional<unknown>(
        `/situations/${encodeURIComponent(eventId)}`,
      );
      const body = answer !== null && typeof answer === "object" ? (answer as Rec) : undefined;
      const record = body?.["record"];
      if (!body || !record || typeof record !== "object") return null;
      const without = new Set(opts?.excludedSourceIds ?? []);
      if (!listed(record as Rec, sources) || excluded(record as Rec, without)) return null;
      const effects = body["effectBindings"];
      return {
        situation: bindingOf(body["binding"]),
        effects: Object.fromEntries(
          Object.entries(effects !== null && typeof effects === "object" ? effects : {}).flatMap(
            ([id, raw]) => {
              const binding = bindingOf(raw);
              return binding ? [[id, binding] as const] : [];
            },
          ),
        ),
      };
    },
    /** The road feeds' polls and publications, judged with the segment graph they bind to. */
    async getOperationalEvidence() {
      const raw = statusOf(await client.get<unknown>("/feeds/status"));
      return operationalEvidenceOf(raw, "roads", { graphBound: true });
    },
  };
}
