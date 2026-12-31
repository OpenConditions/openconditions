import { productionRegistry } from "@openconditions/model-registry";
import {
  type GuardedChange,
  type GuardedTable,
  guardPublications,
  type PublicationGuard,
} from "@openconditions/test-database";
import type postgres from "postgres";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { rekeyCrowdSeries } from "../canonical-view.js";
import { recordLapsedCopies, restoreLapsedCopies } from "../federation-lapse.js";
import { publishSources, syncEventPublication } from "../publication.js";
import { syncSources } from "../sources.js";
import { sweepRecords } from "../sweep.js";
import { writeRecord } from "../write-record.js";
import { tombstoneRecords, type WriteContext, writeSnapshot } from "../write-records.js";
import { featureDraft, firePixel, observationDraft, offerDraft, situationDraft } from "./drafts.js";
import { useStorageDatabase } from "./storage-database.integration.js";

type Rec = Record<string, unknown>;

const registry = productionRegistry();
const T1 = "2026-10-01T10:00:05.000Z";
const T2 = "2026-10-01T10:05:05.000Z";
const LATER = "2026-10-05T10:00:00.000Z";
const EVENTS = "nl-ndw-events";
const FLOW = "nl-ndw-flow";
const FIRES = "nasa-firms-viirs-fires";

let sql: postgres.Sql;
let guard: PublicationGuard;

const ctx = (now: string, over: Partial<WriteContext> = {}): WriteContext => ({
  registry,
  instanceId: "test.local",
  now,
  complete: true,
  ...over,
});

const speed = (value: number, at = "2026-10-01T10:00:00.000Z", over: Rec = {}) =>
  observationDraft("traffic.speed", { type: "quantity", value, unit: "km/h" }, {
    at,
    aggregation: "mean",
    ...over,
  } as never);
const los = (site: string, value: string, at = "2026-10-01T10:00:00.000Z") =>
  observationDraft(
    "traffic.los",
    { type: "category", value, vocabulary: "los" },
    { at, subject: { kind: "feature", featureId: `oc:feature:${FLOW}:${site}` } },
  );
const lapsing = (draft: Rec, expiresAt: string): Rec => ({
  ...draft,
  freshness: { ...(draft["freshness"] as Rec), expiresAt },
});

const snapshot = (source: string, drafts: Parameters<typeof writeSnapshot>[2], c: WriteContext) =>
  writeSnapshot(sql, source, drafts, c).then((summary) => {
    if (summary.rejected.length > 0) throw new Error(JSON.stringify(summary.rejected[0]));
    return summary;
  });
const situations = (drafts: Rec[], c = ctx(T1)) => snapshot(EVENTS, { situations: drafts }, c);
const readings = (observations: Rec[], c = ctx(T1, { complete: false })) =>
  snapshot(FLOW, { observations }, c);
const sweep = (now = LATER, historyDays = 90) =>
  sweepRecords(sql, { registry, instanceId: "test.local", now, maxAgeSec: 3600, historyDays });

/** A crowd reading of a site's component, as a landed report leaves it. */
async function crowdReading(key: string, at = "2026-10-01T10:00:00.000Z") {
  const draft = observationDraft(
    "fuel.price",
    { type: "money", amount: "1.879", currency: "EUR", per: "L" },
    {
      at,
      sourceId: "crowd",
      subject: { kind: "feature", featureId: "site", componentKey: key },
      aggregation: "instantaneous",
    } as never,
  );
  const provenance = { ...(draft["provenance"] as Rec), origin: "crowd", sourceFormat: "crowd" };
  const written = await writeRecord(sql, { draft: { ...draft, provenance } }, ctx(T1));
  if (written.status === "rejected") throw new Error(JSON.stringify(written.issues));
}
const site = (key: string, member = key) => ({
  canonicalFeatureId: "site",
  survivorId: "site",
  memberIds: ["site"],
  components: [{ kind: "fuel_product", key, members: [{ featureId: "site", key: member }] }],
});

