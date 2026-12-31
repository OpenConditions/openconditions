import { FUSED_PUBLIC_SOURCE_ID, FUSED_SOURCE_ID, isFusedSourceId } from "@openconditions/model";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { type LatestReading, latestOfFeatures, offersOfFeatures } from "../feature-expand.js";
import type { QueryRunner } from "../query-runner.js";

type Rec = Record<string, unknown>;

/**
 * One fuel station two sources describe, a public register and a restricted
 * mirror, linked into one canonical feature. Both price E5, which the fused
 * row on the canonical feature holds, and the public fusion beside it holds
 * the register's price alone; only the register prices diesel, which
 * the canonical view keys under the register's prefix. A second station of
 * the register stands alone.
 */
const AT = new Date("2026-09-22T12:00:00.000Z");
const PUBLIC = "es-register";
const RESTRICTED = "es-mirror";
const STATION = `oc:feature:${PUBLIC}:1`;
const TWIN = `oc:feature:${RESTRICTED}:1`;
const LONE = `oc:feature:${PUBLIC}:2`;
const CANONICAL = "oc:feature:test.local:c1";

let db: TestDatabase;
let sql: postgres.Sql;
let calls = 0;
let runner: QueryRunner;

const price = (amount: string) => ({ type: "money", amount, currency: "EUR", per: "L" });

/** The registry's word on the one property here: a price is kept as its changes. */
const registry = {
  property: (code: string) =>
    code === "fuel.price" ? ({ retention: { changeOnly: true } } as never) : undefined,
};

interface Reading {
  id: string;
  source: string;
  featureId: string;
  componentKey?: string;
  amount: string;
  license?: string;
  fusedSources?: string[];
  fusedPublic?: boolean;
  expiresAt?: string;
  validUntil?: string;
  accessMode?: string;
  mergedSources?: string[];
  at?: string;
}

async function insertReading(r: Reading): Promise<void> {
  const subject = {
    kind: "feature",
    featureId: r.featureId,
    ...(r.componentKey === undefined ? {} : { componentKey: r.componentKey }),
  };
  const template = {
    class: "observation",
    kind: "observation",
    property: "fuel.price",
    subject,
    provenance: {
      origin: isFusedSourceId(r.source) ? "derived" : "feed",
      sourceId: r.source,
      ...(r.accessMode === undefined ? {} : { accessMode: r.accessMode }),
      attribution: { provider: r.source, license: r.license ?? "CC-BY-4.0" },
      ...(r.mergedSources === undefined
        ? {}
        : {
            mergedSources: r.mergedSources.map((source) => ({
              source,
              recordId: `${r.id}:${source}`,
              attribution: { provider: source, license: r.license ?? "CC-BY-4.0" },
            })),
          }),
    },
  };
  const reading = {
    id: r.id,
    result: price(r.amount),
    phenomenonTime: { instant: r.at ?? "2026-09-22T11:00:00.000Z" },
    ...(r.validUntil === undefined ? {} : { validUntil: r.validUntil }),
  };
  const subjectKey = `feature:${r.featureId}${r.componentKey === undefined ? "" : `#${r.componentKey}`}`;
  // No source publishes a fused reading, so it has no version.
  const version = r.source.startsWith("@") ? null : 1;
  await sql`
    INSERT INTO conditions.observation_latest
      (publication_version, selection_version, deadline_version,
        subject_key, property, source_id, subject_kind, feature_id, component_key, reading,
       template, template_hash, access_mode, result_type, effective_from, since_at, fused_sources,
       fused_public, fused_location_source, expires_at)
    VALUES (${version}, ${version}, ${version}, ${subjectKey}, 'fuel.price', ${r.source}, 'feature', ${r.featureId},
            ${r.componentKey ?? null}, ${sql.json(reading)}, ${sql.json(template)}, ${r.id}, 'bulk',
            'money', '2026-09-22T11:00:00Z', '2026-09-22T11:00:00Z', ${r.fusedSources ?? null},
            ${r.fusedPublic ?? null}, ${r.fusedPublic ? PUBLIC : null}, ${r.expiresAt ?? null})`;
}

