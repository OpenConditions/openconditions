import { createHash } from "node:crypto";
import { publicVerif, type Token } from "@cloudflare/privacypass-ts";
import { generateReporterKey, type ReporterKey } from "@openconditions/contrib-core";
import {
  SecretsKey,
  sealInstanceId,
  sealSecretsKeyCheck,
  storedSecret,
} from "@openconditions/core/server";
import {
  createTestDatabase,
  dumpHolds,
  dumpTable,
  TEST_SECRETS_KEY,
  type TestDatabase,
} from "@openconditions/test-database";
import type { FastifyInstance } from "fastify";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { enrollReporter } from "../attester/enroll.js";
import { verifyReportingGrant } from "../attester/grant.js";
import type { DeviceProof } from "../attester/policy.js";
import { type PublicContext, publicContextString, redemptionContext } from "../issuer/context.js";
import { issueToken } from "../issuer/issue.js";
import {
  assertIssuerKeysOpen,
  DEFAULT_ISSUER_NAME,
  ensureIssuerKeys,
  generateIssuerKey,
  loadActiveIssuerKeys,
} from "../issuer/keys.js";
import { TokenVerifier } from "../issuer/verify.js";
import { build } from "../server.js";

const { BlindRSAMode, Client, Origin, TokenResponse } = publicVerif;

const NOW = "2026-07-12T08:00:00.000Z";
const GRANT_SECRET_VALUE = "attester-issuer-test-secret";
const GRANT_SECRET = new TextEncoder().encode(GRANT_SECRET_VALUE);
const secrets = SecretsKey.parse(TEST_SECRETS_KEY);
const INSTANCE_ID = "contrib.example.org";

const noopLog = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

let db: TestDatabase;
let sql: postgres.Sql;

beforeAll(async () => {
  db = await createTestDatabase({ pool: { max: 10 } });
  sql = db.sql;
});

afterAll(async () => {
  await db?.close();
}, 30_000);

function proofFor(key: ReporterKey, overrides: Partial<DeviceProof> = {}): DeviceProof {
  return { keyId: key.keyId, ...overrides };
}

/** When the spent row of `tokenBytes` expires. */
async function spentExpiry(tokenBytes: Uint8Array): Promise<string | undefined> {
  const hash = createHash("sha256").update(tokenBytes).digest("hex");
  const [row] = await sql<{ expires_at: Date }[]>`
    SELECT expires_at FROM conditions.spent_token WHERE token_hash = ${hash}`;
  return row?.expires_at.toISOString();
}

async function enroll(key: ReporterKey, now = NOW) {
  return enrollReporter(sql, key.publicJwk, proofFor(key), now, {
    grantSecret: GRANT_SECRET,
    log: noopLog,
  });
}

