import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sealInstanceId } from "@openconditions/core/server";
import { readOutbox } from "@openconditions/federation";
import {
  type Catalog,
  digestPayload,
  effectiveRights,
  permissionsOf,
} from "@openconditions/ingest-framework";
import { productionRegistry } from "@openconditions/model-registry";
import {
  readInstanceRevision,
  reconcileFederation,
  requestRawPurges,
} from "@openconditions/storage";
import type { TestDatabase } from "@openconditions/test-database";
import Fastify from "fastify";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { commitAcquisition, commitRestrictions } from "../acquisition/approvals.js";
import { denySources } from "../acquisition/deny.js";
import { demandOf, policySteps, requiredReview } from "../acquisition/plan.js";
import { readSelection, reviewableFeeds } from "../acquisition/selection.js";
import { readApprovals, readState } from "../acquisition/stored.js";
import { registerApiRoutes } from "../api/routes.js";
import { registerScope } from "../api/scope.js";
import { loadIngestCatalog } from "../domains.js";
import { runFeedDenyCommand } from "../ops/feed-deny.js";
import { runFeedReviewCommand } from "../ops/feed-review.js";
import { runRawCommand } from "../ops/raw.js";
import { buildDailyArchive, pruneWithdrawnArchives } from "../pipeline/archive-build.js";
import { createRawArchive } from "../raw/archive.js";
import { purgeForbiddenRaw } from "../raw/purge.js";
import { startOutboxDatabase } from "./helpers/outbox-database.integration.js";
import { situationDraft, writeSituations } from "./helpers/situations.js";

const FEED = "fi-digitraffic-events";
const OTHER = "nl-ndw-events";
const INSTANCE = "test.example.org";
const TOKEN = "operator-token-of-at-least-32-characters";
const FEEDS = "OPENCONDITIONS_INGEST_FEEDS";

let db: TestDatabase;
let sql: postgres.Sql;
let app: ReturnType<typeof Fastify>;
let catalog: Catalog;

beforeAll(async () => {
  catalog = await loadIngestCatalog({});
  db = await startOutboxDatabase("source-policy.integration.test.ts");
  sql = db.sql;
  app = Fastify();
  registerScope(app, TOKEN);
  registerApiRoutes(app, sql, { registry: productionRegistry(), catalog });
}, 120_000);
afterAll(async () => {
  await app?.close();
  await db?.close();
}, 30_000);

beforeEach(async () => {
  await sql`TRUNCATE conditions.source, conditions.source_approval, conditions.instance_state,
    conditions.instance_identity, conditions.situation, conditions.situation_revision,
    conditions.situation_effect, conditions.federation_outbox, conditions.federation_subscription,
    conditions.raw_payload, conditions.raw_purge, conditions.archive_file,
    conditions.jma_download, conditions.bulletin_message, conditions.importer_checkpoint,
    conditions.archive_erasure, conditions.source_poll_attempt, conditions.ingest_role_lease CASCADE`;
  await sealInstanceId(sql, INSTANCE);
  await sql`
    INSERT INTO conditions.federation_subscription
      (id, peer_id, filter, delivery_mode, created_at, updated_at)
    VALUES ('all', 'peer-all', '{}', 'pull', now(), now())`;
});

/** The catalogue whose `FEED` states `terms` over its own. */
const stating = (terms: object): Catalog => ({
  ...catalog,
  feeds: catalog.feeds.map((f) => {
    if (f.id !== FEED) return f;
    const rights = effectiveRights(f.license, { ...f.terms, ...terms });
    const permissions = permissionsOf(rights, f.evidence);
    return { ...f, terms: { ...f.terms, ...terms }, rights, permissions };
  }),
});

const env = (value: string) => ({ [FEEDS]: value });
const start = (value: string, from = catalog) =>
  commitAcquisition(sql, readSelection(from, INSTANCE, env(value)));