useStorageDatabase(registry, T1, (db) => {
  sql = db.sql;
});
beforeAll(async () => {
  guard = await guardPublications(sql);
  await syncEventPublication(sql, ["situation", "feature", "offer"]);
  // The catalogue sync stores which licences are public.
  await syncSources(sql, []);
}, 60_000);
beforeEach(async () => {
  await sql`TRUNCATE conditions.situation, conditions.feature, conditions.offer,
    conditions.observation_latest, conditions.observation, conditions.federation_outbox,
    conditions.source_publication, conditions.source_confirmation, conditions.source_status,
    conditions.source, conditions.report_evidence, conditions.feature_canonical,
    conditions.observation_revision CASCADE`;
});

interface Family {
  name: string;
  /** The tables the path visibly changes. */
  changes: readonly GuardedTable[];
  before?: () => Promise<unknown>;
  act: () => Promise<unknown>;
  /** The path removes rows, so its control loses the floor and not the stamp. */
  removes?: true;
}

const FAMILIES: Family[] = [
  {
    name: "a snapshot creating records of every class and their readings",
    changes: ["situation", "feature", "offer", "observation_latest"],
    act: async () => {
      await situations([situationDraft("a"), situationDraft("b")]);
      await snapshot(FLOW, { features: [featureDraft("s1")], observations: [speed(80)] }, ctx(T1));
      await snapshot("de-parking", { offers: [offerDraft("t1")] }, ctx(T1));
    },
  },
  {
    name: "a snapshot changing one record and withdrawing another",
    changes: ["situation"],
    before: () => situations([situationDraft("a"), situationDraft("b")]),
    act: () => situations([situationDraft("a", { certainty: "possible" })], ctx(T2)),
  },
  {
    name: "a changed component of a feature that stands",
    changes: ["feature"],
    before: () => snapshot(FLOW, { features: [featureDraft("s1", 2)] }, ctx(T1)),
    act: () => snapshot(FLOW, { features: [featureDraft("s1", 3)] }, ctx(T2)),
  },
  {
    name: "a deadline moved earlier, and one moved later",
    changes: ["situation", "observation_latest"],
    before: async () => {
      const at = "2026-10-01T12:00:00.000Z";
      await situations([lapsing(situationDraft("a"), at), lapsing(situationDraft("b"), at)]);
      await readings([lapsing(speed(80), at)]);
    },
    act: async () => {
      await situations(
        [
          lapsing(situationDraft("a"), "2026-10-01T11:00:00.000Z"),
          lapsing(situationDraft("b"), "2026-10-01T13:00:00.000Z"),
        ],
        ctx(T2),
      );
      await readings(
        [lapsing(speed(80), "2026-10-01T13:00:00.000Z")],
        ctx(T2, { complete: false }),
      );
    },
  },
  {
    name: "a newer reading, a correction of it and a moved site",
    changes: ["observation_latest"],
    before: () => readings([speed(80)]),
    act: async () => {
      await readings([speed(70, "2026-10-01T10:01:00.000Z")], ctx(T2, { complete: false }));
      await readings([speed(71, "2026-10-01T10:01:00.000Z")], ctx(T2, { complete: false }));
      const location = {
        ...(speed(0)["location"] as Rec),
        geometry: { type: "Point", coordinates: [5, 52] },
      };
      await readings(
        [speed(72, "2026-10-01T10:02:00.000Z", { location })],
        ctx(T2, { complete: false }),
      );
    },
  },
  {
    name: "a state a complete poll no longer lists",
    changes: ["observation_latest"],
    before: () => readings([los("s1", "queuing"), los("s2", "free_flow"), los("s3", "free_flow")]),
    act: () =>
      readings(
        [los("s1", "queuing"), los("s2", "free_flow")],
        ctx(T2, { complete: false, statesComplete: true }),
      ),
  },
  {
    name: "transient readings appended, and ended when no longer restated",
    changes: ["observation_latest"],
    before: () => snapshot(FIRES, { observations: [firePixel(20, 40, T1)] }, ctx(T1)),
    act: () =>
      snapshot(
        FIRES,
        { observations: [firePixel(21, 41, T1)] },
        ctx(T2, { complete: false, restatesTransient: true }),
      ),
  },
  {
    name: "a reading its provider took back",
    changes: ["observation_latest"],
    before: () => readings([speed(80)]),
    act: () =>
      snapshot(
        FLOW,
        {},
        ctx(T2, {
          complete: false,
          observationRevisions: [
            {
              featureId: `oc:feature:${FLOW}:s1`,
              property: "traffic.speed",
              measuredAt: T1,
              rank: "02",
              signature: "taken-back",
              suppressed: true,
            },
          ],
        }),
      ),
  },
  {
    name: "readings of a site an atomic candidate withdrew",
    changes: ["feature", "observation_latest"],
    before: () =>
      snapshot(FLOW, { features: [featureDraft("s1")], observations: [speed(80)] }, ctx(T1)),
    act: () => snapshot(FLOW, { features: [] }, ctx(T2, { atomicCandidate: true })),
  },
  {
    name: "single records, and an erasure",
    changes: ["situation", "feature", "offer", "observation_latest"],
    act: async () => {
      for (const draft of [situationDraft("a"), featureDraft("s1"), offerDraft("t1"), speed(80)]) {
        const written = await writeRecord(sql, { draft }, ctx(T1));
        expect(written.status, JSON.stringify(written)).not.toBe("rejected");
      }
      await publishSources(sql, [EVENTS], (publication) =>
        tombstoneRecords(
          publication,
          EVENTS,
          "situation",
          [`oc:situation:${EVENTS}:a`],
          "rights_revoked",
          ctx(T2),
        ),
      );
    },
  },
  {
    name: "a crowd reading rekeyed when its component changed",
    changes: ["observation_latest"],
    before: () => crowdReading("e5"),
    act: () =>
      publishSources(sql, [FLOW], (publication) =>
        rekeyCrowdSeries(publication, registry, [site("e5")], [site("sp95", "e5")], ctx(T2)),
      ),
  },
  {
    name: "a crowd reading whose component is gone",
    changes: ["observation_latest"],
    removes: true,
    before: () => crowdReading("e5"),
    act: () =>
      publishSources(sql, [FLOW], (publication) =>
        rekeyCrowdSeries(publication, registry, [site("e5")], [site("diesel")], ctx(T2)),
      ),
  },
  {
    name: "the sweep's expiries",
    changes: ["situation", "observation_latest"],
    before: async () => {
      await situations([lapsing(situationDraft("a"), T2)]);
      await crowdReading("e5");
      await sql`UPDATE conditions.observation_latest
        SET expires_at = ${T2}, evidence_state = 'self_reported' WHERE source_id = 'crowd'`;
    },
    act: () => sweep(),
  },
  {
    name: "the sweep's purges and lapsed transient readings",
    changes: ["situation", "observation_latest"],
    removes: true,
    before: async () => {
      await situations([situationDraft("a")]);
      await situations([], ctx(T2));
      await snapshot(FIRES, { observations: [firePixel(20, 40, T1)] }, ctx(T1));
    },
    act: () => sweep(LATER, 1),
  },
  {
    name: "a peer's copy landed, ended for its silence and brought back",
    changes: ["situation"],
    act: async () => {
      const peer = { ...ctx(T1), instanceId: "peer.example" };
      const written = await writeRecord(sql, { draft: situationDraft("p") }, peer);
      expect(written.status).toBe("created");
      const id = `oc:situation:${EVENTS}:p`;
      await publishSources(sql, [EVENTS], async (publication) => {
        await tombstoneRecords(publication, EVENTS, "situation", [id], "expired", {
          ...ctx(T2),
          byOwner: true,
          ownerRevision: 1,
        });
        await recordLapsedCopies(publication.tx, "situation", [id], T2);
      });
      const restored = await publishSources(sql, [EVENTS], (publication) =>
        restoreLapsedCopies(publication, registry, "peer.example", EVENTS, ctx(T2)),
      );
      expect(restored).toBe(1);
    },
  },
];