describe("enrollReporter", () => {
  it("inserts a new reporter with the cohort prior and a verifiable grant", async () => {
    const key = await generateReporterKey();
    const entitlement = await enroll(key);

    expect(entitlement.grantTokens).toBe(20);
    expect(entitlement.reportingGrant).not.toBe("");
    const check = await verifyReportingGrant(entitlement.reportingGrant, GRANT_SECRET, NOW);
    expect(check.valid).toBe(true);
    expect(check.keyId).toBe(key.keyId);

    const rows = await sql<
      {
        reputation_alpha: number;
        reputation_beta: number;
        status: string;
        trust_signal: number | null;
        entitlement_expires_at: Date;
      }[]
    >`SELECT reputation_alpha, reputation_beta, status, trust_signal, entitlement_expires_at
      FROM conditions.reporter WHERE key_id = ${key.keyId}`;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.reputation_alpha).toBe(2);
    expect(rows[0]!.reputation_beta).toBe(2);
    expect(rows[0]!.status).toBe("active");
    expect(rows[0]!.trust_signal).toBeCloseTo(0.3, 10);
    expect(rows[0]!.entitlement_expires_at.toISOString()).toBe("2026-07-13T08:00:00.000Z");
  }, 30_000);

  it("re-enrollment refreshes activity but NEVER resets reputation", async () => {
    const key = await generateReporterKey();
    await enroll(key);
    await sql`UPDATE conditions.reporter
      SET reputation_alpha = 5.5, reputation_beta = 3.5, corroborated_count = 4
      WHERE key_id = ${key.keyId}`;

    const later = "2026-07-12T12:00:00.000Z";
    // Server tenure is four hours, well under the seven-day step.
    const entitlement = await enrollReporter(sql, key.publicJwk, proofFor(key), later, {
      grantSecret: GRANT_SECRET,
      log: noopLog,
    });

    const rows = await sql<
      {
        reputation_alpha: number;
        reputation_beta: number;
        created_at: Date;
        last_active_at: Date;
        entitlement_expires_at: Date;
        trust_signal: number | null;
      }[]
    >`SELECT reputation_alpha, reputation_beta, created_at, last_active_at,
             entitlement_expires_at, trust_signal
      FROM conditions.reporter WHERE key_id = ${key.keyId}`;
    expect(rows[0]!.reputation_alpha).toBe(5.5);
    expect(rows[0]!.reputation_beta).toBe(3.5);
    expect(rows[0]!.created_at.toISOString()).toBe(NOW);
    expect(rows[0]!.last_active_at.toISOString()).toBe(later);
    expect(rows[0]!.entitlement_expires_at.toISOString()).toBe("2026-07-13T12:00:00.000Z");
    // Server tenure is only 4h (< 7d) so NO age bump; corroborated history (0.1)
    // on top of base 0.3 = 0.4.
    expect(rows[0]!.trust_signal).toBeCloseTo(0.4, 10);
    expect(entitlement.grantTokens).toBe(20);
  }, 30_000);

  it("server-observed tenure (30d created_at) grants the age bumps on re-enroll", async () => {
    const key = await generateReporterKey();
    await enroll(key);
    // Backdate the row's created_at to 30 days before NOW; a re-enroll at NOW now
    // observes 30 days of tenure and earns both age steps (+0.4).
    await sql`UPDATE conditions.reporter
      SET created_at = ${new Date(Date.parse(NOW) - 30 * 86_400_000)}
      WHERE key_id = ${key.keyId}`;

    const entitlement = await enroll(key);
    expect(entitlement.grantTokens).toBe(20);
    expect(entitlement.trustSignal).toBeCloseTo(0.7, 10);
    const rows = await sql<{ trust_signal: number | null }[]>`
      SELECT trust_signal FROM conditions.reporter WHERE key_id = ${key.keyId}`;
    expect(rows[0]!.trust_signal).toBeCloseTo(0.7, 10);
  }, 30_000);

  it("rejects a proof whose keyId is not the thumbprint of pubJwk", async () => {
    const key = await generateReporterKey();
    await expect(
      enrollReporter(sql, key.publicJwk, { keyId: "not-the-thumbprint" }, NOW, {
        grantSecret: GRANT_SECRET,
        log: noopLog,
      }),
    ).rejects.toThrow(/keyId/);
  }, 30_000);

  it("a blocked reporter gets zero tokens and no grant", async () => {
    const key = await generateReporterKey();
    await enroll(key);
    await sql`UPDATE conditions.reporter SET status = 'blocked' WHERE key_id = ${key.keyId}`;
    const entitlement = await enroll(key);
    expect(entitlement.grantTokens).toBe(0);
    expect(entitlement.reportingGrant).toBe("");
    expect(entitlement.reason).toMatch(/blocked/i);
  }, 30_000);

  it("a present-but-UNVERIFIED attestation grants no trust bump (default verifier)", async () => {
    // A Sybil sends an arbitrary blob; the default UNVERIFIED_ATTESTATION
    // verifier returns verified:false, so trust_signal stays at the
    // no-attestation baseline (0.3). Enrollment/tokens are unaffected.
    const key = await generateReporterKey();
    const entitlement = await enrollReporter(
      sql,
      key.publicJwk,
      proofFor(key, { attestation: { kind: "play-integrity", blob: "forged" } }),
      NOW,
      { grantSecret: GRANT_SECRET, log: noopLog },
    );
    expect(entitlement.grantTokens).toBe(20);
    const rows = await sql<{ trust_signal: number | null }[]>`
      SELECT trust_signal FROM conditions.reporter WHERE key_id = ${key.keyId}`;
    expect(rows[0]!.trust_signal).toBeCloseTo(0.3, 10);
  }, 30_000);

  it("a verifier-CONFIRMED attestation grants the bump", async () => {
    const key = await generateReporterKey();
    const confirming = {
      verify: async () => ({ verified: true }),
    };
    const entitlement = await enrollReporter(
      sql,
      key.publicJwk,
      proofFor(key, { attestation: { kind: "play-integrity", blob: "opaque" } }),
      NOW,
      { grantSecret: GRANT_SECRET, log: noopLog, attestationVerifier: confirming },
    );
    expect(entitlement.grantTokens).toBe(20);
    expect(entitlement.trustSignal).toBeCloseTo(0.4, 10);
    const rows = await sql<{ trust_signal: number | null }[]>`
      SELECT trust_signal FROM conditions.reporter WHERE key_id = ${key.keyId}`;
    expect(rows[0]!.trust_signal).toBeCloseTo(0.4, 10);
  }, 30_000);

  it("a throwing verifier never gates enrollment (advisory, fully eligible, no bump)", async () => {
    const key = await generateReporterKey();
    const faulty = {
      verify: async () => {
        throw new Error("platform verifier unreachable");
      },
    };
    const entitlement = await enrollReporter(
      sql,
      key.publicJwk,
      proofFor(key, { attestation: { kind: "app-attest", blob: "opaque" } }),
      NOW,
      { grantSecret: GRANT_SECRET, log: noopLog, attestationVerifier: faulty },
    );
    expect(entitlement.grantTokens).toBe(20);
    expect(entitlement.reportingGrant).not.toBe("");
    expect(entitlement.trustSignal).toBeCloseTo(0.3, 10);
  }, 30_000);

  it("a present-but-UNVERIFIED osmAuth grants no trust bump (default verifier)", async () => {
    const key = await generateReporterKey();
    const entitlement = await enrollReporter(
      sql,
      key.publicJwk,
      proofFor(key, { osmAuth: "osm-token" }),
      NOW,
      { grantSecret: GRANT_SECRET, log: noopLog },
    );
    expect(entitlement.grantTokens).toBe(20);
    expect(entitlement.trustSignal).toBeCloseTo(0.3, 10);
    const rows = await sql<{ trust_signal: number | null }[]>`
      SELECT trust_signal FROM conditions.reporter WHERE key_id = ${key.keyId}`;
    expect(rows[0]!.trust_signal).toBeCloseTo(0.3, 10);
  }, 30_000);

  it("a verifier-CONFIRMED osmAuth grants the 0.1 bump", async () => {
    const key = await generateReporterKey();
    const confirming = {
      verify: async () => ({ verified: true }),
    };
    const entitlement = await enrollReporter(
      sql,
      key.publicJwk,
      proofFor(key, { osmAuth: "osm-token" }),
      NOW,
      { grantSecret: GRANT_SECRET, log: noopLog, osmAuthVerifier: confirming },
    );
    expect(entitlement.grantTokens).toBe(20);
    expect(entitlement.trustSignal).toBeCloseTo(0.4, 10);
    const rows = await sql<{ trust_signal: number | null }[]>`
      SELECT trust_signal FROM conditions.reporter WHERE key_id = ${key.keyId}`;
    expect(rows[0]!.trust_signal).toBeCloseTo(0.4, 10);
  }, 30_000);

  it("a throwing osmAuth verifier never gates enrollment and never logs the token", async () => {
    const OSM_TOKEN = "super-secret-osm-token-value";
    const warnCalls: { obj: Record<string, unknown>; msg?: string }[] = [];
    const capturingLog = {
      info: () => {},
      warn: (obj: Record<string, unknown>, msg?: string) => warnCalls.push({ obj, msg }),
      error: () => {},
    };
    const faulty = {
      verify: async () => {
        // A real OSM verifier's error could embed the token; simulate it.
        throw new Error(`OSM API rejected token ${OSM_TOKEN}`);
      },
    };
    const key = await generateReporterKey();
    const entitlement = await enrollReporter(
      sql,
      key.publicJwk,
      proofFor(key, { osmAuth: OSM_TOKEN }),
      NOW,
      { grantSecret: GRANT_SECRET, log: capturingLog, osmAuthVerifier: faulty },
    );
    // Fail-safe: still fully eligible, no bump.
    expect(entitlement.grantTokens).toBe(20);
    expect(entitlement.reportingGrant).not.toBe("");
    expect(entitlement.trustSignal).toBeCloseTo(0.3, 10);
    // The warn log carries only { err, keyId } at the top level...
    expect(warnCalls.length).toBeGreaterThan(0);
    const logged = warnCalls[0]!;
    expect(Object.keys(logged.obj).sort()).toEqual(["err", "keyId"]);
    expect(logged.obj["keyId"]).toBe(key.keyId);
    // ...and the logged error is a scrubbed { name, message } shape whose message
    // has the token redacted and no stack — inspecting the ACTUAL error content
    // (this FAILS if the raw Error were logged, since err.message embeds the
    // token). The whole serialized line must also be token-free.
    const loggedErr = logged.obj["err"] as { name?: string; message: string; stack?: string };
    expect(loggedErr).not.toBeInstanceOf(Error);
    expect(loggedErr.stack).toBeUndefined();
    expect(loggedErr.message).not.toContain(OSM_TOKEN);
    expect(loggedErr.message).toContain("[redacted-secret]");
    expect(JSON.stringify(logged.obj)).not.toContain(OSM_TOKEN);
  }, 30_000);

  it("a throwing attestation verifier never logs the attestation blob", async () => {
    const BLOB = "super-secret-attestation-blob-value";
    const warnCalls: { obj: Record<string, unknown>; msg?: string }[] = [];
    const capturingLog = {
      info: () => {},
      warn: (obj: Record<string, unknown>, msg?: string) => warnCalls.push({ obj, msg }),
      error: () => {},
    };
    const faulty = {
      verify: async () => {
        // A real platform verifier's error could embed the blob; simulate it.
        throw new Error(`Play Integrity rejected blob ${BLOB}`);
      },
    };
    const key = await generateReporterKey();
    const entitlement = await enrollReporter(
      sql,
      key.publicJwk,
      proofFor(key, { attestation: { kind: "play-integrity", blob: BLOB } }),
      NOW,
      { grantSecret: GRANT_SECRET, log: capturingLog, attestationVerifier: faulty },
    );
    expect(entitlement.grantTokens).toBe(20);
    expect(entitlement.trustSignal).toBeCloseTo(0.3, 10);
    expect(warnCalls.length).toBeGreaterThan(0);
    const loggedErr = warnCalls[0]!.obj["err"] as { message: string; stack?: string };
    expect(loggedErr).not.toBeInstanceOf(Error);
    expect(loggedErr.stack).toBeUndefined();
    expect(loggedErr.message).not.toContain(BLOB);
    expect(loggedErr.message).toContain("[redacted-secret]");
    expect(JSON.stringify(warnCalls[0]!.obj)).not.toContain(BLOB);
  }, 30_000);
});

