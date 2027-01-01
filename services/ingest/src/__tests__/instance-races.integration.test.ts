import type { CatalogFeed } from "@openconditions/ingest-framework";
import postgres from "postgres";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readApprovals } from "../acquisition/stored.js";
import { JobRefused, type JobWork } from "../authority/auxiliary.js";
import { workGate } from "../authority/dispatch.js";
import { guardEffects, type WorkPermit } from "../authority/permit.js";
import { InstanceOperations } from "../instance/operations.js";
import { settleInstance } from "../instance/settle.js";
import { readRoleView } from "../instance/view.js";
import { commandWork } from "../ops/command-work.js";
import { admitWork } from "./helpers/authority.js";
import {
  CATALOGUE,
  GEONET,
  geonetReader,
  INSTANCE,
  IRVE,
  irveReader,
  MINETUR,
  readerOwnedCheckpoint,
  readers,
  type TestInstance,
  testInstance,
  testRelease,
  tryingRunner,
  WHO,
} from "./helpers/instance.js";
import { lossyProxy } from "./helpers/lossy-proxy.js";

/** Decisions about the instance, and what comes in between them. */

const MINETUR_READER = "fuel/registers";
/** The reader of a family as another artifact. */
const otherReader = (family: string) => ({
  ...readers().find((known) => known.family === family)!,
  code: Buffer.from(`${family} again`),
});

let t: TestInstance;
afterEach(async () => {
  await t?.close();
  vi.restoreAllMocks();
});

const approvalOf = async (id: string) => (await readApprovals(t.sql)).get(id);
const blockersOf = (decision: { result: unknown }) =>
  (decision.result as { blockers?: { code: string; message: string }[] }).blockers ?? [];
const installed = async () => (await t.operations.status()).release?.sequence;
/** A statement that runs as soon as `table` is next written, in the transaction that writes it. */
async function atWrite(table: string, body: string) {
  await t.sql.unsafe(`
    CREATE FUNCTION conditions.at_write() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN ${body} RETURN NULL; END $$;
    CREATE TRIGGER at_write AFTER INSERT OR UPDATE OR DELETE ON conditions.${table}
      FOR EACH STATEMENT EXECUTE FUNCTION conditions.at_write()`);
}
const waiting = (n: number) =>
  expect
    .poll(
      async () =>
        (
          await t.sql`SELECT 1 FROM pg_stat_activity
                       WHERE datname = current_database() AND wait_event_type = 'Lock'`
        ).length,
      { timeout: 10_000, interval: 5 },
    )
    .toBe(n);

/** A poll of a feed as the primary's plan has it now. */
async function admitted(id: string): Promise<{ permit: WorkPermit; feed: CatalogFeed }> {
  const owner = await t.hold("primary");
  const feed = (await readRoleView(t.ctx, "primary")).plan.bulk.find((known) => known.id === id);
  if (feed === undefined) throw new Error(`${id} is not polled`);
  const authority = { owner, assured: true, signal: new AbortController().signal, store: t.sql };
  const admission = await admitWork(authority, {
    feed,
    purpose: "poll",
    at: "2030-01-01T00:00:00Z",
  });
  if (!("permit" in admission)) throw new Error(JSON.stringify(admission));
  return { permit: admission.permit, feed };
}

describe("a feed given to the other process and back", () => {
  it("is never again worked for by what was admitted before", async () => {
    t = await testInstance();
    await t.approve(MINETUR);
    const { permit } = await admitted(MINETUR);
    const before = await approvalOf(MINETUR);
    // No process is at work that would have to try the reader first.
    await t.release("primary");
    await t.apply({ feeds: { [MINETUR]: { role: "heavy" } } });
    await t.apply({ feeds: { [MINETUR]: { role: "primary" } } });
    await t.hold("primary");
    expect(await approvalOf(MINETUR)).toMatchObject({
      delegated: false,
      epoch: before!.epoch,
      generation: before!.generation + 2,
    });
    await expect(t.sql.begin((tx) => guardEffects(tx, permit))).rejects.toThrow(/superseded/);
  });
});

