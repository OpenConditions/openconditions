import { publicVerif } from "@cloudflare/privacypass-ts";
import {
  generateReporterKey,
  type ObservationClaim,
  signReport,
} from "@openconditions/contrib-core";
import { observationId } from "@openconditions/model";
import {
  ensureObservationPartitions,
  retentionClasses,
  writeSnapshot,
} from "@openconditions/storage";
import {
  createTestDatabase,
  TEST_SECRETS_KEY,
  type TestDatabase,
} from "@openconditions/test-database";
import { afterAll, beforeAll, expect, it, onTestFinished } from "vitest";
import { enrollReporter } from "../attester/enroll.js";
import { createReportingGrant } from "../attester/grant.js";
import { sweepCrossValidateObservations } from "../evidence/crossValidateSweep.js";
import { redemptionContext, reportEpoch } from "../issuer/context.js";
import { blockKey, unblockKey } from "../reviewer/blocklist.js";
import { build } from "../server.js";
import { enrolledKey, INSTANCE, registry } from "./crowd-fixtures.integration.js";

const NOW = "2026-09-22T12:01:00.000Z";
const env = {
  OPENCONDITIONS_GRANT_SECRET: "admission-transition-test-secret",
  OPENCONDITIONS_SECRETS_KEY: TEST_SECRETS_KEY,
  OPENCONDITIONS_INSTANCE_ID: INSTANCE,
};
const log = { info: () => {}, warn: () => {}, error: () => {} };
const grantSecret = new TextEncoder().encode(env.OPENCONDITIONS_GRANT_SECRET);
let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
});
afterAll(async () => {
  await db?.close();
});

it.each(["block", "unblock"])(
  "honours %s committed during the first enrollment's advisory checks",
  async (operation) => {
    const { sql } = db;
    const { publicJwk, keyId } = await generateReporterKey();
    if (operation === "unblock") await blockKey(sql, keyId, null, NOW);
    const grant = await enrollReporter(sql, publicJwk, { keyId, osmAuth: "test" }, NOW, {
      grantSecret,
      log,
      osmAuthVerifier: {
        async verify() {
          if (operation === "block") await blockKey(sql, keyId, null, NOW);
          else await unblockKey(sql, keyId);
          return { verified: true };
        },
      },
    });
    const blocked = operation === "block";
    expect(await sql`SELECT status FROM conditions.reporter WHERE key_id = ${keyId}`).toEqual([
      { status: blocked ? "blocked" : "active" },
    ]);
    expect(grant.grantTokens).toBe(blocked ? 0 : 20);
    expect(grant.reportingGrant === "").toBe(blocked);
  },
);

it.each(["block", "unblock"])(
  "waits for a pending %s even when there is no reporter row to lock",
  async (operation) => {
    const { sql } = db;
    const { publicJwk, keyId } = await generateReporterKey();
    if (operation === "unblock") await blockKey(sql, keyId, null, NOW);
    let operator!: Promise<void>;
    let enrollment!: ReturnType<typeof enrollReporter>;
    // Hold writes to the reporter table. The operator has changed the
    // block list but cannot commit until its reporter update finishes.
    await sql.begin(async (tx) => {
      await tx`LOCK TABLE conditions.reporter IN SHARE MODE`;
      const waiting = async () => {
        const rows = await tx`
          SELECT DISTINCT pid FROM pg_locks WHERE NOT granted
            AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`;
        return rows.length;
      };
      operator = operation === "block" ? blockKey(sql, keyId, null, NOW) : unblockKey(sql, keyId);
      await expect.poll(waiting, { timeout: 5000 }).toBe(1);
      enrollment = enrollReporter(sql, publicJwk, { keyId }, NOW, { grantSecret, log });
      await expect.poll(waiting, { timeout: 5000 }).toBe(2);
    });
    const [, grant] = await Promise.all([operator, enrollment]);
    const blocked = operation === "block";
    expect(grant.reportingGrant === "").toBe(blocked);
    expect(await sql`SELECT status FROM conditions.reporter WHERE key_id = ${keyId}`).toEqual([
      { status: blocked ? "blocked" : "active" },
    ]);
  },
);

it("publishes and issues with a single renewed key after a long-running server outlives its key", async () => {
  let now = NOW;
  const { sql } = db;
  const app = await build({ sql, registry, env, logger: false, now: () => now });
  try {
    const published = async () => {
      const response = await app.inject({ method: "GET", url: "/contrib/issuer-keys" });
      expect(response.statusCode).toBe(200);
      return response.json<{
        issuer: string;
        keys: { keyId: string; publicKey: string; notAfter: string }[];
      }>();
    };
    const original = await published();
    now = original.keys[0]!.notAfter;
    const [renewed, concurrent] = await Promise.all([published(), published()]);
    expect(renewed.keys).toHaveLength(1);
    expect(concurrent).toEqual(renewed);
    expect(renewed.keys[0]!.keyId).not.toBe(original.keys[0]!.keyId);
    const key = await enrolledKey(sql, now);
    const { BlindRSAMode, Client, Origin, TokenResponse } = publicVerif;
    const client = new Client(BlindRSAMode.PSS);
    const ctx = { purpose: "report", epoch: reportEpoch(now) } as const;
    const challenge = new Origin(BlindRSAMode.PSS).createTokenChallenge(
      renewed.issuer,
      await redemptionContext(ctx),
    );
    const request = await client.createTokenRequest(
      challenge,
      new Uint8Array(Buffer.from(renewed.keys[0]!.publicKey, "base64url")),
    );
    const response = await app.inject({
      method: "POST",
      url: "/contrib/tokens",
      payload: {
        reportingGrant: await createReportingGrant(key.keyId, now, grantSecret),
        blindedRequest: Buffer.from(request.serialize()).toString("base64url"),
      },
    });
    expect(response.statusCode).toBe(200);
    const token = await client.finalize(
      TokenResponse.deserialize(new Uint8Array(Buffer.from(response.json().token, "base64url"))),
    );
    expect(await app.tokenVerifier.verify(sql, token.serialize(), ctx, now)).toBe(true);

    // Normal traffic gets an overlap with the still-valid key.
    now = new Date(Date.parse(renewed.keys[0]!.notAfter) - 3_600_000).toISOString();
    const overlap = await published();
    expect(overlap.keys).toHaveLength(2);
    expect(overlap.keys[1]).toEqual(renewed.keys[0]);
    now = renewed.keys[0]!.notAfter;
    expect((await published()).keys).toEqual([overlap.keys[0]]);
  } finally {
    await app.close();
  }
});