interface MintedToken {
  token: Token;
  tokenBytes: Uint8Array;
}

/** Full client-side Privacy Pass flow against the DIRECT issueToken API. */
async function mintDirect(
  keyId: string,
  epoch: string,
  ctx: PublicContext,
  opts: { pickKeyId?: string } = {},
): Promise<MintedToken> {
  const keys = await ensureIssuerKeys(sql, secrets, NOW, DEFAULT_ISSUER_NAME);
  const issuerKey =
    opts.pickKeyId === undefined ? keys[0]! : keys.find((k) => k.keyId === opts.pickKeyId)!;
  const client = new Client(BlindRSAMode.PSS);
  const origin = new Origin(BlindRSAMode.PSS);
  const challenge = origin.createTokenChallenge(DEFAULT_ISSUER_NAME, await redemptionContext(ctx));
  const request = await client.createTokenRequest(challenge, issuerKey.publicKeyBytes);
  const result = await issueToken(sql, keyId, epoch, request.serialize(), ctx, {
    log: noopLog,
    secrets,
    now: NOW,
  });
  if (!result.issued) throw new Error(`issuance refused: ${result.reason}`);
  const token = await client.finalize(TokenResponse.deserialize(result.tokenResponse));
  return { token, tokenBytes: token.serialize() };
}