describe("the last look before a release is installed", () => {
  beforeEach(readerOwnedCheckpoint);
  const withState = (sequence: number, state: { version: number; reads: number[] }) =>
    testRelease(sequence, {
      readers: readers({ geonet: geonetReader(`geonet ${sequence}`, state) }),
    });
  const keep = (
    sql: postgres.Sql | postgres.TransactionSql,
    version: number,
    slot = "hazards/geonet",
  ) => sql`
    INSERT INTO conditions.importer_checkpoint
      (source_id, scope, slot, version, revision, as_of, coverage, importer, data)
    VALUES (${GEONET}, 'source', ${slot}, ${version}, 1, now(), '{}', 'test', 'x')`;

  /** A downgrade whose new reader knows states of version 1 alone. */
  async function downgrading() {
    t = await testInstance({ image: withState(3, { version: 2, reads: [1, 2] }) });
    expect((await t.approve(GEONET)).outcome).toBe("committed");
    const older = withState(2, { version: 1, reads: [1] });
    await t.operations.import(await t.publisher.publish(older), WHO);
    return { release: { digest: older.digest, downgrade: true as const } };
  }

  it("finds the first state a feed ever kept, stored while the readers were tried", async () => {
    const back = await downgrading();
    t.ctx.importers = tryingRunner(new Map(), async () => {
      await keep(t.sql, 2);
    });
    const decision = await t.apply(back);
    expect(decision.outcome).toBe("refused");
    expect(blockersOf(decision)[0]?.message).toContain(`${GEONET} keeps a state of version 2`);
    expect(await installed()).toBe(3);
  });

  it("rejects a state of the expected version committed by a different slot during preflight", async () => {
    const back = await downgrading();
    t.ctx.importers = tryingRunner(new Map(), async () => {
      await keep(t.sql, 1, "hazards/jma-xml");
    });
    const decision = await t.apply(back);
    expect(decision.outcome).toBe("refused");
    expect(blockersOf(decision)[0]?.message).toMatch(/hazards\/jma-xml.*hazards\/geonet/);
    expect(await installed()).toBe(3);
  });

  it("waits for a publication that is just storing one, and keeps the next one out", async () => {
    const back = await downgrading();
    const { permit } = await admitted(GEONET);
    const holding = new AbortController();
    let isStored = () => {};
    const stored = new Promise<void>((resolve) => {
      isStored = resolve;
    });
    const writing = t.sql.begin(async (tx) => {
      await keep(tx, 2);
      await guardEffects(tx, permit);
      isStored();
      await new Promise((resolve) => holding.signal.addEventListener("abort", resolve));
    });
    writing.catch(() => {});
    await Promise.race([stored, writing]);
    // The process is gone by now, and nobody is left that had to try the reader.
    await t.sql`UPDATE conditions.ingest_role_lease SET expires_at = clock_timestamp()`;
    const applying = t.apply(back);
    await waiting(1);
    holding.abort();
    await writing;
    const decision = await applying;
    expect(decision.outcome).toBe("refused");
    expect(blockersOf(decision)[0]?.message).toContain("state of version 2");
    expect(await installed()).toBe(3);
  });
});

describe("an operator who decides while an image settles", () => {
  const terms = {
    "feeds/charging/fr.jsonc": CATALOGUE["feeds/charging/fr.jsonc"]!.replace(
      '"terms": {',
      '"terms": { "redistribution": false,',
    ),
  };

  it("is not overruled: a release pinned after the image's restrictions stays", async () => {
    t = await testInstance();
    await t.approve(IRVE, MINETUR);
    const image = t.placed(
      testRelease(2, { files: terms, readers: readers({ minetur: otherReader(MINETUR_READER) }) }),
    );
    let pinned = false;
    const importers = tryingRunner(new Map(), async () => {
      if (pinned) return;
      pinned = true;
      // The restriction is in force by now, and the rest is being tried.
      expect(await approvalOf(IRVE)).toMatchObject({ review: null });
      expect((await t.apply({ release: { pinned: true } })).outcome).toBe("committed");
    });
    await settleInstance({ ...t.ctx, image, importers });
    const { release } = await t.operations.status();
    expect([pinned, release]).toEqual([
      true,
      expect.objectContaining({ sequence: 1, pinned: true }),
    ]);
    // What the image's terms take away stays taken away.
    expect(await approvalOf(IRVE)).toMatchObject({ review: null });
  });

  it("is not overruled where nothing has to be tried either", async () => {
    t = await testInstance();
    await t.approve(IRVE, MINETUR);
    const image = t.placed(testRelease(2, { files: terms }));
    // Right after the restriction commits, before the image's settlement reads the instance again.
    const begin = t.sql.begin.bind(t.sql);
    let decided = false;
    const sql = new Proxy(t.sql, {
      get: (target, key) =>
        key !== "begin"
          ? Reflect.get(target, key)
          : async (...args: [never]) => {
              const [restricted] = await t.sql`
                SELECT 1 FROM conditions.instance_decision WHERE outcome = 'restricted'`;
              if (restricted !== undefined && !decided) {
                decided = true;
                expect((await t.apply({ release: { pinned: true } })).outcome).toBe("committed");
              }
              return begin(...args);
            },
    }) as postgres.Sql;
    await settleInstance({ ...t.ctx, sql, image });
    const { release } = await t.operations.status();
    expect([decided, release]).toEqual([
      true,
      expect.objectContaining({ sequence: 1, pinned: true }),
    ]);
  });
});

