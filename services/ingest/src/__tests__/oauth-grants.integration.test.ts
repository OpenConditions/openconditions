import { SecretsKey } from "@openconditions/core/server";
import {
  type CatalogFeed,
  createFetchState,
  type DispatchGate,
  guardedFetch,
  type StoredGrant,
} from "@openconditions/ingest-framework";
import { productionRegistry } from "@openconditions/model-registry";
import {
  ensureObservationPartitions,
  retentionClasses,
  syncSources,
} from "@openconditions/storage";
import {
  createTestDatabase,
  dumpHolds,
  dumpTable,
  TEST_SECRETS_KEY,
  type TestDatabase,
} from "@openconditions/test-database";
import postgres from "postgres";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkAuthority } from "../authority/lease.js";
import {
  assertGrantsOpen,
  createOAuthGrants,
  pgOAuthGrantStore,
  writeGrant,
} from "../oauth-grants.js";
import { createRoleState, type RunDeps } from "../pipeline/run.js";
import { InFlight, shutdown } from "../shutdown.js";
import { approveFeed, runSource, testAuthority } from "./helpers/authority.js";
import { repoFeed } from "./helpers/catalog.js";
import { lossyProxy } from "./helpers/lossy-proxy.js";

/**
 * The OAuth2 grants in the database: two ingest processes that find the
 * access token expired together spend the refresh token once, a refused
 * refresh token stops the grant until a new login. The tokens are stored
 * sealed with the secrets key, never in clear.
 */

const HOUR = 3_600_000;
const NOW = Date.parse("2026-10-16T12:00:00Z");
const KEY = "eumetsat";
const TOKEN_URL = "https://user.eumetsat.int/cas/oauth2.0/accessToken";
const secrets = SecretsKey.parse(TEST_SECRETS_KEY);
const registry = productionRegistry();
const OTHER_KEY = SecretsKey.parse("ab".repeat(32));

let db: TestDatabase;
let sql: postgres.Sql;
/** A second pool, as another ingest process holds. */
let other: postgres.Sql;

beforeAll(async () => {
  db = await createTestDatabase();
  sql = db.sql;
  other = postgres(db.url, { max: 2 });
  await ensureObservationPartitions(sql, { now: new Date(), classes: retentionClasses(registry) });
}, 120_000);

afterAll(async () => {
  await other?.end();
  await db?.close();
}, 30_000);

beforeEach(async () => {
  await sql`TRUNCATE conditions.oauth_grant`;
});

/** EUMETSAT's token endpoint: rotates the refresh token on every answer, slowly, or answers `status`. */
function tokenEndpoint(answer: { status?: number; body?: unknown } = {}) {
  const requests: URLSearchParams[] = [];
  let issued = 1;
  const fn = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (String(input) !== TOKEN_URL) throw new Error(`unexpected request ${String(input)}`);
    requests.push(new URLSearchParams(String(init?.body)));
    await new Promise((resolve) => setTimeout(resolve, 200));
    if (answer.status !== undefined) {
      return new Response(JSON.stringify(answer.body ?? {}), { status: answer.status });
    }
    issued++;
    return new Response(
      JSON.stringify({
        access_token: `access-${issued}`,
        refresh_token: `refresh-${issued}`,
        expires_in: 28800,
        token_type: "Bearer",
      }),
    );
  }) as typeof fetch;
  return { fn, requests };
}

function grant(over: Partial<StoredGrant> = {}): StoredGrant {
  return {
    refreshToken: "refresh-1",
    refreshIssuedAt: NOW - HOUR,
    accessToken: "access-1",
    accessExpiresAt: NOW + 7 * HOUR,
    rejectedAt: null,
    lastError: null,
    lastErrorAt: null,
    updatedAt: NOW - HOUR,
    ...over,
  };
}

async function storeGrant(over: Partial<StoredGrant> = {}, key = KEY) {
  await pgOAuthGrantStore(sql, secrets).locked(key, (_stored, write) => write(grant(over)));
}

/** The grant's tokens as the store reads them. */
async function storedTokens(store = pgOAuthGrantStore(sql, secrets)) {
  const stored = await store.read(KEY);
  return { refresh_token: stored?.refreshToken, access_token: stored?.accessToken };
}

const feed = () => repoFeed("eumetsat-slstr-fires") as CatalogFeed;

