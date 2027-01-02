import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SecretsKey, sealInstanceId } from "@openconditions/core/server";
import { switchAuthority } from "@openconditions/federation";
import { syncSources } from "@openconditions/storage";
import {
  createTestDatabase,
  TEST_SECRETS_KEY,
  type TestDatabase,
} from "@openconditions/test-database";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { JobRefused } from "../authority/auxiliary.js";
import { storedAccounts } from "../authority/provider-account.js";
import { variableOf } from "../credentials/deployment.js";
import { setDigest } from "../credentials/sets.js";
import { importers } from "../importers/installed.js";
import { commandWork } from "../ops/command-work.js";
import { admitWork, approveFeed, testAuthority } from "./helpers/authority.js";
import { repoFeed } from "./helpers/catalog.js";

const ROOT = join(import.meta.dirname, "../../../..");
const feed = repoFeed("fr-irve-charging");
const INSTANCE = "test.example.org";
const URL_ASKED = "https://93.184.216.34/file";
let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
  await sealInstanceId(db.sql, INSTANCE);
});
afterAll(() => db?.close());
beforeEach(async () => {
  await db.sql`TRUNCATE conditions.ingest_role_lease, conditions.source_poll_attempt,
                        conditions.dispatch_reservation, conditions.source_approval,
                        conditions.provider_account, conditions.provider_credential,
                        conditions.importer_withdrawal, conditions.source_authority, conditions.source CASCADE`;
});
afterEach(() => vi.restoreAllMocks());

const reservations = () => db.sql`SELECT role, source_id FROM conditions.dispatch_reservation`;