describe("an image's release", () => {
  it("is tried like an operator's update, and leaves the working one where it does not run", async () => {
    t = await testInstance();
    await t.approve(IRVE);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const image = t.placed(testRelease(2, { readers: readers({ irve: irveReader("irve 2") }) }));
    const tried: string[] = [];
    const broken = new Map([["charging/irve", "no such instruction"]]);
    const importers = tryingRunner(broken, async ({ family }) => void tried.push(family));
    const next = { ...t.ctx, image, importers };
    await settleInstance(next);
    await settleInstance(next);
    expect(tried).toEqual(["charging/irve", "charging/irve"]);
    const { release, decisions } = await new InstanceOperations(next).status();
    expect(release?.sequence).toBe(1);
    expect(await approvalOf(IRVE)).toMatchObject({ generation: 1 });
    const refused = decisions.filter(({ outcome }) => outcome === "refused");
    expect(refused).toHaveLength(1);
    expect(blockersOf(refused[0]!)).toMatchObject([
      { code: "preflight", message: "charging/irve: no such instruction" },
    ]);
    broken.clear();
    await settleInstance(next);
    expect(await installed()).toBe(2);
    error.mockRestore();
  });

  it("has to run in the heavy process as well, and asks nothing of the one that starts", async () => {
    t = await testInstance();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await t.apply({ feeds: { [IRVE]: { role: "heavy" } } });
    const image = t.placed(testRelease(2, { readers: readers({ irve: irveReader("irve 2") }) }));
    const next = { ...t.ctx, image, preflightMs: 100 };
    await t.hold("primary");
    await t.hold("heavy");
    await settleInstance(next);
    expect(await installed()).toBe(1);
    const [refused] = (await t.operations.status()).decisions;
    expect(blockersOf(refused!)).toMatchObject([
      { message: expect.stringContaining("the heavy process cannot take it up") },
    ]);
    // One that is not there tries it itself when it comes back.
    await t.release("heavy");
    await settleInstance(next);
    expect(await installed()).toBe(2);
    error.mockRestore();
  });

  it("has to fit what the operator declared", async () => {
    t = await testInstance();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await t.approve(IRVE);
    await t.sql`UPDATE conditions.instance_state
                   SET capacity = '{"downloadPerDay": 1, "databaseBytes": 1}'`;
    const register = CATALOGUE["feeds/fuel/es.jsonc"]!;
    const image = t.placed(testRelease(2, { files: { "feeds/fuel/es.jsonc": `${register} ` } }));
    await settleInstance({ ...t.ctx, image });
    // It adds nothing that is asked, so a full instance takes it all the same.
    expect(await installed()).toBe(2);
    error.mockRestore();
  });
});

describe("a decision that is committed", () => {
  it("stays one when what it leaves to tidy up fails", async () => {
    t = await testInstance();
    await t.approve(IRVE);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await atWrite(
      "release_content",
      "IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'no tidying today'; END IF;",
    );
    const change = { feeds: { [IRVE]: null, [MINETUR]: {} } };
    const expected = await t.operations.preview(change);
    const decision = await t.operations.apply({ ...WHO, change, expected });
    expect(decision).toMatchObject({ outcome: "committed", revision: 4 });
    expect(warn.mock.calls.flat().join(" ")).toContain("could not drop the releases");
    expect(await t.operations.decision(expected.digest)).toEqual(decision);
    expect(await approvalOf(MINETUR)).toMatchObject({ review: expect.any(String) });
  });

  it("is told as one although its answer was lost", async () => {
    t = await testInstance();
    const proxy = await lossyProxy(t.db.url);
    const store = postgres(proxy.url, { max: 1, onnotice: () => {} });
    try {
      const operations = new InstanceOperations({ ...t.ctx, sql: store });
      const change = { feeds: { [IRVE]: {} } };
      const expected = await operations.preview(change);
      void proxy.loseNext("answer", /INSERT INTO conditions\.instance_decision/);
      const decision = await operations.apply({ ...WHO, change, expected, uncertainCost: true });
      expect(decision).toMatchObject({ outcome: "committed", revision: 2 });
      expect(await t.operations.decision(expected.digest)).toEqual(decision);
      expect(
        await t.sql`SELECT outcome FROM conditions.instance_decision WHERE preview IS NOT NULL`,
      ).toEqual([{ outcome: "committed" }]);
    } finally {
      await store.end({ timeout: 1 });
      await proxy.close();
    }
  });
});