describe("issuer keys", () => {
  it("bootstraps a keypair on first use and reloads it as valid", async () => {
    const created = await generateIssuerKey(sql, secrets, NOW);
    const keys = await loadActiveIssuerKeys(sql, secrets, NOW, DEFAULT_ISSUER_NAME);
    expect(keys.length).toBeGreaterThanOrEqual(1);
    const found = keys.find((k) => k.keyId === created.keyId);
    expect(found).toBeDefined();
    expect(found!.publicKeyBytes.length).toBeGreaterThan(200);
    expect(found!.tokenKeyId.length).toBe(32);
  }, 60_000);

  it("excludes keys outside their validity window", async () => {
    const expired = await generateIssuerKey(sql, secrets, NOW, {
      notBefore: "2026-01-01T00:00:00.000Z",
      notAfter: "2026-04-01T00:00:00.000Z",
    });
    const keys = await loadActiveIssuerKeys(sql, secrets, NOW, DEFAULT_ISSUER_NAME);
    expect(keys.find((k) => k.keyId === expired.keyId)).toBeUndefined();
  }, 60_000);
});

describe("stored issuer keys", () => {
  let activeKeyId: string;

  beforeAll(async () => {
    const keys = await ensureIssuerKeys(sql, secrets, NOW, DEFAULT_ISSUER_NAME);
    activeKeyId = keys[0]!.keyId;
  }, 60_000);

  it("stores the private key sealed: a dump of the table does not hold it", async () => {
    const [row] = await sql`SELECT * FROM conditions.issuer_key WHERE key_id = ${activeKeyId}`;
    const place = { table: "issuer_key", column: "private_key", row: row!["key_id"] as string };
    const pkcs8 = secrets.open(storedSecret(row!, place)!, place);
    // The opened value is the key's PKCS#8 form, which the dump must not hold.
    await expect(
      globalThis.crypto.subtle.importKey(
        "pkcs8",
        new Uint8Array(pkcs8),
        publicVerif.BLIND_RSA.rsaParams,
        false,
        ["sign"],
      ),
    ).resolves.toBeDefined();
    expect(dumpHolds(await dumpTable(sql, "issuer_key"), pkcs8)).toBe(false);
    expect(row!["private_key_iv"]).toHaveLength(12);
    expect(row!["private_key_tag"]).toHaveLength(16);
  }, 60_000);

  it("refuses a key that cannot open the stored private keys, naming the key id", async () => {
    await expect(assertIssuerKeysOpen(sql, secrets)).resolves.toBeUndefined();
    const wrong = SecretsKey.parse("e1".repeat(32));
    await expect(assertIssuerKeysOpen(sql, wrong)).rejects.toThrow(
      /^wrong key: OPENCONDITIONS_SECRETS_KEY cannot decrypt conditions\.issuer_key\.private_key of the row [0-9a-f]{64}/,
    );
  }, 60_000);

  it("does not open a private key copied into another key's row", async () => {
    const b = await generateIssuerKey(sql, secrets, NOW);
    const rollBack = new Error("roll the copy back");
    await expect(
      sql.begin(async (tx) => {
        await tx`
          UPDATE conditions.issuer_key AS b SET
            private_key_ciphertext = a.private_key_ciphertext,
            private_key_iv = a.private_key_iv,
            private_key_tag = a.private_key_tag
          FROM conditions.issuer_key AS a
          WHERE a.key_id = ${activeKeyId} AND b.key_id = ${b.keyId}`;
        await expect(loadActiveIssuerKeys(tx, secrets, NOW, DEFAULT_ISSUER_NAME)).rejects.toThrow(
          `cannot decrypt conditions.issuer_key.private_key of the row ${b.keyId}`,
        );
        throw rollBack;
      }),
    ).rejects.toBe(rollBack);
    await expect(assertIssuerKeysOpen(sql, secrets)).resolves.toBeUndefined();
  }, 60_000);
});