async function insertOffer(o: {
  id: string;
  source: string;
  subjectId: string;
  componentKey?: string;
  validTo?: string;
}): Promise<void> {
  const record = {
    id: o.id,
    class: "offer",
    subject: {
      class: "feature",
      id: o.subjectId,
      ...(o.componentKey === undefined ? {} : { componentKey: o.componentKey }),
    },
    provenance: { sourceId: o.source, attribution: { provider: o.source, license: "CC-BY-4.0" } },
  };
  await sql`
    INSERT INTO conditions.offer
      (publication_version, selection_version, deadline_version,
        id, record, canonical_id, kind, domain, temporality, source_id, source_record_id, origin,
       access_mode, privacy_class, instance_id, revision, recorded_at, content_hash, fetched_at,
       subject_class, subject_id, component_key, currency, valid_to)
    VALUES (1, 1, 1, ${o.id}, ${sql.json(record)}, ${o.id}, 'fuel_tariff', 'facilities', 'static',
            ${o.source}, ${o.id}, 'feed', 'bulk', 'authoritative', 'test.local', 1,
            '2026-09-22T11:00:00Z', ${o.id}, '2026-09-22T11:00:00Z', 'feature', ${o.subjectId},
            ${o.componentKey ?? null}, 'EUR', ${o.validTo ?? null})`;
}

const STATION_E5 = `oc:observation:${PUBLIC}:e5`;
const TWIN_E5 = `oc:observation:${RESTRICTED}:e5`;

beforeAll(async () => {
  db = await createTestDatabase({ pool: { max: 2, onnotice: () => {} } });
  sql = db.sql;
  runner = {
    execute: async <T>(query: string, params?: unknown[]) => {
      calls++;
      return (await sql.unsafe(query, params as never)) as T;
    },
  };
  for (const [id, restricted] of [
    [PUBLIC, false],
    [RESTRICTED, true],
  ] as const) {
    await sql`
      INSERT INTO conditions.source
        (id, domain, format, product, access_mode, tier, operator, license, attribution,
         restricted, cadence_sec, freshness_window_sec)
      VALUES (${id}, 'fuel', 'test', 'fuel', 'bulk', 'authoritative', ${id}, 'CC-BY-4.0', ${id},
              ${restricted}, 300, 900)`;
  }
  await sql`
    INSERT INTO conditions.feature_canonical
      (canonical_feature_id, survivor_id, member_ids, components, computed_at)
    VALUES (${CANONICAL}, ${STATION}, ${[STATION, TWIN]}, ${sql.json([
      {
        key: "e5",
        kind: "fuel_grade",
        members: [
          { featureId: STATION, key: "e5" },
          { featureId: TWIN, key: "e5" },
        ],
      },
      {
        key: `${PUBLIC}/diesel`,
        kind: "fuel_grade",
        members: [{ featureId: STATION, key: "diesel" }],
      },
    ])}, ${AT.toISOString()})`;
  await insertReading({
    id: STATION_E5,
    source: PUBLIC,
    featureId: STATION,
    componentKey: "e5",
    amount: "1.700",
  });
  await insertReading({
    id: `oc:observation:${PUBLIC}:diesel`,
    source: PUBLIC,
    featureId: STATION,
    componentKey: "diesel",
    amount: "1.600",
    validUntil: "2026-09-22T18:00:00.000Z",
  });
  await insertReading({
    id: `oc:observation:${PUBLIC}:lpg`,
    source: PUBLIC,
    featureId: STATION,
    componentKey: "lpg",
    amount: "0.900",
    expiresAt: "2026-09-22T11:30:00.000Z",
  });
  await insertReading({
    id: TWIN_E5,
    source: RESTRICTED,
    featureId: TWIN,
    componentKey: "e5",
    amount: "1.720",
  });
  await insertReading({
    id: "oc:observation:test.local:fused-e5",
    source: FUSED_SOURCE_ID,
    featureId: CANONICAL,
    componentKey: "e5",
    amount: "1.720",
    fusedSources: [RESTRICTED, PUBLIC],
    fusedPublic: false,
  });
  // The public fusion beside it has the same record id: the id names no source.
  await insertReading({
    id: "oc:observation:test.local:fused-e5",
    source: FUSED_PUBLIC_SOURCE_ID,
    featureId: CANONICAL,
    componentKey: "e5",
    amount: "1.700",
    fusedSources: [PUBLIC],
    fusedPublic: true,
  });
  await insertReading({
    id: `oc:observation:${PUBLIC}:lone`,
    source: PUBLIC,
    featureId: LONE,
    amount: "1.650",
  });
  await insertOffer({ id: `oc:offer:${PUBLIC}:wash`, source: PUBLIC, subjectId: STATION });
  await insertOffer({
    id: `oc:offer:${PUBLIC}:e5-card`,
    source: PUBLIC,
    subjectId: STATION,
    componentKey: "e5",
  });
  await insertOffer({ id: `oc:offer:${RESTRICTED}:club`, source: RESTRICTED, subjectId: TWIN });
  await insertOffer({
    id: `oc:offer:${PUBLIC}:ended`,
    source: PUBLIC,
    subjectId: LONE,
    validTo: "2026-09-22T10:00:00.000Z",
  });
});

