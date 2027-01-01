import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sealInstanceId } from "@openconditions/core/server";
import {
  type Catalog,
  digestPayload,
  effectiveRights,
  permissionsOf,
} from "@openconditions/ingest-framework";
import { contentHash } from "@openconditions/model";
import { productionRegistry } from "@openconditions/model-registry";
import { readRecordArchive } from "@openconditions/publishers";
import {
  readInstanceRevision,
  reconcileFederation,
  requestRawPurges,
} from "@openconditions/storage";
import type { TestDatabase } from "@openconditions/test-database";
import Fastify from "fastify";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { denySources } from "../acquisition/deny.js";
import { readApprovals, readState } from "../acquisition/stored.js";
import { registerApiRoutes } from "../api/routes.js";
import { registerScope } from "../api/scope.js";
import { loadCheckoutCatalog } from "../domains.js";
import { commitRestrictions } from "../instance/commit.js";
import { runInstanceCommand } from "../ops/instance.js";
import { runRawCommand } from "../ops/raw.js";
import { buildDailyArchive, pruneWithdrawnArchives } from "../pipeline/archive-build.js";
import { sha256Of } from "../pipeline/archive-files.js";
import { createRawArchive } from "../raw/archive.js";
import { purgeForbiddenRaw } from "../raw/purge.js";
import { decider, type Selected } from "./helpers/decisions.js";
import { WHO } from "./helpers/instance.js";
import { startOutboxDatabase } from "./helpers/outbox-database.integration.js";
import { readWholeOutbox } from "./helpers/read-outbox.js";
import { situationDraft, writeSituations } from "./helpers/situations.js";

const FEED = "fi-digitraffic-events";
const OTHER = "nl-ndw-events";
const INSTANCE = "test.example.org";
const TOKEN = "operator-token-of-at-least-32-characters";

let db: TestDatabase;
let sql: postgres.Sql;
let app: ReturnType<typeof Fastify>;
let catalog: Catalog;
let decisions: ReturnType<typeof decider>;