const reviewed = (id: string, from = catalog) =>
  `${id}@${requiredReview(undefined, reviewableFeeds(from, INSTANCE).get(id)!.fingerprint)}`;

/** Approves the feed, stores a record of it and one of another, and journals both. */
async function published() {
  await start(`${reviewed(FEED)},${reviewed(OTHER)}`);
  await writeSituations(sql, FEED, [situationDraft("S1", {}, FEED)]);
  await writeSituations(sql, OTHER, [situationDraft("S1", {}, OTHER)]);
  await reconcileFederation(sql);
}

const served = async (source = FEED) => {
  const res = await app.inject({ url: `/situations?source=${source}` });
  return (res.json() as { records: unknown[] }).records.length;
};
/** What a peer is sent from the beginning of the journal, of `FEED`. */
const shared = async (after?: string) => {
  const page = await readOutbox(sql, {
    limit: 100,
    now: new Date().toISOString(),
    ...(after ? { after } : {}),
  });
  const items = page.orderedItems as unknown as { operation: string; recordId: string }[];
  return {
    operations: items.filter((i) => i.recordId.includes(FEED)).map((i) => i.operation),
    cursor: page.highWaterMark,
  };
};
const review = async (args: string[], value = "") => {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runFeedReviewCommand(args, {
    env: { OPENCONDITIONS_INSTANCE_ID: INSTANCE, DATABASE_URL: db.url, ...env(value) },
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
};
const deny = async (...args: string[]) => {
  const lines: string[] = [];
  const code = await runFeedDenyCommand(args, {
    env: { OPENCONDITIONS_INSTANCE_ID: INSTANCE, DATABASE_URL: db.url },
    out: (line) => lines.push(line),
    err: (line) => lines.push(line),
  });
  return { code, text: lines.join("\n") };
};

describe("a use withdrawn by the catalogue", () => {
  it("is out of reach once committed, whatever becomes of the start that brought it", async () => {
    await published();
    const { cursor } = await shared();
    await sql`INSERT INTO conditions.archive_file (record_class, file_name, sha256, bytes, built_at)
      VALUES ('situation', 'archive-situation-2026-12-30.parquet', 'aa', 1, now())`;
    const narrow = stating({ redistribution: false });
    const selection = readSelection(narrow, INSTANCE, env(reviewed(FEED)));
    // The start fails after its restrictions: what it was to share is no longer so.
    await expect(commitAcquisition(sql, selection, "another authority")).rejects.toThrow(
      /approvals changed/,
    );
    expect([await served(), await served(OTHER)]).toEqual([0, 1]);
    expect((await shared()).operations).toEqual([]);
    expect(await sql`SELECT 1 FROM conditions.archive_file`).toHaveLength(0);
    expect((await readApprovals(sql)).get(FEED)).toMatchObject({ epoch: 1, review: null });
    const { revision, restrictedRevision } = await readInstanceRevision(sql);
    expect(restrictedRevision).toBe(revision);

    // The next good start spends nothing more and ends the one copy peers hold.
    await commitAcquisition(sql, selection);
    expect((await readApprovals(sql)).get(FEED)).toMatchObject({ epoch: 1, review: null });
    await reconcileFederation(sql);
    expect((await shared(cursor)).operations).toEqual(["delete"]);
    expect((await shared()).operations).toEqual(["delete"]);
  });

  it("does not come back with an older catalogue, nor with an ordinary review", async () => {
    await published();
    await start(reviewed(FEED), stating({ redistribution: false }));
    await reconcileFederation(sql);
    const before = (await shared()).cursor;

    for (const value of ["", reviewed(FEED)]) {
      expect((await start(value)).bulk.map((f) => f.id)).not.toContain(FEED);
      expect(await served()).toBe(0);
      await reconcileFederation(sql);
      expect((await shared(before)).operations).toEqual([]);
    }
    const ordinary = await review(["--json", FEED, OTHER], reviewed(OTHER));
    expect(ordinary.code).toBe(1);
    const shown = JSON.parse(ordinary.out) as { value?: string; held: string[]; feeds: object[] };
    expect(shown.value).toBeUndefined();
    expect(shown.held).toEqual([FEED]);
    expect(ordinary.out + ordinary.err).not.toContain("+retained");
    expect(shown.feeds).toContainEqual(
      expect.objectContaining({ id: FEED, held: expect.objectContaining({ reason: "terms" }) }),
    );
  });

  it("is restored by the review of that one feed, and only then goes out again", async () => {
    await published();
    await start(reviewed(FEED), stating({ redistribution: false }));
    await reconcileFederation(sql);
    await start("");
    const { cursor } = await shared();

    const repair = await review(["--retained", FEED]);
    expect(repair.code).toBe(0);
    expect(repair.out).toMatch(/Held back: redistribute/);
    expect(repair.out).toMatch(/Because: {3}a definition withdrew it, since 20/);
    expect(repair.out).toMatch(/1 situations/);
    const entry = /^fi-digitraffic-events@r1\.\d+\.[0-9a-f]+\+retained$/m.exec(repair.out)![0];

    expect((await start(entry)).bulk.map((f) => f.id)).toEqual([FEED]);
    expect(await served()).toBe(1);
    await reconcileFederation(sql);
    expect((await shared(cursor)).operations).toEqual(["create"]);
    const stored = await readApprovals(sql);
    const { revision } = await readInstanceRevision(sql);
    // The same configuration again moves nothing.
    await start(entry);
    expect(await readApprovals(sql)).toEqual(stored);
    expect((await readInstanceRevision(sql)).revision).toBe(revision);
    expect((await review(["--retained", FEED])).err).toMatch(/nothing is held back/);
  });

  it("commits while a publication of the same source is still writing", async () => {
    await published();
    const writer = postgres(db.url, { max: 1, onnotice: () => {} });
    try {
      await writer.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(hashtext(${FEED}))`;
        const selection = readSelection(stating({ redistribution: false }), INSTANCE, env(""));
        await sql`SET lock_timeout = '2s'`;
        expect(await commitRestrictions(sql, selection)).toEqual([FEED]);
        expect(await served()).toBe(0);
      });
    } finally {
      await writer.end();
    }
  });
});

describe("feed-deny", () => {
  it("withdraws a feed and its children over a database no process serves", async () => {
    await published();
    await sql`UPDATE conditions.source SET parent_source_id = ${FEED} WHERE id = ${OTHER}`;
    const { code, text } = await deny(FEED);
    expect(code).toBe(0);
    expect(text).toMatch(
      /^Denied display, redistribute, derive, commercial at revision \d+: fi-digitraffic-events, nl-ndw-events$/m,
    );
    expect([await served(), await served(OTHER)]).toEqual([0, 0]);
    expect((await shared()).operations).toEqual([]);
    for (const id of [FEED, OTHER]) {
      expect((await readApprovals(sql)).get(id)).toMatchObject({ epoch: 1, review: null });
      expect((await readState(sql)).policies.get(id)).toMatchObject({
        withheld: ["read", "share", "copy", "derive", "share_derived"],
        policy: { reason: "operator", permissions: { redistribute: "no", retain: "yes" } },
      });
    }
    const sources = (await app.inject({ url: "/sources" })).json() as {
      sources: { id: string; restricted: boolean; permissions: object }[];
    };
    expect(sources.sources.find((s) => s.id === FEED)).toMatchObject({
      restricted: true,
      permissions: { redistribute: "no" },
    });

    // Again, it is no new decision; a restart under the old value revives nothing.
    const stored = await readApprovals(sql);
    expect((await deny(FEED)).text).toMatch(/^Already denied: fi-/m);
    expect(await readApprovals(sql)).toEqual(stored);
    expect((await start(reviewed(FEED))).bulk).toEqual([]);
    expect(await served()).toBe(0);
  });

  it.each([
    ["display", [0, 0]],
    ["redistribute", [0, 1]],
    ["derive", [1, 1]],
  ] as const)(
    "taking only %s away leaves what does not need it",
    async (use, [anyone, operator]) => {
      await published();
      expect((await deny("--use", use, FEED)).code).toBe(0);
      const asOperator = await app.inject({
        url: `/situations?source=${FEED}`,
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      expect([
        await served(),
        (asOperator.json() as { records: unknown[] }).records.length,
      ]).toEqual([anyone, operator]);
      expect((await shared()).operations).toEqual(anyone === 0 ? [] : ["create"]);
      expect(await served(OTHER)).toBe(1);
    },
  );

  it("holds a feed that was never approved as well", async () => {
    await start("");
    expect((await deny(FEED)).code).toBe(0);
    const plan = await start(reviewed(FEED));
    expect(plan.bulk).toEqual([]);
    expect(plan.decisions.get(FEED)?.held).toMatchObject({ reason: "operator" });
  });

  it("changes nothing for another instance, an unknown feed or an unsealed database", async () => {
    await published();
    const before = await readInstanceRevision(sql);
    const uses = ["redistribute"] as const;
    await expect(denySources(sql, "other.example.org", { ids: [FEED], uses })).rejects.toThrow();
    await expect(denySources(sql, INSTANCE, { ids: [FEED, "xx-no-feed"], uses })).rejects.toThrow(
      /xx-no-feed/,
    );
    expect(await readInstanceRevision(sql)).toEqual(before);
    expect(await served()).toBe(1);
    await sql`TRUNCATE conditions.instance_identity`;
    expect((await deny(FEED)).text).toMatch(/nothing to deny/);
    expect((await deny("--use", "sell", FEED)).code).toBe(2);
  });
});

describe("raw files that may be kept no longer", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "oc-purge-"));
  });

  const at = new Date("2026-12-31T10:00:00Z");
  const capture = (dir: string, text: string, source = FEED) => {
    const url = `https://publisher.example/${text}`;
    const body = Buffer.from(text);
    return createRawArchive(sql, { dir }).capture(
      { sourceId: source, fetchId: 1, fetchedAt: at, tier: "situation", url },
      body,
      digestPayload(url, body),
    );
  };
  const kept = async (source = FEED) =>
    (
      await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM conditions.raw_payload
        WHERE source_id = ${source} AND evicted_at IS NULL`
    )[0]?.n;
  const files = async (dir: string, source = FEED) =>
    existsSync(join(dir, source)) ? readdir(join(dir, source), { recursive: true }) : [];

  it("go from every volume, protected or not, and a stopped volume stays on the list", async () => {
    const primary = join(root, "primary");
    const heavy = join(root, "heavy");
    await published();
    await sql`INSERT INTO conditions.ingest_role_lease
      (role, incarnation, holder, compatibility, acquired_at, expires_at)
      VALUES ('heavy', 1, 'h', 'c', now(), now())`;
    for (const text of ["one", "two", "three"]) await capture(primary, text);
    await capture(heavy, "four");
    await capture(primary, "other", OTHER);
    await sql`UPDATE conditions.raw_payload SET pinned_reason = 'manual' WHERE source_id = ${FEED}`;
    await writeFile(join(primary, FEED, ".tmp-cut-short.zst"), "partial");
    await writeFile(join(primary, FEED, "orphan.zst"), "no index names it");
    await mkdir(join(primary, "acquisition"), { recursive: true });
    await writeFile(join(primary, "acquisition", `${FEED}.cache`), "held payloads");

    const { text } = await deny("--use", "retain", FEED);
    expect(text).toMatch(/Raw files of fi-digitraffic-events .* heavy process's volume/);
    expect(text).toMatch(/Raw files of fi-digitraffic-events .* primary process's volume/);

    const first = await purgeForbiddenRaw(sql, { dir: primary, role: "primary", now: at });
    expect(first.removed).toEqual(new Map([[FEED, 3]]));
    expect(first.pending).toMatchObject([{ sourceId: FEED, role: "heavy" }]);
    expect(await files(primary)).toEqual([]);
    expect(existsSync(join(primary, "acquisition", `${FEED}.cache`))).toBe(false);
    expect([await kept(), await kept(OTHER)]).toEqual([1, 1]);
    expect(await files(primary, OTHER)).not.toEqual([]);

    // The stopped process's volume, mounted for one command.
    const lines: string[] = [];
    const run = (args: string[], dir: string, role: string) =>
      runRawCommand(sql, args, (line) => lines.push(line), {
        OPENCONDITIONS_RAW_DIR: dir,
        OPENCONDITIONS_INGEST_ROLE: role,
      });
    expect(await run(["purge"], primary, "primary")).toBe(1);
    expect(lines.join("\n")).toMatch(/still to be cleaned: fi-digitraffic-events on the heavy/);
    expect(await run(["purge"], heavy, "heavy")).toBe(0);
    expect(await kept()).toBe(0);
    expect(await files(heavy)).toEqual([]);
  });

  it("go from the database with the decision, JMA's downloads and SMN's messages of that source alone", async () => {
    await published();
    for (const id of [FEED, OTHER]) {
      await sql`INSERT INTO conditions.jma_download VALUES (${`https://jma.example/${id}`}, ${id}, '{}')`;
      await sql`INSERT INTO conditions.bulletin_message
        (source_id, identifier, body, retrieval, retain_until)
        VALUES (${id}, 'm', ${Buffer.from("<alert/>")}, '{}', now() + interval '1 day')`;
    }
    await deny("--use", "retain", FEED);
    expect(await sql`SELECT source_id FROM conditions.jma_download`).toEqual([
      { source_id: OTHER },
    ]);
    expect(await sql`SELECT source_id FROM conditions.bulletin_message`).toEqual([
      { source_id: OTHER },
    ]);
  });

  it("go from a reader's state with the rest of it untouched, and from no other state", async () => {
    await published();
    const report = {
      xml: '<Text a="\\">"xml":"quoted"</Text>\n気象庁',
      title: 'says "xml":"<Text>"',
      magnitude: 5.0,
      big: 12345678901234,
      cancelled: true,
    };
    const state = { withheld: { xml: { at: "2026-10-01" } }, reports: [report, report] };
    const binary = Buffer.from([0xff, 0x00, 0x22]);
    const put = (source: string, data: Buffer, documents: string | null) => sql`
      INSERT INTO conditions.importer_checkpoint
        (source_id, scope, version, revision, as_of, coverage, importer, data, documents)
      VALUES (${source}, 'source', 1, 7, now(), '{}', 'reader', ${data}, ${documents})`;
    await put(FEED, Buffer.from(JSON.stringify(state)), "xml");
    await put(OTHER, Buffer.from(JSON.stringify(state)), "xml");
    await put(`${FEED}-binary`, binary, null);
    await deny("--use", "retain", FEED);
    const stored = async (source: string) => {
      const [row] = await sql<{ data: Buffer; revision: string }[]>`
        SELECT data, revision::text FROM conditions.importer_checkpoint WHERE source_id = ${source}`;
      return row!;
    };
    const bare = { ...report, xml: "" };
    const { data, revision } = await stored(FEED);
    // A poll that read the state before is refused: it would put the documents back.
    expect(revision).toBe("8");
    expect(data.toString()).toBe(JSON.stringify({ ...state, reports: [bare, bare] }));
    expect((await stored(OTHER)).data.toString()).toBe(JSON.stringify(state));
    expect((await stored(`${FEED}-binary`)).data).toEqual(binary);
    await sql.begin((tx) => requestRawPurges(tx));
    expect((await stored(FEED)).revision).toBe("8");
  });

  it("are not written again by a poll under way, which keeps the purge open until it ends", async () => {
    const dir = join(root, "primary");
    await published();
    await capture(dir, "one");
    await sql`INSERT INTO conditions.source_poll_attempt
      (source, attempted_at, outcome, network_validated) VALUES (${FEED}, now(), 'running', false)`;
    await deny("--use", "retain", FEED);
    const during = await purgeForbiddenRaw(sql, { dir, role: "primary", now: at });
    expect(during.pending).toMatchObject([{ sourceId: FEED, role: "primary" }]);
    await capture(dir, "late");
    expect(await kept()).toBe(0);
    expect((await files(dir)).filter((name) => name.endsWith(".zst"))).toEqual([]);
    await sql`UPDATE conditions.source_poll_attempt SET outcome = 'failed'`;
    const later = await purgeForbiddenRaw(sql, { dir, role: "primary", now: at });
    expect(later.pending).toEqual([]);
  });

  it("are settled on the operator's word once a volume no longer exists", async () => {
    await published();
    await capture(join(root, "gone"), "one");
    await deny("--use", "retain", FEED);
    await rm(join(root, "gone"), { recursive: true });
    const out: string[] = [];
    const code = await runRawCommand(
      sql,
      ["purge", "--volume-destroyed", "primary"],
      (line) => out.push(line),
      {},
    );
    expect(code).toBe(0);
    expect(await kept()).toBe(0);
  });
});

describe("an archive built around a restriction", () => {
  const files = async (dir: string) => (await readdir(dir)).filter((f) => f.endsWith(".parquet"));

  it("is not put in place with what was withdrawn meanwhile, and loses it from kept files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "oc-archive-"));
    await published();
    // S1 states no end, so it is archived while it is live.
    const now = () => new Date("2026-12-30T03:30:00Z");
    expect(await buildDailyArchive(sql, { outputDir: dir, now })).not.toBeNull();
    const archived = async () =>
      (await sql<{ record_class: string }[]>`SELECT record_class FROM conditions.archive_file`)
        .length;
    expect(await archived()).toBe(4);

    // The denial lands after the build read its sources and before its files move.
    let denied = false;
    const racing = new Proxy(sql, {
      get(target, key, receiver) {
        if (key !== "begin") return Reflect.get(target, key, receiver) as unknown;
        return async (...args: unknown[]) => {
          if (args.length === 1 && !denied) {
            denied = true;
            await deny(FEED);
            expect(await archived()).toBe(0);
          }
          return (target.begin as (...a: unknown[]) => unknown)(...args);
        };
      },
    });
    const next = () => new Date("2026-12-31T03:30:00Z");
    expect(await buildDailyArchive(racing, { outputDir: dir, now: next })).not.toBeNull();
    expect(denied).toBe(true);
    expect(await archived()).toBe(4);
    expect(await files(dir)).toHaveLength(12);
    const { readRecordArchive } = await import("@openconditions/publishers");
    for (const name of (await files(dir)).filter((f) => f.startsWith("archive-situation"))) {
      const sources = [];
      for await (const page of readRecordArchive(join(dir, name))) {
        sources.push(...page.map((r) => (r["provenance"] as { sourceId: string }).sourceId));
      }
      expect(sources, name).toEqual([OTHER]);
    }
    expect(await pruneWithdrawnArchives(sql, dir, next().toISOString())).toBe(0);
  });
});

it("asks for the repair a preview foretold", async () => {
  await published();
  await deny(FEED);
  const stored = await readState(sql);
  const step = policySteps(catalog, stored).get(FEED)!;
  const { fingerprint } = reviewableFeeds(catalog, INSTANCE).get(FEED)!;
  const entry = `${FEED}@${requiredReview(stored.approvals.get(FEED), fingerprint, demandOf(step))}`;
  expect((await start(entry)).bulk.map((f) => f.id)).toEqual([FEED]);
  expect(await served()).toBe(1);
});
