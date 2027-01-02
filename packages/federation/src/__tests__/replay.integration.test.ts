/**
 * A signature is taken once, for as long as any clock would take it: whatever
 * it says of its own lifetime, across a restart and by two processes at once.
 */
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CLOCK_SKEW_SEC,
  databaseNonceStore,
  EXPIRES_WINDOW_SEC,
  generateInstanceKey,
  type InstanceKey,
  type NonceStore,
  pruneNonces,
  signMessage,
  verifyMessage,
} from "../index.js";

const CREATED = Math.floor(Date.parse("2026-10-01T10:00:00Z") / 1000);
const URL = "https://publisher.example/peer/checks";

let db: TestDatabase;
let key: InstanceKey;

beforeAll(async () => {
  db = await createTestDatabase();
  key = await generateInstanceKey("2026-10-01T09:00:00Z");
}, 60_000);
afterAll(async () => {
  await db?.close();
});

const sign = (times: { created?: number; expires?: number } = {}) =>
  signMessage({
    method: "POST",
    url: URL,
    headers: {},
    keyId: key.keyId,
    privateKey: key.privateKey,
    created: CREATED,
    ...times,
  });

const verify = (headers: Record<string, string>, now: number, nonceStore: NonceStore) =>
  verifyMessage({
    method: "POST",
    url: URL,
    headers,
    now,
    nonceStore,
    resolvePublicKey: async () => key.publicKey,
  });

describe("a signature's lifetime", () => {
  const nonces = () => databaseNonceStore(db.sql);

  it.each([
    ["longer than a minute", { expires: CREATED + EXPIRES_WINDOW_SEC + 1 }],
    ["of nothing", { expires: CREATED }],
    ["that ends before it begins", { expires: CREATED - 5 }],
  ])("%s is refused, however fresh it is", async (_which, times) => {
    const { headers } = await sign(times);
    expect(await verify(headers, CREATED + 1, nonces())).toEqual({ ok: false, reason: "expired" });
  });

  it("is good from a skew before it begins to a skew after it ends, and no second longer", async () => {
    const end = CREATED + EXPIRES_WINDOW_SEC;
    for (const [now, ok] of [
      [CREATED - CLOCK_SKEW_SEC - 1, false],
      [CREATED - CLOCK_SKEW_SEC, true],
      [end + CLOCK_SKEW_SEC, true],
      [end + CLOCK_SKEW_SEC + 1, false],
    ] as const) {
      expect((await verify((await sign()).headers, now, nonces())).ok, String(now - CREATED)).toBe(
        ok,
      );
    }
  });
});

describe("a signature taken once", () => {
  it("is not taken again at the last instant it could be, by a process that started since", async () => {
    const { headers } = await sign();
    // Taken by a clock that is behind, replayed to one that is ahead: two minutes apart.
    const first = CREATED - CLOCK_SKEW_SEC;
    const last = CREATED + EXPIRES_WINDOW_SEC + CLOCK_SKEW_SEC;
    expect((await verify(headers, first, databaseNonceStore(db.sql))).ok).toBe(true);
    // The check counts whole seconds, so it takes the signature until the next one begins.
    await pruneNonces(db.sql, new Date(last * 1000 + 999).toISOString());
    expect(await verify(headers, last, databaseNonceStore(db.sql))).toEqual({
      ok: false,
      reason: "replayed",
    });
    expect(await pruneNonces(db.sql, new Date((last + 60) * 1000).toISOString())).toBeGreaterThan(
      0,
    );
    expect(await verify(headers, last + 1, databaseNonceStore(db.sql))).toMatchObject({
      reason: "expired",
    });
  });

  it("is taken by one of two processes that receive it at once", async () => {
    const { headers } = await sign();
    const results = await Promise.all(
      Array.from({ length: 8 }, () => verify(headers, CREATED, databaseNonceStore(db.sql))),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(1);
  });

  it("keeps its nonce for others when it was no signature at all", async () => {
    const { headers } = await sign();
    const store = databaseNonceStore(db.sql);
    const forged = { ...headers, Signature: `oc=:${Buffer.alloc(64).toString("base64")}:` };
    expect(await verify(forged, CREATED, store)).toMatchObject({ reason: "bad-signature" });
    expect((await verify(headers, CREATED, store)).ok).toBe(true);
  });
});