beforeAll(async () => {
  catalog = loadCheckoutCatalog();
  db = await startOutboxDatabase("source-policy.integration.test.ts");
  sql = db.sql;
  decisions = decider(sql);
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
    conditions.feed_setting, conditions.instance_decision,
    conditions.instance_identity, conditions.situation, conditions.situation_revision,
    conditions.situation_effect, conditions.federation_outbox, conditions.federation_subscription,
    conditions.raw_payload, conditions.raw_purge, conditions.archive_file,
    conditions.jma_download, conditions.bulletin_message, conditions.importer_checkpoint,
    conditions.archive_withdrawal, conditions.archive_erasure, conditions.source_poll_attempt, conditions.ingest_role_lease CASCADE`;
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

/** The selection of `FEED` alone, by the review a catalogue asks for first. */
const reviewed = async (from = catalog): Promise<Selected> => ({
  [FEED]: {
    review: (await decisions.preview(from, { [FEED]: {} })).preview.feeds[0]?.review ?? "",
  },
});
const start = (selected: Selected, from = catalog) => decisions.select(from, selected);

/** Approves the feed, stores a record of it and one of another, and journals both. */
async function published() {
  await start({ [FEED]: {}, [OTHER]: {} });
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
  const { orderedItems, end, gaps } = await readWholeOutbox(sql, new Date().toISOString(), after);
  return {
    operations: orderedItems.filter((i) => i.sourceId === FEED).map((i) => i.operation),
    cursor: end,
    gaps,
  };
};
const deny = async (...args: string[]) => {
  const lines: string[] = [];
  const code = await runInstanceCommand(["deny", "--reason", "a test", ...args], {
    env: { OPENCONDITIONS_INSTANCE_ID: INSTANCE, DATABASE_URL: db.url },
    out: (line) => lines.push(line),
    err: (line) => lines.push(line),
  });
  return { code, text: lines.join("\n") };
};

const RECORD = { ...WHO, action: "update", baseRevision: 1, review: {}, result: {} };

describe("a use withdrawn by the catalogue", () => {
  const keep = { [FEED]: { approve: false as const }, [OTHER]: { approve: false as const } };

  it("is out of reach once committed, whatever becomes of the rest of the change", async () => {
    await published();
    const { cursor } = await shared();
    await sql`INSERT INTO conditions.archive_file (record_class, file_name, sha256, bytes, built_at)
      VALUES ('situation', 'archive-situation-2026-12-30.parquet', 'aa', 1, now())`;
    const narrow = stating({ redistribution: false });
    const { basis, prepared } = await decisions.over(narrow, keep);
    // Nothing follows its restrictions: what it was to share is no longer so.
    await commitRestrictions(sql, basis, prepared, RECORD);
    expect([await served(), await served(OTHER)]).toEqual([0, 1]);
    expect((await shared()).operations).toEqual([]);
    expect(await sql`SELECT 1 FROM conditions.archive_file`).toHaveLength(0);
    expect((await readApprovals(sql)).get(FEED)).toMatchObject({ epoch: 1, review: null });
    const { revision, restrictedRevision } = await readInstanceRevision(sql);
    expect(restrictedRevision).toBe(revision);

    // The journal closes the copy once. Peers learn of the denial through their grants.
    await start(keep, narrow);
    expect((await readApprovals(sql)).get(FEED)).toMatchObject({ epoch: 1, review: null });
    await reconcileFederation(sql);
    expect(
      await sql`SELECT operation FROM conditions.federation_outbox
      WHERE source_id = ${FEED} AND operation = 'delete'`,
    ).toHaveLength(1);
    // Even the delete would reveal a restricted identifier on the public outbox.
    const next = await shared(cursor);
    expect(next.operations).toEqual([]);
    expect(next.gaps).toContainEqual({ reason: "restricted", reset: true });
    expect(next.cursor).not.toEqual(cursor);
    expect((await shared()).operations).toEqual([]);
  });

  it("does not come back with an older catalogue, nor with an ordinary review", async () => {
    await published();
    await start(keep, stating({ redistribution: false }));
    await reconcileFederation(sql);
    const before = (await shared()).cursor;

    for (const selected of [{}, { [FEED]: {} }]) {
      expect((await start(selected)).bulk.map((f) => f.id)).not.toContain(FEED);
      expect(await served()).toBe(0);
      await reconcileFederation(sql);
      expect((await shared(before)).operations).toEqual([]);
    }
    const { preview } = await decisions.preview(catalog, { [FEED]: {} });
    expect(preview.feeds).toMatchObject([
      { id: FEED, actions: ["wait"], held: { uses: ["redistribute"], reason: "terms" } },
    ]);
    // The review that would restore it is not handed out beside an ordinary one.
    expect(JSON.stringify(preview)).not.toContain("+retained");
  });

  it("is restored by saying so of that one feed, and only then goes out again", async () => {
    await published();
    await start(keep, stating({ redistribution: false }));
    await reconcileFederation(sql);
    await start({});
    const { cursor } = await shared();

    const repair = { [FEED]: { retained: true as const } };
    expect((await start(repair)).bulk.map((f) => f.id)).toEqual([FEED]);
    expect(await served()).toBe(1);
    await reconcileFederation(sql);
    expect((await shared(cursor)).operations).toEqual(["create"]);
    const stored = await readApprovals(sql);
    const { revision } = await readInstanceRevision(sql);
    // The same decision again moves nothing.
    await start(repair);
    expect(await readApprovals(sql)).toEqual(stored);
    expect((await readInstanceRevision(sql)).revision).toBe(revision);
  });

  it("commits while a publication of the same source is still writing", async () => {
    await published();
    const writer = postgres(db.url, { max: 1, onnotice: () => {} });
    try {
      await writer.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(hashtext(${FEED}))`;
        const { basis, prepared } = await decisions.over(stating({ redistribution: false }), keep);
        await sql`SET lock_timeout = '2s'`;
        expect(await commitRestrictions(sql, basis, prepared, RECORD)).toMatchObject({
          outcome: "restricted",
        });
        expect((await readApprovals(sql)).get(FEED)).toMatchObject({ review: null });
        expect(await served()).toBe(0);
      });
    } finally {
      await writer.end();
    }
  });
});