describe("an operator's command", () => {
  const ASKED = "https://93.184.216.34/file";
  /** Runs `meanwhile` between two requests of one command on a feed, and says what became of the second. */
  async function between(meanwhile: (work: JobWork) => Promise<unknown>) {
    t = await testInstance();
    const transport = vi.fn(async () => new Response("ok"));
    const feed = (await readRoleView(t.ctx, "primary")).plan.catalog.feeds.find(
      ({ id }) => id === MINETUR,
    )!;
    const work = commandWork(t.sql, INSTANCE, "test", transport as never);
    const ran = await work(feed, async (job) => {
      await (await job.fetch(ASKED)).text();
      await meanwhile(job);
      await job.fetch(ASKED);
      return "went on";
    }).catch((err: unknown) => err);
    return { ran, requests: transport.mock.calls.length };
  }

  it("asks for nothing more and stores nothing once its feed's display is denied", async () => {
    let stored: unknown;
    const { ran, requests } = await between(async ({ commit }) => {
      await t.operations.deny({ ...WHO, ids: [MINETUR], uses: ["display"] });
      stored = await commit(async () => "stored").catch((err: unknown) => err);
    });
    expect(ran).toBeInstanceOf(JobRefused);
    expect(requests).toBe(1);
    expect(stored).toMatchObject({ message: expect.stringMatching(/superseded/) });
  });

  it("does not come back with what it was taken for", async () => {
    const { ran, requests } = await between(async () => {
      await t.operations.deny({ ...WHO, ids: [MINETUR], uses: ["display"] });
      await t.sql`UPDATE conditions.source
                     SET effective_policy = jsonb_set(effective_policy, '{denied}', '[]')`;
    });
    expect(ran).toBeInstanceOf(JobRefused);
    expect(requests).toBe(1);
  });

  it("ends when its feed is read from a peer", async () => {
    const { ran, requests } = await between(
      () => t.sql`
        INSERT INTO conditions.source_authority
          (source_id, logical_id, origin, generation, chosen_at, chosen_by)
        VALUES (${MINETUR}, ${MINETUR}, 'peer.example.org', 1, now(), 'test')`,
    );
    expect(ran).toBeInstanceOf(JobRefused);
    expect(requests).toBe(1);
  });

  it("goes on through decisions that are not about its feed", async () => {
    const { ran, requests } = await between(async () => {
      await t.approve(IRVE);
      await t.operations.deny({ ...WHO, ids: [IRVE], uses: ["display"] });
    });
    expect([ran, requests]).toEqual(["went on", 2]);
  });

  it("is of one instance, and does nothing on another's database", async () => {
    t = await testInstance();
    const feed = (await readRoleView(t.ctx, "primary")).plan.catalog.feeds[0]!;
    const work = commandWork(t.sql, "other.example.org", "test", vi.fn() as never);
    const run = vi.fn(async () => "ran");
    await expect(work(feed, run)).rejects.toMatchObject({
      name: "InstanceIdMismatchError",
      message: expect.stringContaining(`"other.example.org" differs from "${INSTANCE}"`),
    });
    expect(run).not.toHaveBeenCalled();
  });
});

describe("a source that is switched to a peer", () => {
  it("is admitted, asked for and published by nobody here", async () => {
    t = await testInstance();
    await t.approve(MINETUR);
    const { permit, feed } = await admitted(MINETUR);
    const authority = {
      owner: { role: "primary" as const, holder: "test", incarnation: 1 },
      assured: true,
      signal: new AbortController().signal,
      store: t.sql,
    };
    await t.sql`
      INSERT INTO conditions.source_authority
        (source_id, logical_id, origin, generation, chosen_at, chosen_by)
      VALUES (${MINETUR}, ${MINETUR}, 'peer.example.org', 1, now(), 'test')`;
    await expect(workGate(authority, permit).gate({ host: "x", timeoutMs: 1_000 })).rejects.toThrow(
      /superseded/,
    );
    await expect(t.sql.begin((tx) => guardEffects(tx, permit))).rejects.toThrow(/superseded/);
    expect(
      await admitWork(authority, { feed, purpose: "poll", at: "2030-01-01T00:00:00Z" }),
    ).toEqual({ refused: { reason: "not_approved" } });
  });
});
