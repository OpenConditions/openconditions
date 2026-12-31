import { latestOfFeatures } from "@openconditions/core";
import { FUSED_SOURCE_ID, landClaim } from "@openconditions/model";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { rekeyCrowdSeries } from "../canonical-view.js";
import { seedFederation } from "../federation-reconcile.js";
import {
  type CanonicalRow,
  LOCK_SPACES,
  lockKeys,
  refreshFlippedFusions,
  refreshFused,
  refreshOutdatedFusions,
} from "../fused-rows.js";
import { ensureObservationPartitions, retentionClasses } from "../observation-partitions.js";
import { publishSources, syncEventPublication } from "../publication.js";
import { writeRecord } from "../write-record.js";
import { writeSnapshot } from "../write-records.js";
import { goldenFacilities, polled, registry, seedSources } from "./facility-fixtures.js";

const source = "es-minetur-fuel";
const drafts = goldenFacilities().get(source)!;
const site = "oc:feature:es-minetur-fuel:15493";
const station = drafts.features.find((r) => r["id"] === site)!;
const ctx = {
  registry,
  instanceId: "test.local",
  now: "2026-09-22T12:05:00.000Z",
  complete: false,
};
let db: TestDatabase;
let sql: postgres.Sql;
let canonical: string;

beforeAll(async () => {
  db = await createTestDatabase();
  sql = db.sql;
  await sql`INSERT INTO conditions.reporter(key_id,pub_jwk,reputation_alpha,reputation_beta,entitlement_expires_at,created_at,last_active_at)
    SELECT id, '{}', 1, 1, now(), now(), now() FROM unnest(ARRAY['e5', 'other','same-voter']) AS id`;
  await ensureObservationPartitions(sql, {
    classes: retentionClasses(registry),
    now: new Date(ctx.now),
  });
});
afterAll(async () => {
  await db?.close();
});
beforeEach(async () => {
  await sql`TRUNCATE conditions.feature, conditions.feature_canonical, conditions.observation_latest,
    conditions.observation, conditions.source, conditions.source_status, conditions.federation_outbox,
    conditions.report_evidence, conditions.sub_claim, conditions.federation_subscription CASCADE`;
  await seedSources(sql, { [source]: "authoritative" });
  const result = await writeSnapshot(sql, source, drafts, ctx);
  expect(result.rejected).toEqual([]);
  const [cluster] = await sql<
    { canonical_feature_id: string }[]
  >`SELECT canonical_feature_id FROM conditions.feature_canonical
    WHERE ${site} = ANY(member_ids)`;
  canonical = cluster!.canonical_feature_id;
});

async function report(componentKey: string, minute: string) {
  const location = station["location"] as {
    geometry: { type: "Point"; coordinates: [number, number] };
  };
  const landed = landClaim(
    registry,
    {
      keyId: "GlQczzclqGJy6D0X9dNq8pSYKRfkCqszpEp5g3ZGlwY",
      claim: {
        v: 1,
        claimClass: "observation",
        subject: { featureId: canonical, componentKey },
        property: "fuel.price",
        result: { type: "money", amount: "1.879", currency: "EUR", per: "L" },
        geometry: location.geometry,
        reportedAt: `2026-09-22T12:${minute}:00.000Z`,
        nonce: `nonce-fuel-${componentKey}-${minute}-001`,
      },
    },
    {
      instanceId: ctx.instanceId,
      now: ctx.now,
      attribution: { provider: "OpenConditions contributors", license: "CC0-1.0" },
      resolveFeature: (featureId) => ({ featureId, componentKey, location: location as never }),
    },
  );
  if (!landed.ok) throw new Error(JSON.stringify(landed.issues));
  const result = await writeRecord(sql, { draft: landed.draft }, ctx);
  expect(result.status).toBe("updated");
  const id = landed.draft["id"] as string;
  await sql`UPDATE conditions.observation_latest SET evidence_state='self_reported', confidence_score=0.5
    WHERE crowd_record_id = ${id}`;
  return id;
}

async function reportedComponents(timeOf: (key: string) => string) {
  for (const key of ["e5", "other"]) {
    const id = await report(key, timeOf(key));
    await sql`INSERT INTO conditions.report_evidence(record_class,record_id,evidence_kind,actor_key_id,occurred_at)
      VALUES ('observation',${id},'report',${key},now())`;
    await sql`INSERT INTO conditions.sub_claim(id,subject_class,subject_id,claim_type,key_id,signature,created_at)
      VALUES (${key},'observation',${id},'confirm','same-voter','signed',now())`;
  }
  const a = { featureId: site, key: "e5" };
  const b = { featureId: site, key: "other" };
  const old: CanonicalRow = {
    canonicalFeatureId: canonical,
    survivorId: site,
    memberIds: [site],
    components: [a, b].map((member) => ({
      kind: "fuel_product",
      key: member.key,
      members: [member],
    })),
  };
  return { old, a, b };
}

