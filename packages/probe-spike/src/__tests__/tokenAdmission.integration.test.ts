import { publicVerif } from "@cloudflare/privacypass-ts";
import { generateReporterKey, type ReporterKey } from "@openconditions/contrib-core";
import {
  DEFAULT_ISSUER_NAME,
  enrollReporter,
  generateIssuerKey,
  issueToken,
  loadActiveIssuerKeys,
  type PublicContext,
  publicContextString,
  redemptionContext,
  TokenVerifier,
} from "@openconditions/contributions-api/contrib";
import { SecretsKey } from "@openconditions/core/server";
import {
  createTestDatabase,
  TEST_SECRETS_KEY,
  type TestDatabase,
} from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  acceptProbeReport,
  type ContributionContext,
  encodePrivateSegment,
  ensureBatchSchema,
  PROBE_TOKENS_PER_EPOCH,
  type RegionSpec,
  type TokenRedeemer,
} from "../index.js";

const { BlindRSAMode, Client, Origin, TokenResponse } = publicVerif;

const NOW = "2026-07-14T08:00:00.000Z";
const GRANT_SECRET = new TextEncoder().encode("probe-spike-token-test-secret");
const noopLog = { info: () => {}, warn: () => {}, error: () => {} };
const secrets = SecretsKey.parse(TEST_SECRETS_KEY);

const REGION: RegionSpec = {
  regionId: "region-nl-utrecht-coarse",
  window: "2026-07-14T08:00Z/1h",
  segmentCount: 16,
  speedBucketCount: 8,
};

let db: TestDatabase;
let sql: postgres.Sql;
let verifier: TokenVerifier;
let redeem: TokenRedeemer;

beforeAll(async () => {
  db = await createTestDatabase({ pool: { max: 10 } });
  sql = db.sql;
  await ensureBatchSchema(sql);
  await generateIssuerKey(sql, secrets, NOW);
  verifier = new TokenVerifier({ issuerName: DEFAULT_ISSUER_NAME, log: noopLog });
  redeem = (tokenBytes, context, nowIso) => verifier.verify(sql, tokenBytes, context, nowIso);
}, 180_000);

afterAll(async () => {
  await db?.close();
}, 30_000);

async function enroll(): Promise<ReporterKey> {
  const key = await generateReporterKey();
  await enrollReporter(sql, key.publicJwk, { keyId: key.keyId }, NOW, {
    grantSecret: GRANT_SECRET,
    log: noopLog,
  });
  return key;
}

/** Full client-side Privacy Pass mint against the real issuer, bound to `ctx`. */
async function mint(keyId: string, ctx: PublicContext, cap: number): Promise<Uint8Array> {
  const keys = await loadActiveIssuerKeys(sql, secrets, NOW, DEFAULT_ISSUER_NAME);
  const issuerKey = keys[0]!;
  const client = new Client(BlindRSAMode.PSS);
  const origin = new Origin(BlindRSAMode.PSS);
  const challenge = origin.createTokenChallenge(DEFAULT_ISSUER_NAME, await redemptionContext(ctx));
  const request = await client.createTokenRequest(challenge, issuerKey.publicKeyBytes);
  const result = await issueToken(sql, keyId, ctx.epoch, request.serialize(), ctx, {
    log: noopLog,
    secrets,
    now: NOW,
    cap,
  });
  if (!result.issued) throw new Error(`issuance refused: ${result.reason}`);
  const token = await client.finalize(TokenResponse.deserialize(result.tokenResponse));
  return token.serialize();
}

describe("invariant 2: one admitted key/epoch -> at most one accepted contribution", () => {
  it("per-epoch quota of one admits exactly one token; a second in the same epoch is refused", async () => {
    const key = await enroll();
    const ctx: PublicContext = { purpose: "probe", taskId: "task-q1", epoch: "2026-07-14" };
    await expect(mint(key.keyId, ctx, PROBE_TOKENS_PER_EPOCH)).resolves.toBeInstanceOf(Uint8Array);
    await expect(mint(key.keyId, ctx, PROBE_TOKENS_PER_EPOCH)).rejects.toThrow(/over-quota/);
  }, 60_000);

  it("a redeemed token cannot be redeemed again (single-use spent_token)", async () => {
    const key = await enroll();
    const ctx: PublicContext = { purpose: "probe", taskId: "task-q2", epoch: "2026-07-14" };
    const token = await mint(key.keyId, ctx, PROBE_TOKENS_PER_EPOCH);
    await expect(verifier.verify(sql, token, ctx, NOW)).resolves.toBe(true);
    await expect(verifier.verify(sql, token, ctx, NOW)).resolves.toBe(false);
  }, 60_000);

  it("a token minted for task/epoch X cannot redeem against Y (context binding)", async () => {
    const key = await enroll();
    const ctxX: PublicContext = { purpose: "probe", taskId: "task-X", epoch: "2026-07-14" };
    const ctxY: PublicContext = { purpose: "probe", taskId: "task-Y", epoch: "2026-07-14" };
    const token = await mint(key.keyId, ctxX, PROBE_TOKENS_PER_EPOCH);
    await expect(verifier.verify(sql, token, ctxY, NOW)).resolves.toBe(false);
  }, 60_000);

  it("ties one admitted token to exactly one accepted report; the exhausted quota blocks a second", async () => {
    const key = await enroll();
    const ctx: ContributionContext = { purpose: "probe", taskId: "task-tie", epoch: "2026-07-14" };
    const token = await mint(key.keyId, ctx as PublicContext, PROBE_TOKENS_PER_EPOCH);
    const report = await encodePrivateSegment(REGION, { segmentIndex: 4, clampedSpeed: 80 });

    const accepted = await acceptProbeReport(sql, redeem, {
      tokenBytes: token,
      context: ctx,
      reportId: report.nonce,
      nowIso: NOW,
    });
    expect(accepted.accepted).toBe(true);

    // The key's epoch quota is spent: it cannot mint a second admission token.
    await expect(mint(key.keyId, ctx as PublicContext, PROBE_TOKENS_PER_EPOCH)).rejects.toThrow(
      /over-quota/,
    );
  }, 60_000);
});