const visible = (changes: readonly GuardedChange[]) => changes.filter((c) => c.shows !== "nothing");
const tablesOf = (changes: readonly GuardedChange[]) =>
  [...new Set(visible(changes).map((c) => c.table))].sort();

describe("every write a reader can see is published", () => {
  it.each(FAMILIES)("$name", async ({ changes, before, act }) => {
    await before?.();
    const watched = await guard.watch(act);
    expect(watched.filter((c) => c.problem !== null)).toEqual([]);
    expect(tablesOf(watched)).toEqual([...changes].sort());
  });

  it.each(FAMILIES)("and the guard notices when it is not: $name", async (family) => {
    await family.before?.();
    const watched = await guard.without(family.removes ? "floors" : "stamps", family.act);
    const caught = watched.filter((c) => c.problem !== null);
    for (const table of family.changes) {
      expect(caught.map((c) => c.table)).toContain(table);
    }
  });

  it("notices a change without its event, and one without the lock", async () => {
    const silent = await guard.without("events", () => situations([situationDraft("a")]));
    expect(silent.map((c) => c.problem)).toEqual(["the change has no event"]);
    const unlocked = await guard.watch(
      () => sql`UPDATE conditions.situation SET certainty = 'possible',
        record = record || '{"certainty":"possible"}'`,
    );
    expect(unlocked.map((c) => c.problem)).toEqual(["the source lock is not held"]);
  });
});