describe("an operator's command", () => {
  it("ends a command without an approval even when the source has already switched back", async () => {
    const transport = vi.fn(async () => new Response("ok"));
    const work = commandWork(db.sql, INSTANCE, "test", transport);
    const choose = (origin: string | null) =>
      switchAuthority(db.sql, {
        sourceId: feed.id,
        origin,
        by: "test",
        now: new Date().toISOString(),
      });
    await expect(
      work(feed, async ({ fetch }) => {
        await choose("peer.example.org");
        await choose(null);
        return fetch(URL_ASKED);
      }),
    ).rejects.toThrow(JobRefused);
    expect(transport).not.toHaveBeenCalled();
    await work(feed, ({ fetch }) => fetch(URL_ASKED));
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("asks as admitted work of its feed, each request reserved, and leaves nothing behind", async () => {
    let during: unknown;
    const transport = vi.fn(async () => {
      during = await reservations();
      return new Response("ok");
    });
    const answer = await commandWork(
      db.sql,
      INSTANCE,
      "test",
      transport,
    )(feed, async ({ fetch }) => (await fetch(URL_ASKED)).text());
    expect(answer).toBe("ok");
    expect(during).toEqual([{ role: "operator", source_id: feed.id }]);
    expect(
      await db.sql`
      SELECT source, purpose, role, outcome, approval_epoch, published
        FROM conditions.source_poll_attempt`,
    ).toEqual([
      {
        source: feed.id,
        purpose: "operator",
        role: "operator",
        outcome: "changed",
        approval_epoch: null,
        published: false,
      },
    ]);
    const [lease] = await db.sql`SELECT released_at FROM conditions.ingest_role_lease`;
    expect(lease!["released_at"]).not.toBeNull();
  });

  it("does not ask while the service polls the feed, nor lets it poll meanwhile", async () => {
    const authority = await testAuthority(db.sql);
    await approveFeed(db.sql, feed);
    const poll = () =>
      admitWork(authority, { feed, purpose: "poll", at: new Date().toISOString() });
    const transport = vi.fn(async () => new Response("ok"));
    const work = commandWork(db.sql, INSTANCE, "test", transport);

    await work(feed, async () => {
      expect(await poll()).toEqual({ refused: { reason: "busy" } });
    });
    expect(await poll()).toHaveProperty("permit");
    await expect(work(feed, ({ fetch }) => fetch(URL_ASKED))).rejects.toThrow(JobRefused);
    expect(transport).not.toHaveBeenCalled();
  });

  it("goes by what the instance holds of its feed's accounts, not by the environment beside it", async () => {
    const keyed = repoFeed("gb-plug-charging");
    const variable = variableOf("gb-plug-charging.api_key") as string;
    const env = {
      OPENCONDITIONS_INSTANCE_ID: "test.example.org",
      OPENCONDITIONS_SECRETS_KEY: TEST_SECRETS_KEY,
      [variable]: "s3cret",
    };
    const held = () =>
      commandWork(
        db.sql,
        INSTANCE,
        "test",
        vi.fn(),
        env,
      )(keyed, ({ credentials }) => credentials());
    expect(await held()).toEqual({ "gb-plug-charging.api_key": "s3cret" });
    const context = {
      instanceId: "test.example.org",
      secretsKey: SecretsKey.parse(TEST_SECRETS_KEY),
    };
    await db.sql`
      INSERT INTO conditions.provider_credential (account, revoked_at, revoked_digest)
      VALUES ('gb-plug-charging', now(), ${setDigest(context, "gb-plug-charging", { api_key: "s3cret" })})`;
    await expect(held()).rejects.toThrow(/were revoked/);
  });

  it("runs no importer its publisher withdrew", async () => {
    const refuse = vi.spyOn(importers(), "refuse");
    const digest = "d".repeat(64);
    await db.sql`
      INSERT INTO conditions.importer_withdrawal (digest, reason, withdrawn_at)
      VALUES (${digest}, 'a mistake', now())`;
    await commandWork(db.sql, INSTANCE, "test", vi.fn())(feed, async () => "done");
    expect([...(refuse.mock.calls[0]?.[0] ?? [])]).toEqual([digest]);
  });

  it("does not ask for a feed whose display was denied", async () => {
    await syncSources(db.sql, [feed]);
    await db.sql`
      UPDATE conditions.source
         SET effective_policy = jsonb_set(effective_policy, '{denied}', '["display"]')`;
    const transport = vi.fn(async () => new Response("ok"));
    const work = commandWork(db.sql, INSTANCE, "test", transport);
    await expect(work(feed, ({ fetch }) => fetch(URL_ASKED))).rejects.toThrow(JobRefused);
    expect(transport).not.toHaveBeenCalled();
  });

  it("closes the attempt as failed and gives the role up when it throws", async () => {
    const work = commandWork(db.sql, INSTANCE, "test", vi.fn());
    await expect(work(feed, () => Promise.reject(new Error("no file")))).rejects.toThrow("no file");
    expect(await db.sql`SELECT outcome, error FROM conditions.source_poll_attempt`).toEqual([
      { outcome: "failed", error: "no file" },
    ]);
    expect(await work(feed, async () => "again")).toBe("again");
  });
});

describe("a publisher's account in the database", () => {
  const budget = { windowMs: 86_400_000, requests: 2, bytes: 100 };

  it("is one for every process: charges add up and a refused one costs nothing", async () => {
    const [one, two] = [storedAccounts(db.sql)("host"), storedAccounts(db.sql)("host")];
    await one.charge(budget, 60);
    await expect(two.charge(budget, 41)).rejects.toThrow(/budget exceeded/);
    await one.refund(30);
    await two.charge(budget, 41);
    expect(await one.read()).toEqual({ notBefore: 0, failures: 0, requests: 2, bytes: 71 });
    await expect(one.charge(budget, 0)).rejects.toThrow(/budget exceeded/);
  });

  it("opens a new window once the old one is over, and keeps the pause apart from it", async () => {
    const account = storedAccounts(db.sql)("host");
    await account.charge(budget, 100);
    const until = Date.parse("2030-01-01T00:00:00Z");
    await account.pause(until, 3);
    await db.sql`UPDATE conditions.provider_account SET opened_at = now() - interval '25 hours'`;
    await account.charge(budget, 10);
    expect(await account.read()).toEqual({ notBefore: until, failures: 3, requests: 1, bytes: 10 });
    await account.pause(0, 0);
    expect(await account.read()).toMatchObject({ notBefore: 0, failures: 0 });
  });

  it("never charges two concurrent requests for one free place", async () => {
    const charges = await Promise.allSettled(
      Array.from({ length: 5 }, () => storedAccounts(db.sql)("host").charge(budget, 1)),
    );
    expect(charges.filter((c) => c.status === "fulfilled")).toHaveLength(2);
  });
});

it("no command opens a way to a publisher of its own", () => {
  // What may build a guarded transport beside admitted work, and why.
  const allowed = new Map([
    ["scripts/export-atlas.ts", "reads the registries of catalogue parents, before any instance"],
    ["scripts/feeds-check.ts", "the catalogue's monitor, which runs where no instance is"],
    ["scripts/lib/feed-discovery/acquire.ts", "reads national portals, which are no feed's"],
  ]);
  const files = ["services/ingest/src/ops", "scripts"].flatMap((directory) =>
    readdirSync(join(ROOT, directory), { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".ts") && !file.includes("__tests__"))
      .map((file) => `${directory}/${file}`),
  );
  const open = files.filter((file) => {
    const source = readFileSync(join(ROOT, file), "utf8");
    // The gate that states this rule names the function in its messages.
    return file !== "scripts/check-egress-http.ts" && /\bguardedFetch\(/.test(source);
  });
  expect(open.sort()).toEqual([...allowed.keys()].sort());
});