describe("a denial", () => {
  it("keeps a disabled child withheld through rollback without changing another feed", async () => {
    const parent = "us-wzdx-events";
    const child = catalog.feeds.find(
      (f) => f.parentSourceId === parent && f.permissions.display === "yes",
    )!;
    const selected = { [child.id]: {}, [OTHER]: {} };
    await start(selected);
    const other = (await readApprovals(sql)).get(OTHER);
    expect(other?.review).toEqual(expect.any(String));
    expect((await deny("--use", "display", parent)).code).toBe(0);
    const disabled = {
      ...catalog,
      feeds: catalog.feeds.filter(({ id }) => id !== child.id),
      disabled: [
        ...catalog.disabled,
        { ...child, disabled: { reason: "withdrawn", since: "2026-12-30" } },
      ],
    };
    const repair = { ...selected, [child.id]: { retained: true as const } };
    const paused = await start(repair, disabled);
    expect(paused.decisions.get(child.id)).toMatchObject({ state: "disabled" });
    expect((await readState(sql)).policies.get(child.id)?.withheld).toContain("read");
    const rollback = await start(selected);
    expect(rollback.decisions.get(child.id)).toMatchObject({
      state: "review_required",
      held: { uses: ["display"] },
    });
    expect((await readApprovals(sql)).get(child.id)?.review).toBeNull();
    expect((await start(repair)).decisions.get(child.id)?.state).toBe("approved");
    expect((await readApprovals(sql)).get(OTHER)).toEqual(other);
  });

  it("withdraws a feed and its children over a database no process serves", async () => {
    const first = await reviewed();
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

    // Again, it is no new decision; the review that was accepted before revives nothing.
    const stored = await readApprovals(sql);
    expect((await deny(FEED)).text).toMatch(/^Already denied: fi-/m);
    expect(await readApprovals(sql)).toEqual(stored);
    expect((await start(first)).bulk).toEqual([]);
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
    await start({});
    expect((await deny(FEED)).code).toBe(0);
    const plan = await start({ [FEED]: {} });
    expect(plan.bulk).toEqual([]);
    expect(plan.decisions.get(FEED)?.held).toMatchObject({ reason: "operator" });
  });

  it("changes nothing for another instance, an unknown feed or an unsealed database", async () => {
    await published();
    const before = await readInstanceRevision(sql);
    const uses = ["redistribute"] as const;
    await expect(
      denySources(sql, "other.example.org", { ...WHO, ids: [FEED], uses }),
    ).rejects.toThrow();
    await expect(
      denySources(sql, INSTANCE, { ...WHO, ids: [FEED, "xx-no-feed"], uses }),
    ).rejects.toThrow(/xx-no-feed/);
    expect(await readInstanceRevision(sql)).toEqual(before);
    expect(await served()).toBe(1);
    await sql`TRUNCATE conditions.instance_identity`;
    expect((await deny(FEED)).text).toMatch(/nothing to deny/);
    expect((await deny("--use", "sell", FEED)).code).toBe(2);
    expect((await deny()).code).toBe(2);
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
    // An operator's command held a role once too, and has no volume to clean.
    await sql`INSERT INTO conditions.ingest_role_lease
      (role, incarnation, holder, compatibility, acquired_at, expires_at)
      VALUES ('heavy', 1, 'h', 'c', now(), now()), ('operator', 1, 'o', 'c', now(), now())`;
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
        (source_id, scope, slot, version, revision, as_of, coverage, importer, data, documents)
      VALUES (${source}, 'source', 'hazards/jma-xml', 1, 7, now(), '{}', 'reader', ${data}, ${documents})`;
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

  it("alone go where the operator wants none kept, and not what polls go on from", async () => {
    const dir = join(root, "primary");
    await published();
    await capture(dir, "one");
    const cache = join(dir, "acquisition", `${FEED}.cache`);
    await mkdir(join(dir, "acquisition"), { recursive: true });
    await writeFile(cache, "answers and validators");
    await sql`INSERT INTO conditions.jma_download (url, source_id, value) VALUES ('u', ${FEED}, '{}')`;
    await sql`UPDATE conditions.source SET raw_retention = 'unarchived' WHERE id = ${FEED}`;
    expect((await purgeForbiddenRaw(sql, { dir, role: "primary", now: at })).pending).toEqual([]);
    expect(await kept()).toBe(0);
    await capture(dir, "two");
    expect(await kept()).toBe(0);
    expect((await files(dir)).filter((name) => name.endsWith(".zst"))).toEqual([]);
    expect(await readFile(cache, "utf8")).toBe("answers and validators");
    expect(await sql`SELECT url FROM conditions.jma_download`).toHaveLength(1);
    // Where nothing at all may be kept, that goes as well.
    await sql`UPDATE conditions.source SET raw_retention = 'none' WHERE id = ${FEED}`;
    await purgeForbiddenRaw(sql, { dir, role: "primary", now: at });
    expect(await sql`SELECT url FROM conditions.jma_download`).toHaveLength(0);
    await expect(readFile(cache)).rejects.toThrow("ENOENT");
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

  it("withdraws only the affected extras from earlier nights, even after a lift or during a build", async () => {
    const dir = await mkdtemp(join(tmpdir(), "oc-archive-extras-"));
    const configure = (enabled: boolean) =>
      start(
        { [FEED]: {}, [OTHER]: {} },
        {
          ...catalog,
          feeds: catalog.feeds.map((feed) =>
            feed.id === FEED || feed.id === OTHER
              ? { ...feed, extrasAllow: ["note"], extrasFederate: enabled || feed.id === OTHER }
              : feed,
          ),
        },
      );
    const night = (day: number, progress?: () => Promise<void>) =>
      buildDailyArchive(sql, {
        outputDir: dir,
        now: () => new Date(Date.UTC(2026, 11, day)),
        progress,
      });
    const latest = "archive-situation.parquet";
    const earlier = "archive-situation-2026-12-28.parquet";
    const read = async (file: string) => {
      const records: Record<string, unknown> = {};
      for await (const page of readRecordArchive(join(dir, file))) {
        for (const record of page) {
          expect(record["contentHash"]).toBe(contentHash(record));
          const { sourceId } = record["provenance"] as { sourceId: string };
          records[sourceId] = record["extras"] ?? null;
        }
      }
      return records;
    };
    const full = { [FEED]: { note: FEED }, [OTHER]: { note: OTHER } };
    const reduced = { ...full, [FEED]: null };
    try {
      await configure(true);
      for (const id of [FEED, OTHER]) {
        await writeSituations(sql, id, [situationDraft("S1", { extras: { note: id } }, id)]);
      }
      expect(await night(28)).not.toBeNull();
      expect(await read(latest)).toEqual(full);
      const before = await readInstanceRevision(sql);
      await configure(false);
      const after = await readInstanceRevision(sql);
      expect(after.restrictedRevision).toBeGreaterThan(before.revision);
      expect(await sql`SELECT 1 FROM conditions.archive_file`).toHaveLength(0);
      // Re-enable before cleanup. A later build can use the local data, the dated copy cannot.
      await configure(true);
      expect(await pruneWithdrawnArchives(sql, dir)).toBe(1);
      expect(await read(earlier)).toEqual(reduced);
      expect(await read(latest)).toEqual(reduced);
      expect(
        await sql`SELECT file_name, sha256 FROM conditions.archive_file WHERE record_class = 'situation'`,
      ).toEqual([{ file_name: earlier, sha256: await sha256Of(join(dir, earlier)) }]);
      expect(await night(29)).not.toBeNull();
      expect(await read(latest)).toEqual(full);
      expect(await read(earlier)).toEqual(reduced);

      // A withdrawal after the build read its policy must invalidate that attempt.
      let changed = false;
      expect(
        await night(30, async () => {
          if (changed) return;
          changed = true;
          await configure(false);
        }),
      ).not.toBeNull();
      expect(changed).toBe(true);
      for (const file of (await files(dir)).filter((name) =>
        name.startsWith("archive-situation"),
      )) {
        expect(await read(file), file).toEqual(reduced);
      }
      expect(await pruneWithdrawnArchives(sql, dir)).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("applies a lifted source restriction to prior files only", async () => {
    await published();
    const dir = await mkdtemp(join(tmpdir(), "oc-archive-"));
    const sources = async (night: string) => {
      const result: string[] = [];
      for await (const page of readRecordArchive(join(dir, `archive-situation-${night}.parquet`))) {
        result.push(...page.map((r) => (r["provenance"] as { sourceId: string }).sourceId));
      }
      return result.sort();
    };
    try {
      await buildDailyArchive(sql, { outputDir: dir, now: () => new Date("2026-12-30T03:30:00Z") });
      await start({ [FEED]: { approve: false } }, stating({ redistribution: false }));
      await start({ [FEED]: { retained: true } });
      await buildDailyArchive(sql, { outputDir: dir, now: () => new Date("2026-12-31T03:30:00Z") });
      expect(await sources("2026-12-30")).toEqual([OTHER]);
      expect(await sources("2026-12-31")).toEqual([FEED, OTHER]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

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
    for (const name of (await files(dir)).filter((f) => f.startsWith("archive-situation"))) {
      const sources = [];
      for await (const page of readRecordArchive(join(dir, name))) {
        sources.push(...page.map((r) => (r["provenance"] as { sourceId: string }).sourceId));
      }
      expect(sources, name).toEqual([OTHER]);
    }
    expect(await pruneWithdrawnArchives(sql, dir)).toBe(0);
  });
});