describe("issuance + redemption round-trip (real privacypass-ts client)", () => {
  it("issues, finalizes, verifies ONCE, and refuses the replay", async () => {
    const key = await generateReporterKey();
    await enroll(key);
    const ctx: PublicContext = { purpose: "report", epoch: "2026-07-12" };
    const { tokenBytes } = await mintDirect(key.keyId, "2026-07-12", ctx);

    const verifier = new TokenVerifier({ issuerName: DEFAULT_ISSUER_NAME, log: noopLog });
    await expect(verifier.verify(sql, tokenBytes, ctx, NOW)).resolves.toBe(true);
    await expect(verifier.verify(sql, tokenBytes, ctx, NOW)).resolves.toBe(false);

    const spent = await sql<{ purpose: string }[]>`
      SELECT purpose FROM conditions.spent_token`;
    expect(spent.map((s) => s.purpose)).toContain(publicContextString(ctx));
  }, 60_000);

  it("rejects a token across contexts (redemptionContext A vs B)", async () => {
    const key = await generateReporterKey();
    await enroll(key);
    const ctxA: PublicContext = { purpose: "report", epoch: "2026-07-12" };
    const ctxB: PublicContext = { purpose: "probe", taskId: "task-abc", epoch: "2026-07-12" };
    const { tokenBytes } = await mintDirect(key.keyId, "2026-07-12", ctxA);

    const verifier = new TokenVerifier({ issuerName: DEFAULT_ISSUER_NAME, log: noopLog });
    await expect(verifier.verify(sql, tokenBytes, ctxB, NOW)).resolves.toBe(false);
  }, 60_000);

  it("rejects garbage token bytes without throwing", async () => {
    const verifier = new TokenVerifier({ issuerName: DEFAULT_ISSUER_NAME, log: noopLog });
    const garbage = globalThis.crypto.getRandomValues(new Uint8Array(64));
    await expect(
      verifier.verify(sql, garbage, { purpose: "report", epoch: "x" }, NOW),
    ).resolves.toBe(false);
    // It can never redeem, so its spent row may go at once.
    expect(await spentExpiry(garbage)).toBe(NOW);
  }, 30_000);

  it("refuses issuance for a reporter blocked after the grant was minted", async () => {
    const key = await generateReporterKey();
    await enroll(key);
    await sql`UPDATE conditions.reporter SET status = 'blocked' WHERE key_id = ${key.keyId}`;
    await expect(
      mintDirect(key.keyId, "2026-07-12", { purpose: "report", epoch: "2026-07-12" }),
    ).rejects.toThrow(/refused/);
  }, 60_000);
});

describe("quota under concurrency", () => {
  it("25 parallel issuances against a cap of 20 yield exactly 20 tokens", async () => {
    const key = await generateReporterKey();
    await enroll(key);
    const epoch = "conc-2026-07-12";
    const ctx: PublicContext = { purpose: "report", epoch };
    const keys = await ensureIssuerKeys(sql, secrets, NOW, DEFAULT_ISSUER_NAME);
    const issuerKey = keys[0]!;
    const origin = new Origin(BlindRSAMode.PSS);
    const challenge = origin.createTokenChallenge(
      DEFAULT_ISSUER_NAME,
      await redemptionContext(ctx),
    );

    const requests = await Promise.all(
      Array.from({ length: 25 }, async () => {
        const client = new Client(BlindRSAMode.PSS);
        const request = await client.createTokenRequest(challenge, issuerKey.publicKeyBytes);
        return request.serialize();
      }),
    );

    const results = await Promise.all(
      requests.map((bytes) =>
        issueToken(sql, key.keyId, epoch, bytes, ctx, { log: noopLog, secrets, now: NOW }),
      ),
    );
    const succeeded = results.filter((r) => r.issued);
    const refused = results.filter((r) => !r.issued);
    expect(succeeded).toHaveLength(20);
    expect(refused).toHaveLength(5);
    for (const r of refused) {
      expect(r.issued).toBe(false);
      expect((r as { reason: string }).reason).toBe("over-quota");
    }

    const quota = await sql<{ issued: number }[]>`
      SELECT issued FROM conditions.token_quota WHERE key_id = ${key.keyId} AND epoch = ${epoch}`;
    expect(quota[0]!.issued).toBe(20);
  }, 120_000);
});

describe("issuer key rotation", () => {
  it("a token blinded against an old-but-still-valid key verifies within the overlap", async () => {
    const old = await generateIssuerKey(sql, secrets, NOW, {
      notBefore: "2026-05-01T00:00:00.000Z",
      notAfter: "2026-08-01T00:00:00.000Z",
    });
    await generateIssuerKey(sql, secrets, NOW);

    const key = await generateReporterKey();
    await enroll(key);
    const ctx: PublicContext = { purpose: "report", taskId: "rotation", epoch: "2026-07-12" };
    const { tokenBytes } = await mintDirect(key.keyId, "2026-07-12", ctx, {
      pickKeyId: old.keyId,
    });

    const verifier = new TokenVerifier({ issuerName: DEFAULT_ISSUER_NAME, log: noopLog });
    await expect(verifier.verify(sql, tokenBytes, ctx, NOW)).resolves.toBe(true);
    // The spent row lives as long as the key the token was issued under.
    expect(await spentExpiry(tokenBytes)).toBe("2026-08-01T00:00:00.000Z");
  }, 120_000);
});