it.each([true, false])(
  "retains the newer crowd row, its history, votes and evidence (mover newer = %s)",
  async (moverNewer) => {
    const { old, a, b } = await reportedComponents((key) =>
      (key === "other") === moverNewer ? "04" : "01",
    );
    const winner = moverNewer ? "other" : "e5";
    const [kept] = await sql`SELECT series_id FROM conditions.observation_latest
    WHERE source_id='crowd' AND component_key = ${winner}`;
    const next = { ...old, components: [{ kind: "fuel_product", key: "e5", members: [a, b] }] };
    const counts = await publishSources(sql, ["crowd"], (publication) =>
      rekeyCrowdSeries(publication, registry, [old], [next], ctx),
    );
    expect(counts).toEqual({ moved: moverNewer ? 1 : 0, dropped: 1 });
    const rows = await sql`SELECT l.series_id, l.component_key, e.actor_key_id, v.id AS vote
    FROM conditions.observation_latest l
    JOIN conditions.observation h USING (series_id)
    JOIN conditions.report_evidence e ON e.record_id=l.crowd_record_id
    JOIN conditions.sub_claim v ON v.subject_id=l.crowd_record_id
    WHERE l.source_id='crowd'`;
    expect(rows).toEqual([{ ...kept, component_key: "e5", actor_key_id: winner, vote: winner }]);
    expect(await sql`SELECT 1 FROM conditions.report_evidence`).toHaveLength(1);
    expect(await sql`SELECT 1 FROM conditions.sub_claim`).toHaveLength(1);
  },
);

it("moves both sets of votes when two crowd components swap keys at the same instant", async () => {
  const { old, a, b } = await reportedComponents(() => "04");
  const next = {
    ...old,
    components: [
      { kind: "fuel_product", key: "e5", members: [b] },
      { kind: "fuel_product", key: "other", members: [a] },
    ],
  };
  expect(
    await publishSources(sql, ["crowd"], (publication) =>
      rekeyCrowdSeries(publication, registry, [old], [next], ctx),
    ),
  ).toEqual({
    moved: 2,
    dropped: 0,
  });
  const rows = await sql`SELECT l.component_key, e.actor_key_id, v.id AS vote
    FROM conditions.observation_latest l
    JOIN conditions.report_evidence e ON e.record_id=l.crowd_record_id
    JOIN conditions.sub_claim v ON v.subject_id=l.crowd_record_id
    WHERE l.source_id='crowd' ORDER BY l.component_key`;
  expect(rows).toEqual([
    { component_key: "e5", actor_key_id: "other", vote: "other" },
    { component_key: "other", actor_key_id: "e5", vote: "e5" },
  ]);
});

it("recovers after a partially committed refresh and a reversal to the previous restriction", async () => {
  const opts = { registry, instanceId: ctx.instanceId, now: () => ctx.now, batchSize: 1 };
  const restrict = (value: boolean) =>
    sql`UPDATE conditions.source SET restricted=${value} WHERE id=${source}`;
  await restrict(true);
  await refreshOutdatedFusions(sql, opts);
  await restrict(false);
  const stop = new AbortController();
  const partial = await refreshOutdatedFusions(sql, {
    ...opts,
    signal: stop.signal,
    onBatch: () => stop.abort(),
  });
  expect(partial).toMatchObject({ total: 2, features: 1, settled: [] });
  const published = () => sql`SELECT 1 FROM conditions.observation_latest WHERE fused_public`;
  expect((await published()).length).toBeGreaterThan(0);
  await restrict(true);
  expect((await refreshOutdatedFusions(sql, opts)).settled).toEqual([source]);
  expect(await published()).toHaveLength(0);
  expect((await refreshOutdatedFusions(sql, opts)).sources).toEqual([]);
});