afterAll(async () => {
  await db?.close();
}, 30_000);

const byKey = (readings: readonly LatestReading[] | undefined) =>
  Object.fromEntries((readings ?? []).map((r) => [r.componentKey ?? "", r]));

describe("latestOfFeatures", () => {
  test("bounds both membership checks to the requested ID only on single-feature reads", async () => {
    const statements: string[] = [];
    const capture: QueryRunner = {
      execute<T>(query: string, params?: unknown[]) {
        statements.push(query);
        return runner.execute<T>(query, params);
      },
    };
    const read = (...ids: string[]) =>
      latestOfFeatures(capture, {
        registry,
        features: ids.map((id) => ({ id })),
        canonical: false,
        scope: "operator",
        at: AT,
      });

    // The station stopped selling E5, but its series remains. The twin has no feature row.
    await sql`
      INSERT INTO conditions.feature
        (publication_version, selection_version, deadline_version,
        id, record, canonical_id, kind, domain, temporality, source_id, source_record_id, origin,
         access_mode, privacy_class, instance_id, revision, recorded_at, content_hash, fetched_at, lifecycle)
      VALUES (1, 1, 1, ${STATION}, ${sql.json({ id: STATION, components: [{ key: "diesel" }] })}, ${STATION},
              'fuel_station', 'fuel', 'static', ${PUBLIC}, '1', 'feed', 'bulk', 'authoritative',
              'test.local', 1, now(), 'h', now(), 'operational')`;
    try {
      const single = await read(STATION);
      const page = await read(STATION, TWIN);
      expect(single.get(STATION)?.map((r) => r.componentKey)).toEqual(["diesel"]);
      expect(page.get(STATION)).toEqual(single.get(STATION));
      expect(page.get(TWIN)?.map((r) => r.componentKey)).toEqual(["e5"]);
      expect((await read(TWIN)).get(TWIN)).toEqual(page.get(TWIN));
      // Repeating the page array inside the subqueries can make wide reads much slower.
      expect(statements[0]).toContain("l.feature_id = ANY($2::text[])");
      expect(statements[0]?.match(/f\.id = ANY\(\$2::text\[\]\)/g) ?? []).toHaveLength(2);
      expect(statements[1]).not.toContain("f.id = ANY");
    } finally {
      await sql`DELETE FROM conditions.feature WHERE id = ${STATION}`;
    }
  });

  test("returns each feature's latest readings, component keys included, in one query", async () => {
    calls = 0;
    const latest = await latestOfFeatures(runner, {
      registry,
      features: [{ id: STATION }, { id: TWIN }, { id: LONE }],
      canonical: false,
      scope: "operator",
      at: AT,
    });
    expect(calls).toBe(1);
    const station = byKey(latest.get(STATION));
    expect(Object.keys(station).sort()).toEqual(["diesel", "e5"]);
    expect(station["diesel"]).toEqual({
      property: "fuel.price",
      componentKey: "diesel",
      result: price("1.600"),
      phenomenonTime: { instant: "2026-09-22T11:00:00.000Z" },
      validUntil: "2026-09-22T18:00:00.000Z",
      source: PUBLIC,
      provenance: { sourceId: PUBLIC, attribution: { provider: PUBLIC, license: "CC-BY-4.0" } },
    });
    expect(latest.get(TWIN)).toEqual([expect.objectContaining({ source: RESTRICTED })]);
    expect(latest.get(LONE)).toEqual([
      expect.not.objectContaining({ componentKey: expect.anything() }),
    ]);
  });

  test("in canonical mode a fused reading stands in for its members' readings", async () => {
    calls = 0;
    const latest = await latestOfFeatures(runner, {
      registry,
      features: [{ id: CANONICAL, memberIds: [STATION, TWIN] }],
      canonical: true,
      scope: "operator",
      at: AT,
    });
    // The canonical components, then the readings.
    expect(calls).toBe(2);
    const readings = latest.get(CANONICAL)!;
    expect(readings).toHaveLength(2);
    expect(byKey(readings)["e5"]).toMatchObject({
      source: FUSED_SOURCE_ID,
      result: price("1.720"),
      contributors: [RESTRICTED, PUBLIC],
    });
    expect(byKey(readings)[`${PUBLIC}/diesel`]).not.toHaveProperty("contributors");
    expect(byKey(readings)[`${PUBLIC}/diesel`]).toMatchObject({
      source: PUBLIC,
      componentKey: `${PUBLIC}/diesel`,
    });
  });

  test("reads no canonical components the caller already holds", async () => {
    calls = 0;
    const latest = await latestOfFeatures(runner, {
      registry,
      features: [
        {
          id: CANONICAL,
          memberIds: [STATION],
          components: [{ key: "gasoil", members: [{ featureId: STATION, key: "diesel" }] }],
        },
      ],
      canonical: true,
      scope: "operator",
      at: AT,
    });
    expect(calls).toBe(1);
    expect(byKey(latest.get(CANONICAL))["gasoil"]).toMatchObject({ source: PUBLIC });
  });

  test("expand=latest in public scope stands in the public fusion for the members", async () => {
    calls = 0;
    const latest = await latestOfFeatures(runner, {
      registry,
      features: [{ id: CANONICAL, memberIds: [STATION] }],
      canonical: true,
      scope: "public",
      at: AT,
    });
    expect(calls).toBe(2);
    const e5 = (latest.get(CANONICAL) ?? []).filter((r) => r.componentKey === "e5");
    expect(e5).toEqual([
      {
        property: "fuel.price",
        componentKey: "e5",
        result: price("1.700"),
        phenomenonTime: { instant: "2026-09-22T11:00:00.000Z" },
        source: FUSED_PUBLIC_SOURCE_ID,
        provenance: {
          sourceId: FUSED_PUBLIC_SOURCE_ID,
          attribution: { provider: FUSED_PUBLIC_SOURCE_ID, license: "CC-BY-4.0" },
        },
        contributors: [PUBLIC],
      },
    ]);
    // Only a fused reading of public contributors is ever served in public scope.
    expect((latest.get(CANONICAL) ?? []).flatMap((r) => r.contributors ?? [])).not.toContain(
      RESTRICTED,
    );
  });

  test.each([null, "unknown", RESTRICTED])(
    "withholds a public fusion whose location source %s is missing or restricted",
    async (source) => {
      const setLocation = (id: string | null) => sql`UPDATE conditions.observation_latest
        SET fused_location_source = ${id} WHERE source_id = ${FUSED_PUBLIC_SOURCE_ID} AND feature_id = ${CANONICAL}`;
      await setLocation(source);
      try {
        const latest = await latestOfFeatures(runner, {
          registry,
          features: [{ id: CANONICAL, memberIds: [STATION] }],
          canonical: true,
          scope: "public",
          at: AT,
        });
        expect(byKey(latest.get(CANONICAL))["e5"]).toMatchObject({ source: PUBLIC });
      } finally {
        await setLocation(PUBLIC);
      }
    },
  );

  test("honours public scope: a withheld fused reading gives way to the public member's", async () => {
    const latest = await latestOfFeatures(runner, {
      registry,
      features: [{ id: CANONICAL, memberIds: [STATION] }],
      canonical: true,
      scope: "public",
      at: AT,
      // The licence gate withholds the public fusion: the member's own reading stands.
      egress: (records) =>
        records.filter((r) => (r["provenance"] as Rec)["sourceId"] !== FUSED_PUBLIC_SOURCE_ID),
    });
    const e5 = (latest.get(CANONICAL) ?? []).filter((r) => r.componentKey === "e5");
    expect(e5).toEqual([expect.objectContaining({ source: PUBLIC, result: price("1.700") })]);
    const perSource = await latestOfFeatures(runner, {
      registry,
      features: [{ id: TWIN }],
      canonical: false,
      scope: "public",
      at: AT,
    });
    expect(perSource.get(TWIN)).toEqual([]);
  });

  test("runs every row through the egress before a fused reading stands in", async () => {
    const latest = await latestOfFeatures(runner, {
      registry,
      features: [{ id: CANONICAL, memberIds: [STATION, TWIN] }],
      canonical: true,
      scope: "operator",
      at: AT,
      egress: (records) =>
        records.filter((r) => (r["provenance"] as Rec)["sourceId"] !== FUSED_SOURCE_ID),
    });
    const e5 = (latest.get(CANONICAL) ?? []).filter((r) => r.componentKey === "e5");
    expect(e5.map((r) => r.source).sort()).toEqual([RESTRICTED, PUBLIC].sort());
  });
});