const sourceId = "es-minetur-fuel";
const point = (lon: number): ObservationClaim["geometry"] => ({
  type: "Point",
  coordinates: [lon, 40.4],
});
const price = (amount: string) => ({ type: "money", amount, currency: "EUR", per: "L" }) as const;

async function seedSeries(lon: number) {
  const draft = {
    class: "observation",
    kind: "observation",
    property: "fuel.price",
    temporality: "live",
    subject: { kind: "location" },
    qualifiers: { product: "e5" },
    location: {
      geometry: point(lon),
      extent: "point",
      geometryOrigin: "source",
      fuzziness: "exact",
      admin: { country: "ES" },
    },
    provenance: {
      origin: "feed",
      sourceId,
      sourceFormat: "minetur",
      accessMode: "bulk",
      recordId: "regional-e5",
      attribution: { provider: "MINETUR", license: "CC-BY-4.0" },
      privacy: { class: "authoritative" },
    },
    freshness: { fetchedAt: NOW },
    result: price("1.700"),
    phenomenonTime: { instant: NOW },
    aggregation: "mean",
  };
  const id = observationId(sourceId, draft as never);
  const result = await writeSnapshot(
    db.sql,
    sourceId,
    { observations: [{ id, ...draft }] },
    { registry, instanceId: INSTANCE, now: NOW, complete: false },
  );
  expect(result.rejected).toEqual([]);
}

async function readingReporter() {
  const { sql } = db;
  await ensureObservationPartitions(sql, {
    classes: retentionClasses(registry),
    now: new Date(NOW),
  });
  const app = await build({ sql, registry, env, logger: false, now: () => NOW });
  onTestFinished(() => app.close());
  const key = await enrolledKey(sql, NOW);
  const reportingGrant = await createReportingGrant(key.keyId, NOW, grantSecret);
  return async (lon: number, amount: string, nonce: number) => {
    const geometry = point(lon);
    const claim: ObservationClaim = {
      v: 1,
      claimClass: "observation",
      property: "fuel.price",
      qualifiers: { product: "e5" },
      subject: {
        location: {
          geometry,
          extent: "point",
          geometryOrigin: "crowd_device",
          fuzziness: "low_res",
        },
      },
      result: price(amount),
      geometry,
      reportedAt: NOW,
      nonce: `reading-nonce-0000${nonce}`,
    };
    const report = await signReport(registry, claim, key);
    const response = await app.inject({
      method: "POST",
      url: "/contrib/reports",
      payload: { reportingGrant, report },
    });
    const body = response.json<{ record?: { id: string }; reason?: string }>();
    return { status: response.statusCode, id: body.record?.id, reason: body.reason };
  };
}

it("charges conflicts to report quota without charging replays or identical readings", async () => {
  const post = await readingReporter();
  await seedSeries(-3.7);
  const first = await post(-3.7, "1.705", 1);
  expect(first.status).toBe(200);
  expect(await post(-3.7, "1.705", 1)).toEqual(first);
  expect(await post(-3.7, "1.705", 2)).toEqual(first);
  for (const nonce of [3, 4, 5]) {
    expect(await post(-3.7, "1.800", nonce)).toMatchObject({
      status: 409,
      reason: "conflicting_report",
    });
  }
  expect(await post(-3.7, "1.800", 6)).toMatchObject({ status: 429, reason: "per-key-cell" });
  expect(await post(-3.7, "1.705", 1)).toEqual(first);
});

it("rotates through unsettled readings with equal expiry even when the first stays unmatched", async () => {
  const post = await readingReporter();
  const ids = [];
  for (const [nonce, lon] of [-3.6, -3.5].entries()) {
    await seedSeries(lon);
    const submitted = await post(lon, "1.800", nonce);
    expect(submitted.status).toBe(200);
    ids.push(submitted.id);
  }
  const seen: string[] = [];
  for (let tick = 0; tick < 3; tick++) {
    const result = await sweepCrossValidateObservations(db.sql, registry, NOW, {
      maxBatch: 1,
      crossValidateObservation: async (_sql, _registry, id) => {
        seen.push(id);
        return null;
      },
    });
    expect(result).toEqual({ scanned: 1, routed: 0 });
  }
  expect(seen).toEqual([...ids, ids[0]]);
});