it("withholds a crowd price as soon as the source providing its location becomes restricted", async () => {
  await sql`DELETE FROM conditions.observation_latest WHERE source_id=${source}`;
  await report("e5", "01");
  await sql.begin((tx) => refreshFused(tx, registry, [{ featureId: canonical }], ctx));
  expect(
    await sql`SELECT fused_location_source FROM conditions.observation_latest
    WHERE source_id=${FUSED_SOURCE_ID} AND feature_id=${canonical}`,
  ).toEqual([{ fused_location_source: source }]);
  const read = async (scope: "operator" | "public") =>
    (
      await latestOfFeatures(
        { execute: (q, p) => sql.unsafe(q, p as never[]) as never },
        { registry, features: [{ id: canonical }], canonical: true, scope, at: new Date(ctx.now) },
      )
    ).get(canonical) ?? [];
  expect(await read("public")).toMatchObject([
    { source: FUSED_SOURCE_ID, contributors: ["crowd"] },
  ]);
  await sql`UPDATE conditions.source SET restricted=true WHERE id=${source}`;
  expect(await read("public")).toEqual([]);
  expect(await read("operator")).toMatchObject([
    { source: FUSED_SOURCE_ID, contributors: ["crowd"] },
  ]);
});

it("switches from a feed to a crowd price at the exact end of the freshness window", async () => {
  await report("e5", "01");
  const from = "2026-09-22T12:04:59.999Z";
  await polled(sql, source, "2026-09-22T11:50:00Z");
  const contributors = () => sql`SELECT fused_sources FROM conditions.observation_latest
    WHERE source_id=${FUSED_SOURCE_ID} AND feature_id=${canonical} AND component_key='e5'`;
  await sql.begin((tx) =>
    refreshFused(tx, registry, [{ featureId: canonical }], { ...ctx, now: from }),
  );
  expect(await contributors()).toEqual([{ fused_sources: [source] }]);
  expect(
    await refreshFlippedFusions(sql, registry, { from, to: ctx.now, instanceId: ctx.instanceId }),
  ).toBe(1);
  expect(await contributors()).toEqual([{ fused_sources: ["crowd"] }]);
});

it("rechecks membership after waiting for a relink, and refreshes the new cluster under its lock", async () => {
  const replacement = `oc:feature:test.local:${"f".repeat(64)}`;
  let refresh: Promise<unknown> | undefined;
  await sql.begin(async (tx) => {
    await lockKeys(tx, LOCK_SPACES.fused, [canonical, replacement]);
    await tx`UPDATE conditions.feature_canonical SET canonical_feature_id=${replacement}
      WHERE canonical_feature_id=${canonical}`;
    await tx`DELETE FROM conditions.observation_latest WHERE source_id=${FUSED_SOURCE_ID}
      AND feature_id=${canonical}`;
    refresh = sql.begin(async (writer) => {
      await refreshFused(writer, registry, [{ featureId: site }], ctx);
      const locks = await writer`SELECT 1 FROM pg_locks WHERE locktype='advisory'
        AND granted AND pid=pg_backend_pid() AND classid=2 AND objid=(hashtext(${replacement}) & 1023)::oid`;
      expect(locks).toHaveLength(1);
    });
    await expect
      .poll(
        async () =>
          (
            await tx`SELECT 1 FROM pg_locks WHERE locktype='advisory'
        AND NOT granted AND classid=2 AND objid=(hashtext(${canonical}) & 1023)::oid
        AND database=(SELECT oid FROM pg_database WHERE datname=current_database())`
          ).length,
        { timeout: 5000 },
      )
      .toBe(1);
  });
  await refresh;
  const ids =
    await sql`SELECT DISTINCT feature_id FROM conditions.observation_latest WHERE source_id=${FUSED_SOURCE_ID}
    AND feature_id IN (${canonical},${replacement})`;
  expect(ids).toEqual([{ feature_id: replacement }]);
});

it("counts a committed seed page if the next transaction times out", async () => {
  await syncEventPublication(sql, ["feature"]);
  let started = 0;
  const interrupted = new Proxy(sql, {
    get(target, key, receiver) {
      if (key !== "begin") return Reflect.get(target, key, receiver);
      return (fn: (tx: postgres.TransactionSql) => Promise<unknown>) =>
        target.begin(async (tx) => {
          if (++started === 2) await tx`DO $$ BEGIN RAISE lock_not_available; END $$`;
          return fn(tx);
        });
    },
  });
  expect(await seedFederation(interrupted, { batchSize: 1 })).toEqual({
    journalled: 1,
    busy: [source],
  });
  expect(await sql`SELECT 1 FROM conditions.federation_outbox`).toHaveLength(1);
  expect(await seedFederation(sql, { batchSize: 1 })).toEqual({ journalled: 1, busy: [] });
});