/** A request whose tokens `fetchFn` answers for, sent by the egress guard. */
function grantRequest(fetchFn: typeof fetch, dispatch?: DispatchGate) {
  const auth = feed().auth;
  if (auth?.kind !== "oauth2-authorization-code") throw new Error("not a grant feed");
  const fetch = guardedFetch(
    fetchFn,
    { maxBytes: 10_000, timeoutMs: 20_000, maxRedirects: 0, ...(dispatch ? { dispatch } : {}) },
    {},
    async () => [{ address: "93.184.216.34", family: 4 }],
  );
  return { key: KEY, auth, clientId: "api-public-auth-code", fetch };
}

/** What the row says of a refresh under way and of its end. */
async function standing() {
  const [row] = await sql`
    SELECT refresh_started_at, rejected_at, last_error FROM conditions.oauth_grant`;
  return row;
}
const AS_IT_WAS = { refresh_started_at: null, rejected_at: null, last_error: null };

describe("the grants in conditions.oauth_grant", () => {
  it("is refreshed once by two processes that find the access token expired together", async () => {
    await storeGrant({ accessExpiresAt: NOW - 1 });
    const endpoint = tokenEndpoint();
    const process1 = createOAuthGrants(sql, secrets, () => NOW);
    const process2 = createOAuthGrants(other, secrets, () => NOW);
    const tokens = await Promise.all([
      process1.accessToken(grantRequest(endpoint.fn)),
      process2.accessToken(grantRequest(endpoint.fn)),
    ]);
    expect(tokens).toEqual(["access-2", "access-2"]);
    expect(endpoint.requests).toHaveLength(1);
    expect(endpoint.requests[0]?.get("refresh_token")).toBe("refresh-1");
    expect(await storedTokens()).toEqual({ refresh_token: "refresh-2", access_token: "access-2" });
  });

  it("never spends an interrupted reservation again, even after restart", async () => {
    await storeGrant({ accessExpiresAt: NOW - 1 });
    await sql`UPDATE conditions.oauth_grant SET refresh_started_at = now() - interval '1 day'`;
    const endpoint = tokenEndpoint();
    await expect(
      createOAuthGrants(other, secrets, () => NOW).accessToken(grantRequest(endpoint.fn)),
    ).rejects.toThrow(/log in/);
    expect(endpoint.requests).toHaveLength(0);
  });

  it.each([
    ["reservation", "answer"],
    ["completion", "answer"],
    ["completion", "commit"],
  ] as const)(
    "stores one rotation after losing the %s transaction's %s without another exchange",
    async (phase, loss) => {
      await storeGrant({ accessExpiresAt: NOW - 1 });
      const proxy = await lossyProxy(db.url);
      const lossy = postgres(proxy.url, { max: 1, onnotice: () => {} });
      try {
        const endpoint = tokenEndpoint();
        let lost = phase === "reservation" ? proxy.loseNext(loss) : undefined;
        const request = grantRequest(async (input, init) => {
          if (phase === "completion") lost = proxy.loseNext(loss);
          return endpoint.fn(input, init);
        });
        expect(await createOAuthGrants(lossy, secrets, () => NOW).accessToken(request)).toBe(
          "access-2",
        );
        await lost;
        expect(
          await createOAuthGrants(other, secrets, () => NOW).accessToken(grantRequest(endpoint.fn)),
        ).toBe("access-2");
        expect(endpoint.requests).toHaveLength(1);
        expect(await storedTokens()).toEqual({
          refresh_token: "refresh-2",
          access_token: "access-2",
        });
      } finally {
        await lossy.end({ timeout: 1 });
        await proxy.close();
      }
    },
  );

  it("never overwrites a concurrent login, even if the provider reused the refresh token", async () => {
    await storeGrant({ accessExpiresAt: NOW - 1 });
    const request = grantRequest(async () => {
      await other.begin((tx) =>
        writeGrant(tx, secrets, KEY, grant({ accessToken: "replacement" })),
      );
      return Response.json({ refresh_token: "superseded", access_token: "late" });
    });
    await expect(createOAuthGrants(sql, secrets, () => NOW).accessToken(request)).rejects.toThrow(
      /changed/,
    );
    expect(await storedTokens()).toEqual({
      refresh_token: "refresh-1",
      access_token: "replacement",
    });
  });

  it.each(["lost", "missing access token", "invalid rotation"])(
    "does not spend a token twice when the provider's answer was %s",
    async (failure) => {
      await storeGrant({ accessExpiresAt: NOW - 1 });
      let count = 0;
      const request = grantRequest(async () => {
        count++;
        if (failure === "lost") throw new Error("transport closed after dispatch");
        if (failure === "invalid rotation")
          return Response.json({ access_token: "new", refresh_token: null });
        return Response.json({ refresh_token: "rotated" });
      });
      await expect(
        createOAuthGrants(sql, secrets, () => NOW).accessToken(request),
      ).rejects.toThrow();
      await expect(
        createOAuthGrants(other, secrets, () => NOW).accessToken(request),
      ).rejects.toThrow(/log in/);
      expect(count).toBe(1);
    },
  );

  it("reserves nothing for a request that is not let go, nor while it is still held back", async () => {
    await storeGrant({ accessExpiresAt: NOW - 1 });
    const endpoint = tokenEndpoint();
    const paused = new Error("not asked: its account is to be left alone");
    let whileHeld: unknown;
    const held = grantRequest(endpoint.fn, async () => {
      // A process that ends here leaves the row like this.
      whileHeld = await standing();
      throw paused;
    });
    await expect(createOAuthGrants(sql, secrets, () => NOW).accessToken(held)).rejects.toBe(paused);
    expect(whileHeld).toEqual(AS_IT_WAS);
    expect(await standing()).toEqual(AS_IT_WAS);
    const next = createOAuthGrants(other, secrets, () => NOW);
    expect(await next.accessToken(grantRequest(endpoint.fn))).toBe("access-2");
    expect(endpoint.requests).toHaveLength(1);
  });

  it("takes back a reservation that was committed once its caller had given up", async () => {
    await storeGrant({ accessExpiresAt: NOW - 1 });
    const endpoint = tokenEndpoint();
    const caller = new AbortController();
    const reason = new Error("the process stops");
    const held = await other.reserve();
    let refreshing: Promise<unknown>;
    try {
      await held`BEGIN`;
      await held`SELECT 1 FROM conditions.oauth_grant FOR UPDATE`;
      refreshing = createOAuthGrants(sql, secrets, () => NOW)
        .accessToken(grantRequest(endpoint.fn), caller.signal)
        .catch((err: unknown) => err);
      await expect
        .poll(async () => {
          const [waiting] = await held`
            SELECT count(*)::int AS n FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event_type = 'Lock'`;
          return waiting?.["n"];
        })
        .toBe(1);
      caller.abort(reason);
    } finally {
      await held`COMMIT`;
      held.release();
    }
    expect(await refreshing).toBe(reason);
    expect(await standing()).toEqual(AS_IT_WAS);
    expect(endpoint.requests).toEqual([]);
    const next = createOAuthGrants(other, secrets, () => NOW);
    expect(await next.accessToken(grantRequest(endpoint.fn))).toBe("access-2");
  });

  it("takes it back later where the database was away", async () => {
    await storeGrant({ accessExpiresAt: NOW - 1 });
    const endpoint = tokenEndpoint();
    const caller = new AbortController();
    let away = 1;
    const flaky = new Proxy(sql, {
      apply(target, self, args: [readonly string[], ...unknown[]]) {
        if (args[0].join("").includes("refresh_started_at = NULL") && away-- > 0) {
          return Promise.reject(new Error("the database is away"));
        }
        return Reflect.apply(target, self, args);
      },
      get(target, key) {
        if (key !== "begin") return Reflect.get(target, key);
        return async (...args: Parameters<typeof target.begin>) => {
          const result = await target.begin(...args);
          // It is reserved now, and given up before the token goes.
          caller.abort(new Error("the process stops"));
          return result;
        };
      },
    });
    await expect(
      createOAuthGrants(flaky, secrets, () => NOW).accessToken(
        grantRequest(endpoint.fn),
        caller.signal,
      ),
    ).rejects.toThrow("the process stops");
    expect((await standing())?.["refresh_started_at"]).toBeTruthy();
    await expect.poll(standing, { timeout: 15_000, interval: 250 }).toEqual(AS_IT_WAS);
    expect(endpoint.requests).toEqual([]);
  });

  it("leaves another's reservation alone when it loses the race for it", async () => {
    await storeGrant({ accessExpiresAt: NOW - 1 });
    const slow = tokenEndpoint();
    const winner = createOAuthGrants(sql, secrets, () => NOW);
    const loser = createOAuthGrants(other, secrets, () => NOW);
    let first: Promise<string> | undefined;
    const late = grantRequest(slow.fn, async () => {
      // The other one reserves the same version while this one waits at its gate.
      first ??= winner.accessToken(grantRequest(slow.fn));
      await expect.poll(async () => (await standing())?.["refresh_started_at"]).toBeTruthy();
      return () => {};
    });
    expect(await loser.accessToken(late)).toBe("access-2");
    expect(await first).toBe("access-2");
    expect(slow.requests).toHaveLength(1);
  });

  it("persists the rotated refresh token sealed, never in clear", async () => {
    await storeGrant({ accessExpiresAt: NOW - 1 });
    const endpoint = tokenEndpoint();
    await createOAuthGrants(sql, secrets, () => NOW).accessToken(grantRequest(endpoint.fn));
    const dump = await dumpTable(sql, "oauth_grant");
    for (const token of ["refresh-1", "refresh-2", "access-1", "access-2"]) {
      expect(dumpHolds(dump, token)).toBe(false);
    }
    const [row] = await sql`
      SELECT octet_length(refresh_token_iv) AS iv, octet_length(refresh_token_tag) AS tag,
             octet_length(access_token_iv) AS access_iv
      FROM conditions.oauth_grant`;
    expect(row).toEqual({ iv: 12, tag: 16, access_iv: 12 });
    expect(await storedTokens()).toEqual({ refresh_token: "refresh-2", access_token: "access-2" });
  });

  it("reads the tokens back after a restart: a new pool and the key read anew", async () => {
    await storeGrant();
    const restarted = postgres(db.url, { max: 1 });
    try {
      const store = pgOAuthGrantStore(restarted, SecretsKey.parse(TEST_SECRETS_KEY));
      expect(await storedTokens(store)).toEqual({
        refresh_token: "refresh-1",
        access_token: "access-1",
      });
    } finally {
      await restarted.end();
    }
  });

  it("stores a grant with no access token as nulls, and reads it back so", async () => {
    await storeGrant({ accessToken: null, accessExpiresAt: null });
    const [row] = await sql`
      SELECT access_token_ciphertext, access_token_iv, access_token_tag FROM conditions.oauth_grant`;
    expect(row).toEqual({
      access_token_ciphertext: null,
      access_token_iv: null,
      access_token_tag: null,
    });
    expect(await storedTokens()).toEqual({ refresh_token: "refresh-1", access_token: null });
  });

  it("refuses at start a key that cannot open the stored grants, naming the grant", async () => {
    await storeGrant();
    await expect(assertGrantsOpen(sql, secrets)).resolves.toBeUndefined();
    const failure = assertGrantsOpen(sql, OTHER_KEY);
    await expect(failure).rejects.toThrow(
      /^wrong key: OPENCONDITIONS_SECRETS_KEY cannot decrypt conditions\.oauth_grant\.refresh_token of the row eumetsat/,
    );
    await expect(failure).rejects.not.toThrow(/refresh-1|access-1/);
  });

  it("does not open a token copied into another grant's row", async () => {
    await storeGrant();
    await storeGrant({ refreshToken: "refresh-acme", accessToken: null }, "acme");
    await sql`
      UPDATE conditions.oauth_grant AS acme SET
        refresh_token_ciphertext = e.refresh_token_ciphertext,
        refresh_token_iv = e.refresh_token_iv,
        refresh_token_tag = e.refresh_token_tag
      FROM conditions.oauth_grant AS e
      WHERE acme.grant_key = 'acme' AND e.grant_key = ${KEY}`;
    await expect(pgOAuthGrantStore(sql, secrets).read("acme")).rejects.toThrow(
      /wrong key: .*conditions\.oauth_grant\.refresh_token of the row acme/,
    );
    await expect(assertGrantsOpen(sql, secrets)).rejects.toThrow(/of the row acme/);
  });

  it("does not open an access token copied into the refresh token's columns", async () => {
    await storeGrant();
    await sql`
      UPDATE conditions.oauth_grant SET
        refresh_token_ciphertext = access_token_ciphertext,
        refresh_token_iv = access_token_iv,
        refresh_token_tag = access_token_tag`;
    await expect(pgOAuthGrantStore(sql, secrets).read(KEY)).rejects.toThrow(
      /wrong key: .*conditions\.oauth_grant\.refresh_token of the row eumetsat/,
    );
  });

  it("refuses an IV or tag of the wrong length, or a token stored only in part", async () => {
    const value = Buffer.alloc(16);
    await expect(
      sql`
        INSERT INTO conditions.oauth_grant
          (grant_key, refresh_token_ciphertext, refresh_token_iv, refresh_token_tag,
           refresh_issued_at)
        VALUES ('short', ${value}, ${Buffer.alloc(11)}, ${value}, now())`,
    ).rejects.toThrow(/oauth_grant_refresh_token_check/);
    await expect(
      sql`
        INSERT INTO conditions.oauth_grant
          (grant_key, refresh_token_ciphertext, refresh_token_iv, refresh_token_tag,
           refresh_issued_at, access_token_ciphertext)
        VALUES ('partial', ${value}, ${Buffer.alloc(12)}, ${value}, now(), ${value})`,
    ).rejects.toThrow(/oauth_grant_access_token_check/);
  });

  it("stops a grant whose refresh token is refused until it is logged in again", async () => {
    await storeGrant({ accessExpiresAt: NOW - 1 });
    const endpoint = tokenEndpoint({ status: 400, body: { error: "invalid_grant" } });
    const login = 'log in with "node dist/instance.js login eumetsat" in the ingest container';
    await expect(
      createOAuthGrants(sql, secrets, () => NOW).accessToken(grantRequest(endpoint.fn)),
    ).rejects.toThrow(login);
    await expect(
      createOAuthGrants(other, secrets, () => NOW).accessToken(grantRequest(endpoint.fn)),
    ).rejects.toThrow(login);
    expect(endpoint.requests).toHaveLength(1);
    expect(await storedTokens()).toEqual({ refresh_token: "refresh-1", access_token: null });
    const [row] = await sql`SELECT rejected_at, last_error FROM conditions.oauth_grant`;
    expect(row).toEqual({ rejected_at: new Date(NOW), last_error: "HTTP 400 invalid_grant" });
  });
});