describe("latestOfFeatures: validity of a polled feed's change-only readings", () => {
  const POLLED = "fr-polled";
  const STOPPED = "fr-stopped";
  const SITE = `oc:feature:${POLLED}:1`;
  const IDLE = `oc:feature:${STOPPED}:1`;
  const PAIR = "oc:feature:test.local:c2";
  const ago = (sec: number) => new Date(AT.getTime() - sec * 1000).toISOString();
  const THREE_DAYS = 3 * 86400;

  beforeAll(async () => {
    for (const [id, lastSuccess] of [
      [POLLED, ago(120)],
      [STOPPED, ago(7200)],
    ] as const) {
      await sql`
        INSERT INTO conditions.source
          (id, domain, format, product, access_mode, tier, operator, license, attribution,
           cadence_sec, freshness_window_sec)
        VALUES (${id}, 'fuel', 'test', 'fuel', 'bulk', 'authoritative', ${id}, 'CC-BY-4.0', ${id},
                300, 900)`;
      await sql`
        INSERT INTO conditions.source_status
          (source, last_success_at, accepted_finished_at, accepted_cadence_sec,
           accepted_slowest_cadence_sec, accepted_freshness_window_sec)
        VALUES (${id}, ${lastSuccess}, ${lastSuccess}, 300, 300, 900)`;
    }
    await sql`
      INSERT INTO conditions.feature_canonical
        (canonical_feature_id, survivor_id, member_ids, components, computed_at)
      VALUES (${PAIR}, ${SITE}, ${[SITE, IDLE]}, ${sql.json([
        {
          key: "e5",
          kind: "fuel_grade",
          members: [
            { featureId: SITE, key: "e5" },
            { featureId: IDLE, key: "e5" },
          ],
        },
      ])}, ${AT.toISOString()})`;
    for (const [source, featureId] of [
      [POLLED, SITE],
      [STOPPED, IDLE],
    ] as const) {
      await insertReading({
        id: `oc:observation:${source}:e5`,
        source,
        featureId,
        componentKey: "e5",
        amount: "1.700",
        accessMode: "bulk",
        at: ago(THREE_DAYS),
      });
    }
    await insertReading({
      id: `oc:observation:${POLLED}:diesel`,
      source: POLLED,
      featureId: SITE,
      componentKey: "diesel",
      amount: "1.600",
      accessMode: "bulk",
      validUntil: "2026-09-22T18:00:00.000Z",
    });
    await insertReading({
      id: "oc:observation:test.local:fused-pair-e5",
      source: FUSED_SOURCE_ID,
      featureId: PAIR,
      componentKey: "e5",
      amount: "1.700",
      accessMode: "bulk",
      at: ago(THREE_DAYS),
      fusedSources: [STOPPED, POLLED],
      mergedSources: [STOPPED, POLLED],
      fusedPublic: true,
    });
  });

  test("a reading of a source that polled two minutes ago is valid, however old its time", async () => {
    const latest = await latestOfFeatures(runner, {
      registry,
      features: [{ id: SITE }, { id: IDLE }],
      canonical: false,
      scope: "operator",
      at: AT,
    });
    const site = byKey(latest.get(SITE));
    expect(site["e5"]).toMatchObject({
      phenomenonTime: { instant: ago(THREE_DAYS) },
      validUntil: new Date(AT.getTime() - 120_000 + 1800_000).toISOString(),
    });
    // A reading that states its own validity keeps it.
    expect(site["diesel"]?.validUntil).toBe("2026-09-22T18:00:00.000Z");
    // A source whose last success aged past the window reads stale.
    const idle = byKey(latest.get(IDLE))["e5"]!;
    expect(Date.parse(idle.validUntil!)).toBeLessThan(AT.getTime());
    expect(idle.validUntil).toBe(new Date(AT.getTime() - 7200_000 + 1800_000).toISOString());
  });

  test("a poll that ran long is dated by when it finished, not when it began", async () => {
    // The status poll began 40 minutes back and committed a minute ago.
    await sql`UPDATE conditions.source_status
      SET last_success_at = ${ago(2400)}, accepted_finished_at = ${ago(60)}
      WHERE source = ${POLLED}`;
    try {
      const latest = await latestOfFeatures(runner, {
        registry,
        features: [{ id: SITE }],
        canonical: false,
        scope: "operator",
        at: AT,
      });
      expect(byKey(latest.get(SITE))["e5"]?.validUntil).toBe(
        new Date(AT.getTime() - 60_000 + 1800_000).toISOString(),
      );
    } finally {
      await sql`UPDATE conditions.source_status
        SET last_success_at = ${ago(120)}, accepted_finished_at = ${ago(120)}
        WHERE source = ${POLLED}`;
    }
  });

  test("a reading holds for the interval its poll was accepted at, not for one edited since", async () => {
    const validUntil = async () =>
      byKey(
        (
          await latestOfFeatures(runner, {
            registry,
            features: [{ id: SITE }],
            canonical: false,
            scope: "operator",
            at: AT,
          })
        ).get(SITE),
      )["e5"]?.validUntil;
    const accepted = (cadence: number) => sql`
      UPDATE conditions.source_status SET accepted_cadence_sec = ${cadence},
             accepted_slowest_cadence_sec = ${cadence} WHERE source = ${POLLED}`;
    const heldFor = (sec: number) => new Date(AT.getTime() - 120_000 + sec * 1000).toISOString();
    try {
      // The catalogue now says half an hour; the poll was accepted at ten minutes, then at fifteen.
      await sql`UPDATE conditions.source SET cadence_sec = 1800 WHERE id = ${POLLED}`;
      await accepted(600);
      expect(await validUntil()).toBe(heldFor(1800));
      await accepted(900);
      expect(await validUntil()).toBe(heldFor(1800));
      // The first success at the new interval is what makes it count.
      await accepted(1800);
      expect(await validUntil()).toBe(heldFor(3600));
      // Edited back, the last success still promised an hour.
      await sql`UPDATE conditions.source SET cadence_sec = 300 WHERE id = ${POLLED}`;
      expect(await validUntil()).toBe(heldFor(3600));
    } finally {
      await sql`UPDATE conditions.source SET cadence_sec = 300 WHERE id = ${POLLED}`;
      await accepted(300);
    }
  });

  test("a peer's reading holds from when this instance last received its source from that peer", async () => {
    const PEER_SITE = `oc:feature:${POLLED}:peer`;
    const STALE_PEER_SITE = `oc:feature:${STOPPED}:peer`;
    const peerReading = async (source: string, featureId: string) => {
      const template = {
        class: "observation",
        kind: "observation",
        property: "fuel.price",
        subject: { kind: "feature", featureId, componentKey: "e5" },
        provenance: {
          origin: "feed",
          sourceId: source,
          accessMode: "bulk",
          instanceId: "peer.example",
          originChain: [{ instanceId: "peer.example", receivedAt: ago(60) }],
          attribution: { provider: source, license: "CC-BY-4.0" },
        },
      };
      const reading = {
        id: `oc:observation:${source}:peer-e5`,
        result: price("1.710"),
        phenomenonTime: { instant: ago(THREE_DAYS) },
      };
      await sql`
        INSERT INTO conditions.observation_latest
          (publication_version, selection_version, deadline_version,
        subject_key, property, source_id, subject_kind, feature_id, component_key, reading,
           template, template_hash, access_mode, result_type, effective_from, since_at)
        VALUES (1, 1, 1, ${`feature:${featureId}#e5`}, 'fuel.price', ${source}, 'feature', ${featureId}, 'e5',
                ${sql.json(reading)}, ${sql.json(template)}, ${`peer-${source}`}, 'bulk', 'money',
                ${ago(THREE_DAYS)}, ${ago(THREE_DAYS)})`;
    };
    await peerReading(POLLED, PEER_SITE);
    await peerReading(STOPPED, STALE_PEER_SITE);
    // POLLED is also polled here, two minutes ago: that is not the peer's polling.
    await sql`
      INSERT INTO conditions.federation_source_receipt (peer_instance_id, source_id, last_received_at)
      VALUES ('peer.example', ${POLLED}, ${ago(600)}), ('peer.example', ${STOPPED}, ${ago(7200)})`;
    try {
      const latest = await latestOfFeatures(runner, {
        registry,
        features: [{ id: PEER_SITE }, { id: STALE_PEER_SITE }],
        canonical: false,
        scope: "operator",
        at: AT,
      });
      expect(byKey(latest.get(PEER_SITE))["e5"]?.validUntil).toBe(
        new Date(AT.getTime() - 600_000 + 1800_000).toISOString(),
      );
      expect(byKey(latest.get(STALE_PEER_SITE))["e5"]?.validUntil).toBe(
        new Date(AT.getTime() - 7200_000 + 1800_000).toISOString(),
      );
    } finally {
      await sql`DELETE FROM conditions.federation_source_receipt`;
      await sql`DELETE FROM conditions.observation_latest
        WHERE feature_id IN (${PEER_SITE}, ${STALE_PEER_SITE})`;
    }
  });

  test("a fused reading is valid as long as the latest of its contributors", async () => {
    const latest = await latestOfFeatures(runner, {
      registry,
      features: [{ id: PAIR, memberIds: [SITE, IDLE] }],
      canonical: true,
      scope: "operator",
      at: AT,
    });
    expect(byKey(latest.get(PAIR))["e5"]).toMatchObject({
      source: FUSED_SOURCE_ID,
      validUntil: new Date(AT.getTime() - 120_000 + 1800_000).toISOString(),
    });
  });
});

describe("offersOfFeatures", () => {
  const ids = (records: readonly Rec[] | undefined) =>
    (records ?? []).map((r) => r["id"] as string).sort();

  test("returns the live offers of a feature and its components", async () => {
    const offers = await offersOfFeatures(runner, {
      features: [{ id: STATION }, { id: LONE }],
      scope: "operator",
      at: AT,
    });
    expect(ids(offers.get(STATION))).toEqual([
      `oc:offer:${PUBLIC}:e5-card`,
      `oc:offer:${PUBLIC}:wash`,
    ]);
    expect(offers.get(LONE)).toEqual([]);
  });

  test("returns a canonical feature's members' offers, and honours public scope", async () => {
    const all = await offersOfFeatures(runner, {
      features: [{ id: CANONICAL, memberIds: [STATION, TWIN] }],
      scope: "operator",
      at: AT,
    });
    expect(ids(all.get(CANONICAL))).toHaveLength(3);
    const shown = await offersOfFeatures(runner, {
      features: [{ id: CANONICAL, memberIds: [STATION, TWIN] }],
      scope: "public",
      at: AT,
    });
    expect(ids(shown.get(CANONICAL))).toEqual([
      `oc:offer:${PUBLIC}:e5-card`,
      `oc:offer:${PUBLIC}:wash`,
    ]);
  });
});