describe("build() fail-closed", () => {
  it("throws in production when OPENCONDITIONS_GRANT_SECRET is unset", async () => {
    await expect(
      build({
        sql,
        env: {
          NODE_ENV: "production",
          OPENCONDITIONS_SECRETS_KEY: TEST_SECRETS_KEY,
          OPENCONDITIONS_INSTANCE_ID: INSTANCE_ID,
        },
      }),
    ).rejects.toThrow(/OPENCONDITIONS_GRANT_SECRET/);
  }, 30_000);

  it("throws without an instance id, and with one sealed for another instance", async () => {
    const env = {
      OPENCONDITIONS_GRANT_SECRET: GRANT_SECRET_VALUE,
      OPENCONDITIONS_SECRETS_KEY: TEST_SECRETS_KEY,
    };
    await expect(build({ sql, env, logger: false })).rejects.toThrow(
      /OPENCONDITIONS_INSTANCE_ID is required/,
    );
    await sealInstanceId(sql, "other.example.org");
    try {
      await expect(
        build({ sql, env: { ...env, OPENCONDITIONS_INSTANCE_ID: INSTANCE_ID }, logger: false }),
      ).rejects.toThrow(/differs from "other\.example\.org"/);
    } finally {
      await sql`TRUNCATE conditions.instance_identity`;
    }
  }, 30_000);

  it("throws without a secrets key, or with one that is no key", async () => {
    const env = {
      OPENCONDITIONS_GRANT_SECRET: GRANT_SECRET_VALUE,
      OPENCONDITIONS_INSTANCE_ID: INSTANCE_ID,
    };
    await expect(build({ sql, env, logger: false })).rejects.toThrow(
      /OPENCONDITIONS_SECRETS_KEY is required: set OPENCONDITIONS_SECRETS_KEY_FILE/,
    );
    await expect(
      build({ sql, env: { ...env, OPENCONDITIONS_SECRETS_KEY: "0".repeat(63) }, logger: false }),
    ).rejects.toThrow(/OPENCONDITIONS_SECRETS_KEY must be 64 hexadecimal characters/);
  }, 30_000);

  it("throws with a key that cannot open the stored issuer keys", async () => {
    await ensureIssuerKeys(sql, secrets, NOW, DEFAULT_ISSUER_NAME);
    await expect(
      build({
        sql,
        env: {
          OPENCONDITIONS_GRANT_SECRET: GRANT_SECRET_VALUE,
          OPENCONDITIONS_SECRETS_KEY: "f0".repeat(32),
          OPENCONDITIONS_INSTANCE_ID: INSTANCE_ID,
        },
        logger: false,
      }),
    ).rejects.toThrow(/^wrong key: .*conditions\.issuer_key\.private_key of the row /);
  }, 30_000);

  it("throws with a key other than the one the ingest service sealed the key check with", async () => {
    const env = {
      OPENCONDITIONS_GRANT_SECRET: GRANT_SECRET_VALUE,
      OPENCONDITIONS_INSTANCE_ID: INSTANCE_ID,
    };
    await sealSecretsKeyCheck(sql, secrets);
    try {
      const matching = await build({
        sql,
        env: { ...env, OPENCONDITIONS_SECRETS_KEY: TEST_SECRETS_KEY },
        logger: false,
      });
      await matching.close();
      await expect(
        build({ sql, env: { ...env, OPENCONDITIONS_SECRETS_KEY: "0e".repeat(32) }, logger: false }),
      ).rejects.toThrow(
        /OPENCONDITIONS_SECRETS_KEY differs from the key the ingest service sealed/,
      );
    } finally {
      await sql`TRUNCATE conditions.secrets_key_check`;
    }
  }, 60_000);
});

interface CapturedLine {
  raw: string;
  parsed: Record<string, unknown>;
}

function captureLogger() {
  const lines: CapturedLine[] = [];
  return {
    lines,
    logger: {
      level: "info",
      stream: {
        write(raw: string) {
          try {
            lines.push({ raw, parsed: JSON.parse(raw) as Record<string, unknown> });
          } catch {
            lines.push({ raw, parsed: {} });
          }
        },
      },
    },
  };
}