describe("a refresh that was sent when the work it is for ends", () => {
  /** A provider at work on the token for `answersInMs` once `sent` was told of it. */
  const slowProvider = (sent: () => void, answersInMs: number) =>
    (async (input: Parameters<typeof fetch>[0]) => {
      if (String(input) !== TOKEN_URL) return new Response("{}", { status: 404 });
      sent();
      await new Promise((resolve) => setTimeout(resolve, answersInMs));
      return Response.json({
        access_token: "access-2",
        refresh_token: "refresh-2",
        expires_in: 3600,
      });
    }) as typeof fetch;

  /** One poll of the feed of the login, on the connections `pool`. */
  async function poll(transport: typeof fetch, over: Partial<RunDeps> = {}, pool = sql) {
    const src = { ...feed(), ...limitedBy };
    const now = Date.now();
    await storeGrant({
      refreshIssuedAt: now - HOUR,
      updatedAt: now - HOUR,
      accessToken: null,
      accessExpiresAt: null,
    });
    await syncSources(sql, [src]);
    await approveFeed(sql, src);
    return runSource(src, {
      sql: pool,
      fetch: transport,
      roles: createRoleState(),
      fetchState: createFetchState(),
      grantSession: (permit) => createOAuthGrants(pool, secrets, Date.now, permit),
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      now: () => new Date().toISOString(),
      model: { registry, instanceId: "test.local" },
      ...over,
    });
  }
  let limitedBy: Partial<CatalogFeed> = {};

  beforeEach(async () => {
    limitedBy = {};
    // What the case before left under way would have to be waited for.
    await sql`TRUNCATE conditions.dispatch_reservation, conditions.source_poll_attempt CASCADE`;
    for (const level of ["info", "warn", "error"] as const) {
      vi.spyOn(console, level).mockImplementation(() => {});
    }
  });
  afterEach(() => vi.restoreAllMocks());

  const RENEWED = { refresh_token: "refresh-2", access_token: "access-2" };

  it("keeps the login where the feed is changed or paused meanwhile", async () => {
    const retired = new AbortController();
    const provider = slowProvider(
      () => setTimeout(() => retired.abort(new Error("the feed is read another way now")), 50),
      300,
    );
    expect(await poll(provider, { retired: retired.signal })).toMatchObject({ superseded: true });
    expect(await standing()).toEqual(AS_IT_WAS);
    expect(await storedTokens()).toEqual(RENEWED);
  });

  it("keeps the login where the process loses its role meanwhile", async () => {
    const role = new AbortController();
    const held = await testAuthority(sql);
    const authority: WorkAuthority = {
      owner: held.owner,
      store: held.store,
      signal: role.signal,
      get assured() {
        return !role.signal.aborted;
      },
    };
    const provider = slowProvider(
      () =>
        setTimeout(async () => {
          // Another process has it by the time the provider answers.
          await other`UPDATE conditions.ingest_role_lease SET incarnation = incarnation + 1`;
          role.abort(new Error("lost the role"));
        }, 50),
      300,
    );
    expect(await poll(provider, { authority })).toMatchObject({ superseded: true });
    expect(await standing()).toEqual(AS_IT_WAS);
    expect(await storedTokens()).toEqual(RENEWED);
  });

  it("keeps the login where the budget of the poll is used up meanwhile", async () => {
    limitedBy = { acquisitionLimits: { requests: 5, bytes: 100_000, deadlineSec: 1 } };
    expect(await poll(slowProvider(() => {}, 1_200))).toMatchObject({
      error: expect.stringContaining("deadline"),
    });
    expect(await standing()).toEqual(AS_IT_WAS);
    expect(await storedTokens()).toEqual(RENEWED);
  });

  it("stores nothing where the login was taken away meanwhile", async () => {
    const retired = new AbortController();
    const provider = slowProvider(
      () =>
        setTimeout(async () => {
          await sql`DELETE FROM conditions.oauth_grant`;
          retired.abort(new Error("the login was revoked"));
        }, 50),
      300,
    );
    expect(await poll(provider, { retired: retired.signal })).toMatchObject({ superseded: true });
    expect(await standing()).toBeUndefined();
  });

  it.each([
    ["is waited for by a shutdown that", 300, { refresh_started_at: null }],
    ["does not hold up a shutdown for long that", 2_000, { refresh_started_at: expect.any(Date) }],
  ])("%s comes meanwhile", async (_what, answersInMs, expected) => {
    const pool = postgres(db.url, { max: 4, onnotice: () => {} });
    const inFlight = new InFlight();
    let sent = () => {};
    const going = new Promise<void>((resolve) => {
      sent = resolve;
    });
    const ended = inFlight
      .track(poll(slowProvider(sent, answersInMs), {}, pool))
      .catch((err: unknown) => err);
    await going;
    const started = performance.now();
    await shutdown({ stop: [], background: [inFlight], databases: [pool], budgetMs: 800 });
    expect(performance.now() - started).toBeLessThan(1_900);
    expect(await standing()).toMatchObject(expected);
    if (answersInMs < 800) expect(await storedTokens()).toEqual(RENEWED);
    await ended;
  });
});

describe("a provider's last refresh token", () => {
  const grant = (refreshToken: string): StoredGrant => ({
    refreshToken,
    refreshIssuedAt: NOW,
    accessToken: null,
    accessExpiresAt: null,
    rejectedAt: null,
    lastError: null,
    lastErrorAt: null,
    updatedAt: NOW,
  });

  it.each(["answer", "commit"] as const)(
    "is stored although the %s of its commit was lost",
    async (loss) => {
      const proxy = await lossyProxy(db.url);
      const lossy = postgres(proxy.url, { max: 1, onnotice: () => {} });
      try {
        const store = pgOAuthGrantStore(lossy, secrets);
        void proxy.loseNext(loss);
        const answer = await store.locked(KEY, async (_before, write) => {
          await write(grant("refresh-2"));
          return "renewed";
        });
        expect(answer).toBe("renewed");
        expect((await pgOAuthGrantStore(sql, secrets).read(KEY))?.refreshToken).toBe("refresh-2");
      } finally {
        await lossy.end({ timeout: 1 });
        await proxy.close();
      }
    },
  );
});