describe("a write that shows nothing new", () => {
  const state = () =>
    sql`SELECT source_id, version::int AS version, repair_floor::int AS repair_floor
      FROM conditions.source_publication ORDER BY 1`;
  const events = async () => (await sql`SELECT 1 FROM conditions.federation_outbox`).length;

  it("takes no version and journals nothing", async () => {
    await situations([situationDraft("a")]);
    await snapshot(FLOW, { features: [featureDraft("s1")], observations: [speed(80)] }, ctx(T1));
    await snapshot(FIRES, { observations: [firePixel(20, 40, T1)] }, ctx(T1));
    const before = { state: await state(), events: await events() };
    const watched = await guard.watch(async () => {
      await situations([situationDraft("a")], ctx(T2));
      await snapshot(FLOW, { features: [featureDraft("s1")], observations: [speed(80)] }, ctx(T2));
      await snapshot(
        FIRES,
        { observations: [firePixel(20, 40, T1)] },
        ctx(T2, { complete: false }),
      );
      // A flag is for the reviewers alone.
      await sql`UPDATE conditions.situation SET flagged_at = ${T2}`;
    });
    expect(visible(watched)).toEqual([]);
    expect(watched.filter((c) => c.problem !== null)).toEqual([]);
    expect({ state: await state(), events: await events() }).toEqual(before);
  });

  it("strips a deleted reporter's key without a word to any reader", async () => {
    await sql`INSERT INTO conditions.reporter
      (key_id, pub_jwk, reputation_alpha, reputation_beta, entitlement_expires_at, created_at, last_active_at)
      VALUES ('key-1', '{}', 1, 1, '2025-01-01', '2025-01-01', '2025-01-01')`;
    await crowdReading("e5");
    await sql`UPDATE conditions.observation_latest
      SET reading = jsonb_set(reading, '{provenance,reporter}', '{"keyId":"key-1"}')`;
    await sql`INSERT INTO conditions.report_evidence
      (record_class, record_id, evidence_kind, actor_key_id, occurred_at)
      SELECT 'observation', crowd_record_id, 'report', 'key-1', now() FROM conditions.observation_latest`;
    const before = await state();
    const watched = await guard.watch(async () => {
      expect((await sweep(T2)).reporters).toBe(1);
    });
    expect(watched.map(({ shows, problem }) => ({ shows, problem }))).toEqual([
      { shows: "nothing", problem: null },
    ]);
    const [row] = await sql`SELECT reading #> '{provenance,reporter}' AS reporter
      FROM conditions.observation_latest`;
    expect(row).toEqual({ reporter: null });
    expect(await state()).toEqual(before);
  });
});