describe("HTTP surface + end-to-end flow with log separation", () => {
  let app: FastifyInstance;
  let capture: ReturnType<typeof captureLogger>;

  beforeAll(async () => {
    capture = captureLogger();
    app = await build({
      sql,
      env: {
        OPENCONDITIONS_GRANT_SECRET: GRANT_SECRET_VALUE,
        OPENCONDITIONS_SECRETS_KEY: TEST_SECRETS_KEY,
        OPENCONDITIONS_INSTANCE_ID: INSTANCE_ID,
      },
      logger: capture.logger,
      // Pin the clock so the SERVER-derived report epoch is a fixed UTC day.
      now: () => NOW,
    });
  }, 120_000);

  // The redemption context this route derives, server-side, for purpose "report".
  const SERVER_REPORT_CTX: PublicContext = { purpose: "report", epoch: "2026-07-12" };

  afterAll(async () => {
    await app?.close();
  });

  it("GET /contrib/issuer-keys is public and returns the active keys", async () => {
    const res = await app.inject({ method: "GET", url: "/contrib/issuer-keys" });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      issuer: string;
      keys: { keyId: string; publicKey: string; notBefore: string; notAfter: string }[];
    };
    expect(body.issuer).toBe(DEFAULT_ISSUER_NAME);
    expect(body.keys.length).toBeGreaterThanOrEqual(1);
    expect(body.keys[0]!.publicKey).toMatch(/^[A-Za-z0-9_-]+$/);
  }, 30_000);

  it("POST /contrib/enroll returns 400 for a malformed body", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/contrib/enroll",
      payload: { proof: { keyId: "k" } },
      remoteAddress: "203.0.113.50",
    });
    expect(res.statusCode).toBe(400);
  }, 30_000);

  it("stores only the public P-256 point on enrollment and re-enrollment", async () => {
    const key = await generateReporterKey();
    const browserKey = { ...key.publicJwk, ext: true, key_ops: ["verify"], kid: "browser label" };
    const submit = (pubJwk: JsonWebKey) =>
      app.inject({
        method: "POST",
        url: "/contrib/enroll",
        remoteAddress: "203.0.113.57",
        payload: { pubJwk, proof: proofFor(key) },
      });
    const stored = () => sql`SELECT pub_jwk FROM conditions.reporter WHERE key_id = ${key.keyId}`;
    for (const invalid of [{ d: "private" }, { crv: "P-384" }, { x: "bad" }]) {
      expect((await submit({ ...browserKey, ...invalid })).statusCode).toBe(400);
    }
    expect(await stored()).toHaveLength(0);
    expect((await submit(browserKey)).statusCode).toBe(200);
    expect(await stored()).toEqual([{ pub_jwk: key.publicJwk }]);
    await sql`UPDATE conditions.reporter SET pub_jwk = pub_jwk || '{"kid":"legacy"}'::jsonb WHERE key_id = ${key.keyId}`;
    expect((await submit(browserKey)).statusCode).toBe(200);
    expect(await stored()).toEqual([{ pub_jwk: key.publicJwk }]);
  });

  it("POST /contrib/tokens with a bad grant is 401", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/contrib/tokens",
      payload: {
        reportingGrant: "bogus.grant",
        blindedRequest: "AAAA",
        purpose: "report",
        epoch: "2026-07-12",
      },
    });
    expect(res.statusCode).toBe(401);
  }, 30_000);

  it("rate-limits enrollment per IP at 10/min", async () => {
    const key = await generateReporterKey();
    const payload = { pubJwk: key.publicJwk, proof: proofFor(key) };
    const codes: number[] = [];
    for (let i = 0; i < 11; i++) {
      const res = await app.inject({
        method: "POST",
        url: "/contrib/enroll",
        payload,
        remoteAddress: "203.0.113.9",
      });
      codes.push(res.statusCode);
    }
    expect(codes.slice(0, 10).every((c) => c === 200)).toBe(true);
    expect(codes[10]).toBe(429);
  }, 60_000);

  it("enroll returns 403 for a blocked reporter", async () => {
    const key = await generateReporterKey();
    await enroll(key);
    await sql`UPDATE conditions.reporter SET status = 'blocked' WHERE key_id = ${key.keyId}`;
    const res = await app.inject({
      method: "POST",
      url: "/contrib/enroll",
      payload: { pubJwk: key.publicJwk, proof: proofFor(key) },
      remoteAddress: "203.0.113.51",
    });
    expect(res.statusCode).toBe(403);
  }, 30_000);

  it("enroll -> tokens -> verify(spend): the full flow, with issuer/origin logs clean", async () => {
    const key = await generateReporterKey();

    const enrollRes = await app.inject({
      method: "POST",
      url: "/contrib/enroll",
      payload: {
        pubJwk: key.publicJwk,
        proof: { ...proofFor(key), accountAgeDays: "invalid" },
      },
    });
    expect(enrollRes.statusCode).toBe(200);
    const entitlement = enrollRes.json() as { reportingGrant: string; grantTokens: number };
    expect(entitlement.grantTokens).toBe(20);

    const keysRes = await app.inject({ method: "GET", url: "/contrib/issuer-keys" });
    const { keys } = keysRes.json() as { keys: { keyId: string; publicKey: string }[] };
    const publicKeyBytes = new Uint8Array(Buffer.from(keys[0]!.publicKey, "base64url"));

    const ctx = SERVER_REPORT_CTX;
    const client = new Client(BlindRSAMode.PSS);
    const origin = new Origin(BlindRSAMode.PSS);
    const challenge = origin.createTokenChallenge(
      DEFAULT_ISSUER_NAME,
      await redemptionContext(ctx),
    );
    const request = await client.createTokenRequest(challenge, publicKeyBytes);

    const tokensRes = await app.inject({
      method: "POST",
      url: "/contrib/tokens",
      payload: {
        reportingGrant: entitlement.reportingGrant,
        blindedRequest: Buffer.from(request.serialize()).toString("base64url"),
      },
    });
    expect(tokensRes.statusCode).toBe(200);
    const { token: tokenResponseB64 } = tokensRes.json() as { token: string };
    const token = await client.finalize(
      TokenResponse.deserialize(new Uint8Array(Buffer.from(tokenResponseB64, "base64url"))),
    );

    const verified = await app.tokenVerifier.verify(sql, token.serialize(), ctx, NOW);
    expect(verified).toBe(true);
    const replay = await app.tokenVerifier.verify(sql, token.serialize(), ctx, NOW);
    expect(replay).toBe(false);

    // Log separation: the issuer and origin loggers must never see the
    // enrolled keyId, proof fields, or the tokens-route request id.
    const tokensReqIds = capture.lines
      .filter((l) => {
        const req = l.parsed["req"] as { url?: string } | undefined;
        return req?.url === "/contrib/tokens";
      })
      .map((l) => String(l.parsed["reqId"]));
    expect(tokensReqIds.length).toBeGreaterThan(0);

    const issuerOrigin = capture.lines.filter(
      (l) => l.parsed["component"] === "issuer" || l.parsed["component"] === "origin",
    );
    expect(issuerOrigin.some((l) => l.parsed["component"] === "issuer")).toBe(true);
    expect(issuerOrigin.some((l) => l.parsed["component"] === "origin")).toBe(true);
    for (const line of issuerOrigin) {
      expect(line.raw).not.toContain(key.keyId);
      expect(line.raw).not.toContain("accountAgeDays");
      for (const reqId of tokensReqIds) {
        expect(line.raw).not.toContain(`"reqId":"${reqId}"`);
        expect(line.raw).not.toContain(`"reqId":${JSON.stringify(reqId)}`);
      }
    }

    // The origin side logs only purpose + outcome, never the token bytes.
    const originLines = issuerOrigin.filter((l) => l.parsed["component"] === "origin");
    for (const line of originLines) {
      expect(line.raw).not.toContain(Buffer.from(token.serialize()).toString("base64url"));
    }
  }, 120_000);

  async function grantFor(remoteAddress: string): Promise<string> {
    const key = await generateReporterKey();
    const res = await app.inject({
      method: "POST",
      url: "/contrib/enroll",
      payload: { pubJwk: key.publicJwk, proof: proofFor(key) },
      remoteAddress,
    });
    return (res.json() as { reportingGrant: string }).reportingGrant;
  }

  async function tokenRequestBody(): Promise<string> {
    const keysRes = await app.inject({ method: "GET", url: "/contrib/issuer-keys" });
    const { keys } = keysRes.json() as { keys: { publicKey: string }[] };
    const client = new Client(BlindRSAMode.PSS);
    const origin = new Origin(BlindRSAMode.PSS);
    const challenge = origin.createTokenChallenge(
      DEFAULT_ISSUER_NAME,
      await redemptionContext(SERVER_REPORT_CTX),
    );
    const request = await client.createTokenRequest(
      challenge,
      new Uint8Array(Buffer.from(keys[0]!.publicKey, "base64url")),
    );
    return Buffer.from(request.serialize()).toString("base64url");
  }

  it("over-quota issuance is 429 (quota keyed on the server-derived epoch)", async () => {
    const key = await generateReporterKey();
    const enrollRes = await app.inject({
      method: "POST",
      url: "/contrib/enroll",
      payload: { pubJwk: key.publicJwk, proof: proofFor(key) },
      remoteAddress: "203.0.113.20",
    });
    const { reportingGrant } = enrollRes.json() as { reportingGrant: string };

    // Seed the SERVER day epoch at cap — a client-chosen epoch cannot dodge it.
    await sql`INSERT INTO conditions.token_quota (key_id, epoch, issued)
      VALUES (${key.keyId}, '2026-07-12', 20)`;

    const res = await app.inject({
      method: "POST",
      url: "/contrib/tokens",
      payload: {
        reportingGrant,
        blindedRequest: await tokenRequestBody(),
        epoch: "2099-01-01",
      },
    });
    expect(res.statusCode).toBe(429);
  }, 60_000);

  it("two token requests from one grant in the same UTC day share ONE quota row", async () => {
    const key = await generateReporterKey();
    const enrollRes = await app.inject({
      method: "POST",
      url: "/contrib/enroll",
      payload: { pubJwk: key.publicJwk, proof: proofFor(key) },
      remoteAddress: "203.0.113.21",
    });
    const { reportingGrant } = enrollRes.json() as { reportingGrant: string };

    for (let i = 0; i < 2; i++) {
      const res = await app.inject({
        method: "POST",
        url: "/contrib/tokens",
        payload: { reportingGrant, blindedRequest: await tokenRequestBody() },
      });
      expect(res.statusCode).toBe(200);
    }

    const rows = await sql<{ epoch: string; issued: number }[]>`
      SELECT epoch, issued FROM conditions.token_quota WHERE key_id = ${key.keyId}`;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.epoch).toBe("2026-07-12");
    expect(rows[0]!.issued).toBe(2);
  }, 60_000);

  it("ignores a client-supplied epoch and taskId; the token verifies under the server context", async () => {
    const reportingGrant = await grantFor("203.0.113.22");
    const keysRes = await app.inject({ method: "GET", url: "/contrib/issuer-keys" });
    const { keys } = keysRes.json() as { keys: { publicKey: string }[] };
    const client = new Client(BlindRSAMode.PSS);
    const origin = new Origin(BlindRSAMode.PSS);
    // Client blinds against the SERVER context, but the body lies about epoch/taskId.
    const challenge = origin.createTokenChallenge(
      DEFAULT_ISSUER_NAME,
      await redemptionContext(SERVER_REPORT_CTX),
    );
    const request = await client.createTokenRequest(
      challenge,
      new Uint8Array(Buffer.from(keys[0]!.publicKey, "base64url")),
    );

    const res = await app.inject({
      method: "POST",
      url: "/contrib/tokens",
      payload: {
        reportingGrant,
        blindedRequest: Buffer.from(request.serialize()).toString("base64url"),
        epoch: "2099-01-01",
        taskId: "x",
      },
    });
    expect(res.statusCode).toBe(200);
    const token = await client.finalize(
      TokenResponse.deserialize(
        new Uint8Array(Buffer.from((res.json() as { token: string }).token, "base64url")),
      ),
    );
    // Quota never landed on the client's 2099 epoch — the server day owns it.
    const rows = await sql<{ epoch: string }[]>`
      SELECT epoch FROM conditions.token_quota WHERE epoch = '2099-01-01'`;
    expect(rows).toHaveLength(0);
    // And the token verifies under the server-derived context.
    await expect(
      app.tokenVerifier.verify(sql, token.serialize(), SERVER_REPORT_CTX, NOW),
    ).resolves.toBe(true);
  }, 60_000);

  it("rejects a non-report purpose with 400 (only 'report' is served here)", async () => {
    const reportingGrant = await grantFor("203.0.113.23");
    const res = await app.inject({
      method: "POST",
      url: "/contrib/tokens",
      payload: {
        reportingGrant,
        blindedRequest: await tokenRequestBody(),
        purpose: "probe",
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "unsupported purpose; only 'report' is served here" });
  }, 30_000);
});