describe("invariant 3: single-use tokens and per-batch report deduplication", () => {
  it("admits the same report ID in distinct tasks with independent eligible tokens", async () => {
    const reportId = (await encodePrivateSegment(REGION, { segmentIndex: 2, clampedSpeed: 55 }))
      .nonce;
    const hex = Buffer.from(reportId).toString("hex");
    const tasks = ["task-batch-a", "task-batch-b"];
    for (const taskId of tasks) {
      const key = await enroll();
      const context: PublicContext = { purpose: "probe", taskId, epoch: "2026-07-14" };
      const tokenBytes = await mint(key.keyId, context, PROBE_TOKENS_PER_EPOCH);
      const result = await acceptProbeReport(sql, redeem, {
        tokenBytes,
        context,
        reportId,
        nowIso: NOW,
      });
      expect(result).toEqual({
        accepted: true,
        batch: publicContextString(context),
        reportId: hex,
      });
    }
    const rows = await sql<{ batch: string }[]>`
      SELECT batch FROM probe_spike.batch_report WHERE report_id = ${hex} ORDER BY batch`;
    expect(rows.map((row) => row.batch)).toEqual([
      "probe:task-batch-a:2026-07-14",
      "probe:task-batch-b:2026-07-14",
    ]);
  }, 60_000);

  it("a replayed token (same token + report) is refused on the second submission", async () => {
    const key = await enroll();
    const ctx: ContributionContext = {
      purpose: "probe",
      taskId: "task-replay-tok",
      epoch: "2026-07-14",
    };
    const token = await mint(key.keyId, ctx as PublicContext, PROBE_TOKENS_PER_EPOCH);
    const report = await encodePrivateSegment(REGION, { segmentIndex: 2, clampedSpeed: 55 });
    const submission = { tokenBytes: token, context: ctx, reportId: report.nonce, nowIso: NOW };

    const first = await acceptProbeReport(sql, redeem, submission);
    expect(first.accepted).toBe(true);
    const replay = await acceptProbeReport(sql, redeem, submission);
    expect(replay).toEqual({ accepted: false, reason: "token-refused" });
  }, 60_000);

  it("a replayed report id under a FRESH token cannot enter the batch twice", async () => {
    const key = await enroll();
    const ctx: ContributionContext = {
      purpose: "probe",
      taskId: "task-replay-rid",
      epoch: "2026-07-14",
    };
    // Deliberately ABOVE PROBE_TOKENS_PER_EPOCH: model an attacker who somehow
    // holds two distinct valid tokens for the same key/epoch (e.g. a misconfigured
    // cap), to prove the report-id dedup blocks a double-batch even then.
    const tokenA = await mint(key.keyId, ctx as PublicContext, 2);
    const tokenB = await mint(key.keyId, ctx as PublicContext, 2);
    expect(Buffer.from(tokenA)).not.toEqual(Buffer.from(tokenB));

    const report = await encodePrivateSegment(REGION, { segmentIndex: 6, clampedSpeed: 120 });

    const first = await acceptProbeReport(sql, redeem, {
      tokenBytes: tokenA,
      context: ctx,
      reportId: report.nonce,
      nowIso: NOW,
    });
    expect(first.accepted).toBe(true);

    // Same report id, different valid token -> refused as a batch replay.
    const second = await acceptProbeReport(sql, redeem, {
      tokenBytes: tokenB,
      context: ctx,
      reportId: report.nonce,
      nowIso: NOW,
    });
    expect(second).toEqual({ accepted: false, reason: "report-replayed" });

    // The report id landed in the batch exactly once.
    const rows = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM probe_spike.batch_report
      WHERE batch = ${publicContextString(ctx as PublicContext)}
        AND report_id = ${Buffer.from(report.nonce).toString("hex")}`;
    expect(rows[0]!.n).toBe(1);
  }, 60_000);
});
