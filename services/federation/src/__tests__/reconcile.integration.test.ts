/**
 * A subscriber comparing its copies with the publisher's present state, end
 * to end between two instances with their own databases and the real route
 * handlers: after an absence longer than its window (deletes and erasures are
 * in no archive) and after the publisher was restored to an older backup and
 * started a new epoch. Requests travel between the two apps in process.
 */
import { ingestFederatedPage } from "@openconditions/contributions-api/federation/inbox";
import {
  ensureJournalEpoch,
  InMemoryNonceStore,
  type RecordFilter,
  signMessage,
} from "@openconditions/federation";
import { schemaVersions, sealRecord } from "@openconditions/model";
import type { ArchivableRecord } from "@openconditions/publishers";
import {
  publishSources,
  seedFederation,
  tombstoneRecords,
  writeSnapshot,
} from "@openconditions/storage";
import type postgres from "postgres";
import { beforeAll, describe, expect, it } from "vitest";
import { refreshPeers } from "../peering.js";
import { pullPeer } from "../puller.js";
import { type ReconcileContext, reconcileAfter, reconcilePeer } from "../reconcile.js";
import { A, type ArchiveFixture, createArchiveFixture, D } from "./archive-fixtures.integration.js";
import { suiteResources } from "./dedicated-database.integration.js";
import { SOURCE, situationDraft, syncNdwSource } from "./ndw-fixtures.js";
import { registry, situationId, tombstoneSituation } from "./record-fixtures.js";

const DAY = 86_400_000;
const resources = suiteResources();
let fixture: ArchiveFixture;
let sqlA: postgres.Sql;
let sqlD: postgres.Sql;

const FILTER: RecordFilter = { classes: ["situation"], domains: ["roads"], kinds: ["incident"] };

/** Writes A's own records as its poll does. */
const writeAtA = (drafts: Record<string, unknown>[]) =>
  writeSnapshot(
    sqlA,
    SOURCE,
    { situations: drafts },
    { registry, instanceId: A, now: new Date().toISOString(), complete: false },
  );

/** Ends A's records with `reason`, as its sweep or an erasure does. */
const endAtA = (locals: string[], reason: string) =>
  publishSources(sqlA, [SOURCE], (publication) =>
    tombstoneRecords(publication, SOURCE, "situation", locals.map(situationId), reason, {
      registry,
      now: new Date().toISOString(),
    }),
  );

/** A's record sealed by A at `revision`, as a restored backup holds it. */
function sealedAtA(local: string, revision: number, recordedAt: string, headline: string) {
  const sealed = sealRecord(registry, situationDraft(local, { headline }), {
    instanceId: A,
    revision,
    recordedAt,
  });
  if (!sealed.ok) throw new Error(JSON.stringify(sealed.issues));
  return sealed.value;
}

/** Puts A's row of `local` back to the version an older backup holds, its history with it. */
async function restoreAtA(local: string, revision: number, recordedAt: string, headline: string) {
  const record = sealedAtA(local, revision, recordedAt, headline);
  await sqlA`
    DELETE FROM conditions.situation_revision
     WHERE situation_id = ${situationId(local)} AND revision > ${revision}`;
  await sqlA`
    UPDATE conditions.situation
       SET record = ${sqlA.json(record as never)}, revision = ${revision},
           recorded_at = ${recordedAt}, content_hash = ${record["contentHash"] as string},
           tombstone_reason = NULL, tombstoned_at = NULL
     WHERE id = ${situationId(local)}`;
}

/** Writes A's archive of what it holds now, leaving out situations whose validity ended. */
async function buildArchive(builtAt: string): Promise<void> {
  const rows = await sqlA<{ record: ArchivableRecord }[]>`
    SELECT record FROM conditions.situation
     WHERE tombstoned_at IS NULL
       AND (record #>> '{validity,end}' IS NULL
            OR (record #>> '{validity,end}')::timestamptz > now())`;
  await fixture.writeArchive(
    builtAt,
    rows.map((r) => r.record),
  );
}

const peerA = (filter = FILTER) => ({ ...fixture.peersD.find(A)!, pull: { filter } });

const pull = () =>
  pullPeer(sqlD, peerA(), {
    registry,
    localInstanceId: D,
    signingKey: fixture.keyD,
    fetchImpl: fixture.fetchImpl,
    archiveFetch: fixture.archiveServer(),
    nonceStore: new InMemoryNonceStore(),
    now: () => new Date().toISOString(),
  });

const reconcile = (over: Partial<ReconcileContext> = {}, filter = FILTER) =>
  reconcilePeer(sqlD, peerA(filter), {
    registry,
    localInstanceId: D,
    signingKey: fixture.keyD,
    fetchImpl: fixture.fetchImpl,
    nonceStore: new InMemoryNonceStore(),
    now: () => new Date().toISOString(),
    ...over,
  });

interface Copy {
  revision: number;
  recorded_at: Date;
  tombstone_reason: string | null;
  headline: string | null;
}

const copyAt = async (sql: postgres.Sql, local: string): Promise<Copy | undefined> =>
  (
    await sql<Copy[]>`
      SELECT revision, recorded_at, tombstone_reason, record #>> '{headline,0,text}' AS headline
        FROM conditions.situation WHERE id = ${situationId(local)}`
  )[0];

const due = async () =>
  (
    await sqlD<
      {
        reconcile_due_since: Date | null;
        reconcile_class: string | null;
        reconcile_after: string | null;
        reconciled_at: Date | null;
      }[]
    >`
      SELECT reconcile_due_since, reconcile_class, reconcile_after, reconciled_at
        FROM conditions.federation_peer_cursor WHERE peer_instance_id = ${A}`
  )[0];

/** Makes a comparison due, as an operator can. */
async function makeDue() {
  const updated = await sqlD`
    UPDATE conditions.federation_peer_cursor
       SET reconcile_due_since = now(), reconcile_class = NULL, reconcile_after = NULL
     WHERE peer_instance_id = ${A} AND journal_epoch IS NOT NULL`;
  expect(updated.count).toBe(1);
}

/** A fetch that records what it is asked and lets `before` act first. */
function watching(before?: (url: URL, init?: RequestInit) => Promise<Response | undefined>) {
  const asked: { method: string; url: URL; body?: string }[] = [];
  const fetchWatched = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    asked.push({
      method: init?.method ?? "GET",
      url,
      ...(init?.body ? { body: Buffer.from(init.body as Buffer).toString("utf8") } : {}),
    });
    return (await before?.(url, init)) ?? fixture.fetchImpl(input, init);
  }) as typeof fetch;
  return { fetchWatched, asked };
}

beforeAll(async () => {
  fixture = await createArchiveFixture(resources, "reconcile", FILTER, "0.3");
  ({ sqlA, sqlD } = fixture);
  const { settingsD, peersD, fetchImpl, now } = fixture;
  await syncNdwSource(sqlA);
  // D subscribes to pull, which has A journal what it wants, and records the
  // protocol version the two negotiated.
  const [upkeep] = await refreshPeers(sqlD, settingsD, peersD, { fetchImpl, now });
  expect(upkeep).toMatchObject({ pullSubscription: { ok: true, status: "created" } });
  const [negotiated] = await sqlD<{ protocol_version: string }[]>`
    SELECT protocol_version FROM conditions.federation_peer_capabilities`;
  expect(negotiated?.protocol_version).toBe("0.3");
  // Even an empty first page establishes the cursor and journal epoch for makeDue.
  const initial = await pull();
  expect(initial.error).toBeUndefined();
  expect(initial).toMatchObject({ pages: 1, cursor: "0.0" });
}, 180_000);

describe("a subscriber away longer than its window", () => {
  it("ends what the publisher withdrew or erased meanwhile, and gets what the archive leaves out", async () => {
    await writeAtA([
      situationDraft("abs-keep"),
      situationDraft("abs-withdrawn"),
      situationDraft("abs-erased"),
    ]);
    const first = await pull();
    expect(first).toMatchObject({ accepted: 3, more: false });
    expect(first.error).toBeUndefined();
    expect((await due())?.reconcile_due_since).toBeNull();
    const kept = await copyAt(sqlD, "abs-keep");

    // While D is away: one record withdrawn, one erased, two created, one of
    // them already over (the archive leaves it out).
    await endAtA(["abs-withdrawn"], "withdrawn");
    await endAtA(["abs-erased"], "rights_revoked");
    const over = new Date(Date.now() - DAY).toISOString();
    await writeAtA([situationDraft("abs-new"), situationDraft("abs-over", { validityEnd: over })]);
    // All of it was journalled before D's window; the archive was built since.
    await sqlA`UPDATE conditions.federation_outbox SET created_at = now() - interval '40 days'`;
    await buildArchive(new Date(Date.now() - DAY).toISOString());

    const back = await pull();
    expect(back).toMatchObject({ beyondWindow: true, more: false });
    expect(back.error).toBeUndefined();
    expect(back.archive?.accepted).toBeGreaterThanOrEqual(1);
    expect((await due())?.reconcile_due_since).not.toBeNull();
    // The pull alone left both copies live.
    expect((await copyAt(sqlD, "abs-withdrawn"))?.tombstone_reason).toBeNull();
    expect((await copyAt(sqlD, "abs-erased"))?.tombstone_reason).toBeNull();
    expect(await copyAt(sqlD, "abs-over")).toBeUndefined();

    expect(reconcileAfter(back)).toBe(true);
    const result = await reconcile();
    expect(result).toMatchObject({
      status: "finished",
      counts: { updated: 1, ended: 2, retired: 0, refused: 0, restored: 0 },
    });

    expect(await copyAt(sqlD, "abs-withdrawn")).toMatchObject({ tombstone_reason: "withdrawn" });
    const erased = await copyAt(sqlD, "abs-erased");
    expect(erased).toMatchObject({ tombstone_reason: "rights_revoked", headline: null });
    const [fact] = await sqlD`
      SELECT peer_instance_id FROM conditions.federation_tombstone
       WHERE record_id_hash = encode(sha256(convert_to(${situationId("abs-erased")}, 'UTF8')), 'hex')`;
    expect(fact).toEqual({ peer_instance_id: A });
    expect(await copyAt(sqlD, "abs-over")).toMatchObject({ tombstone_reason: null });
    expect(await copyAt(sqlD, "abs-over")).toEqual(await copyAt(sqlA, "abs-over"));
    expect(await copyAt(sqlD, "abs-new")).toMatchObject({ tombstone_reason: null });
    expect(await copyAt(sqlD, "abs-keep")).toEqual(kept);
    const after = await due();
    expect(after).toMatchObject({ reconcile_due_since: null, reconcile_class: null });
    expect(after?.reconciled_at).not.toBeNull();
    expect(await reconcile()).toEqual({ status: "none" });
  }, 60_000);
});

describe("a publisher restored to an older backup", () => {
  it("brings every copy to the publisher's present state", async () => {
    // The history D receives.
    await writeAtA(["rs-a", "rs-b", "rs-c", "rs-d", "rs-e"].map((l) => situationDraft(l)));
    await writeAtA([
      situationDraft("rs-b", { headline: "b two" }),
      situationDraft("rs-c", { headline: "c two" }),
    ]);
    await writeAtA([situationDraft("rs-c", { headline: "c three" })]);
    await endAtA(["rs-d"], "withdrawn");
    expect((await pull()).error).toBeUndefined();
    expect(await copyAt(sqlD, "rs-c")).toMatchObject({ revision: 3, headline: "c three" });
    expect(await copyAt(sqlD, "rs-d")).toMatchObject({
      revision: 2,
      tombstone_reason: "withdrawn",
    });
    const e = await copyAt(sqlD, "rs-e");
    const eHistory = async () =>
      sqlD`SELECT revision, recorded_at FROM conditions.situation_revision
            WHERE situation_id = ${situationId("rs-e")} ORDER BY revision`;
    const eRevisions = await eHistory();

    // A goes back to a backup: rs-a never existed there, rs-b is at the same
    // revision with other content, rs-c at a lower one, rs-d still live.
    const restoredAt = new Date(Date.now() - 3 * DAY).toISOString();
    await sqlA`DELETE FROM conditions.situation WHERE id = ${situationId("rs-a")}`;
    await restoreAtA("rs-b", 2, restoredAt, "b restored");
    await restoreAtA("rs-c", 2, restoredAt, "c restored");
    await restoreAtA("rs-d", 1, restoredAt, "d restored");
    // The backup's journal held none of what came after it; the operator asks
    // for a new epoch and the boot journals the records again.
    await sqlA`DELETE FROM conditions.federation_outbox`;
    await sqlA`DELETE FROM conditions.federation_journal`;
    await ensureJournalEpoch(sqlA, { now: new Date().toISOString() });
    await seedFederation(sqlA);

    const reread = await pull();
    expect(reread).toMatchObject({ reset: "epoch", more: false });
    expect(reread.error).toBeUndefined();
    // Read again, the journal changes none of the copies.
    expect(await copyAt(sqlD, "rs-c")).toMatchObject({ revision: 3, headline: "c three" });
    expect((await due())?.reconcile_due_since).not.toBeNull();

    const result = await reconcile();
    expect(result).toMatchObject({
      status: "finished",
      counts: { updated: 2, restored: 1, retired: 1, ended: 0, refused: 0 },
    });
    expect(await copyAt(sqlD, "rs-a")).toMatchObject({
      revision: 1,
      tombstone_reason: "withdrawn",
    });
    for (const local of ["rs-b", "rs-c", "rs-d"]) {
      expect(await copyAt(sqlD, local), local).toEqual(await copyAt(sqlA, local));
      expect((await copyAt(sqlD, local))?.tombstone_reason, local).toBeNull();
    }
    expect(await copyAt(sqlD, "rs-e")).toEqual(e);
    expect(await eHistory()).toEqual(eRevisions);

    // From here on the publisher's ordinary updates land.
    await writeAtA(
      ["rs-b", "rs-c", "rs-d"].map((l) => situationDraft(l, { headline: `${l} later` })),
    );
    const later = await pull();
    expect(later).toMatchObject({ accepted: 3 });
    for (const local of ["rs-b", "rs-c", "rs-d"]) {
      expect(await copyAt(sqlD, local), local).toEqual(await copyAt(sqlA, local));
    }
  }, 60_000);
});

describe("landing the publisher's answers", () => {
  it("never overwrites a newer version a push landed after the comparison", async () => {
    await writeAtA([situationDraft("cc-x")]);
    expect((await pull()).error).toBeUndefined();
    await restoreAtA("cc-x", 2, new Date(Date.now() - DAY).toISOString(), "cc restated");
    await makeDue();
    const peerVersions = schemaVersions(registry);
    const pushed = sealedAtA("cc-x", 3, new Date().toISOString(), "cc pushed");
    const { fetchWatched } = watching(async (url) => {
      if (url.pathname !== "/peer/records") return undefined;
      // A push of a newer revision lands while the answer is on its way.
      await ingestFederatedPage(
        sqlD,
        {
          orderedItems: [
            {
              seq: 1,
              txid: "1",
              operation: "update",
              recordClass: "situation",
              recordId: situationId("cc-x"),
              canonicalId: pushed["canonicalId"],
              kind: "incident",
              domain: "roads",
              createdAt: new Date().toISOString(),
              record: pushed,
            },
          ],
        },
        {
          registry,
          localInstanceId: D,
          peerInstanceId: A,
          peerVersions,
          now: new Date().toISOString(),
        },
      );
      return undefined;
    });
    const result = await reconcile({ fetchImpl: fetchWatched });
    expect(result).toMatchObject({ status: "finished", counts: { updated: 0 } });
    expect(await copyAt(sqlD, "cc-x")).toMatchObject({ revision: 3, headline: "cc pushed" });
  }, 60_000);
});

describe("a comparison over several rounds", () => {
  it("resumes from its stored progress after its time slice", async () => {
    await makeDue();
    let clock = Date.now();
    const ticking = watching(async () => {
      clock += 10_000;
      return undefined;
    });
    const now = () => new Date(clock).toISOString();
    const first = await reconcile({ fetchImpl: ticking.fetchWatched, now, sliceMs: 15_000 });
    expect(first.status).toBe("more");
    const stored = await due();
    expect(stored?.reconcile_due_since).not.toBeNull();
    expect(stored?.reconcile_class).toBe("offer");

    const rest = watching();
    expect((await reconcile({ fetchImpl: rest.fetchWatched })).status).toBe("finished");
    expect(rest.asked[0]?.url.searchParams.get("class")).toBe("offer");
    expect((await due())?.reconcile_due_since).toBeNull();
  }, 60_000);

  it("waits out a peer that asks it to retry later, then goes on where it stopped", async () => {
    await makeDue();
    let refused = false;
    const throttled = watching(async (url) => {
      if (refused || url.searchParams.get("class") !== "situation") return undefined;
      refused = true;
      return new Response("{}", { status: 429, headers: { "retry-after": "5" } });
    });
    const first = await reconcile({ fetchImpl: throttled.fetchWatched });
    expect(first).toMatchObject({ status: "stopped", retryAfterSec: 5 });
    expect((await due())?.reconcile_class).toBe("situation");

    const rest = watching();
    expect((await reconcile({ fetchImpl: rest.fetchWatched })).status).toBe("finished");
    expect(rest.asked[0]?.url.searchParams.get("class")).toBe("situation");
  }, 60_000);

  it("starts over when the peer's journal starts over during it", async () => {
    await makeDue();
    const resetting = watching(async (url) => {
      if (url.searchParams.get("class") === "situation") {
        await sqlD`
          UPDATE conditions.federation_peer_cursor
             SET reconcile_due_since = now() + interval '1 second',
                 reconcile_class = NULL, reconcile_after = NULL
           WHERE peer_instance_id = ${A}`;
      }
      return undefined;
    });
    expect((await reconcile({ fetchImpl: resetting.fetchWatched })).status).toBe("more");
    const again = watching();
    expect((await reconcile({ fetchImpl: again.fetchWatched })).status).toBe("finished");
    expect(again.asked[0]?.url.searchParams.get("class")).toBe("feature");
  }, 60_000);

  it("stops at a listing of another epoch, changing nothing", async () => {
    await writeAtA([situationDraft("ep-new")]);
    await makeDue();
    const [epochRow] = await sqlD<{ journal_epoch: string }[]>`
      SELECT journal_epoch FROM conditions.federation_peer_cursor WHERE peer_instance_id = ${A}`;
    if (!epochRow) throw new Error("expected peer cursor row");
    const epoch = epochRow.journal_epoch;
    await sqlD`
      UPDATE conditions.federation_peer_cursor SET journal_epoch = 'another-history'
       WHERE peer_instance_id = ${A}`;
    try {
      expect(await reconcile()).toMatchObject({
        status: "stopped",
        error: "the peer's journal epoch changed",
      });
      expect(await copyAt(sqlD, "ep-new")).toBeUndefined();
      expect((await due())?.reconcile_due_since).not.toBeNull();
    } finally {
      await sqlD`
        UPDATE conditions.federation_peer_cursor SET journal_epoch = ${epoch}
         WHERE peer_instance_id = ${A}`;
    }
  }, 60_000);
});

describe("when a comparison runs", () => {
  it("is not due after an ordinary pull, and waits while the pull has more to read", async () => {
    await sqlD`
      UPDATE conditions.federation_peer_cursor
         SET reconcile_due_since = NULL, reconcile_class = NULL, reconcile_after = NULL
       WHERE peer_instance_id = ${A}`;
    await writeAtA([situationDraft("ordinary")]);
    const ordinary = await pull();
    expect(ordinary).toMatchObject({ more: false });
    expect(ordinary.beyondWindow).toBeUndefined();
    expect((await due())?.reconcile_due_since).toBeNull();
    expect(await reconcile()).toEqual({ status: "none" });
    expect(reconcileAfter({ ...ordinary, more: true })).toBe(false);
    expect(reconcileAfter({ ...ordinary, error: "the peer could not be reached" })).toBe(false);
  }, 60_000);

  it("stays due against a peer that does not speak the protocol version with the routes", async () => {
    await makeDue();
    await sqlD`UPDATE conditions.federation_peer_capabilities SET protocol_version = '0.2'`;
    try {
      expect(await reconcile()).toEqual({ status: "unsupported", protocolVersion: "0.2" });
      expect((await due())?.reconcile_due_since).not.toBeNull();
    } finally {
      await sqlD`UPDATE conditions.federation_peer_capabilities SET protocol_version = '0.3'`;
    }
  }, 60_000);
});

describe("reconciling after a narrower subscription", () => {
  const features: RecordFilter = { classes: ["feature"] };

  async function resumeAfter(local: string) {
    const [row] = await sqlD<{ journal_epoch: string }[]>`
      UPDATE conditions.federation_peer_cursor
         SET reconcile_due_since = now(), reconcile_class = 'situation',
             reconcile_after = ${situationId(local)}
       WHERE peer_instance_id = ${A} RETURNING journal_epoch`;
    return row!.journal_epoch;
  }

  async function listing(url: URL, init: RequestInit | undefined, page: Record<string, unknown>) {
    const body = Buffer.from(
      JSON.stringify({ type: "RecordStatePage", class: "situation", items: [], ...page }),
    );
    const request = {
      method: "GET",
      url: url.href,
      headers: init?.headers as Record<string, string>,
    };
    const { headers } = await signMessage({
      ...request,
      headers: { "content-type": "application/json" },
      body,
      keyId: fixture.keyA.keyId,
      privateKey: fixture.keyA.privateKey,
      isResponse: true,
      status: 200,
      request,
    });
    return new Response(new Uint8Array(body), { headers });
  }

  it("counts live and ended copies only after a slow empty page, then resumes past it after a drop", async () => {
    await writeAtA(["zz-0", "zz-1", "zz-2", "zz-3"].map((id) => situationDraft(id)));
    expect((await pull()).error).toBeUndefined();
    await endAtA(["zz-2"], "withdrawn");
    expect((await pull()).error).toBeUndefined();
    const epoch = await resumeAfter("zz-0");
    const through = situationId("zz-2");
    let clock = Date.now();
    const events: string[] = [];
    const slow = watching(async (url, init) => {
      clock += 10_000;
      const response = await listing(url, init, { epoch, through, next: "/peer/state?next" });
      events.push("page");
      return response;
    });
    const debug = sqlD.options.debug;
    sqlD.options.debug = (_, query) => {
      if (/FROM conditions\.situation\b/i.test(query)) events.push(query.trim());
    };
    try {
      const first = await reconcile(
        {
          fetchImpl: slow.fetchWatched,
          now: () => new Date(clock).toISOString(),
          sliceMs: 5_000,
        },
        features,
      );
      expect(first).toMatchObject({ status: "more", progressed: true, counts: { compared: 2 } });
    } finally {
      sqlD.options.debug = debug;
    }
    expect(events).toEqual(["page", expect.stringMatching(/^SELECT count\(/i)]);
    const saved = await due();
    expect(saved).toMatchObject({ reconcile_class: "situation", reconcile_after: through });
    const dropped = watching(async () => {
      throw new TypeError("connection dropped");
    });
    expect(await reconcile({ fetchImpl: dropped.fetchWatched }, features)).toMatchObject({
      status: "stopped",
      counts: { compared: 0 },
    });
    expect(await due()).toEqual(saved);

    const rest = watching();
    expect(await reconcile({ fetchImpl: rest.fetchWatched }, features)).toMatchObject({
      status: "finished",
      counts: { compared: 1, retired: 0, ended: 0 },
    });
    expect(rest.asked[0]?.url.href).toBe(dropped.asked[0]?.url.href);
    expect(rest.asked[0]?.url.searchParams.get("after")).toBe(through);
    expect(rest.asked.map(({ url }) => url.searchParams.get("class"))).toEqual([
      "situation",
      "offer",
    ]);
    expect((await due())?.reconcile_due_since).toBeNull();
    expect((await copyAt(sqlD, "zz-2"))?.tombstone_reason).toBe("withdrawn");
    expect((await copyAt(sqlD, "zz-3"))?.tombstone_reason).toBeNull();
  }, 60_000);

  it("checks unexpected listed versions but leaves a locally rejected copy ended", async () => {
    await writeAtA([situationDraft("zz-listed-rejected")]);
    expect((await pull()).error).toBeUndefined();
    const rejected = situationId("zz-listed-rejected");
    await tombstoneSituation(sqlD, rejected, "rejected");
    await writeAtA([situationDraft("zz-listed")]);
    const epoch = await resumeAfter("zz-l");
    const id = situationId("zz-listed");
    const items = await sqlA`
      SELECT id, revision, recorded_at AS "recordedAt" FROM conditions.situation
       WHERE id IN (${id}, ${rejected}) ORDER BY id COLLATE "C"`;
    const peer = watching(async (url, init) =>
      url.searchParams.get("class") === "situation"
        ? listing(url, init, { epoch, items })
        : undefined,
    );
    expect(await reconcile({ fetchImpl: peer.fetchWatched }, features)).toMatchObject({
      status: "finished",
      counts: { compared: 2, updated: 1, restored: 0 },
    });
    expect(JSON.parse(peer.asked[1]!.body!)).toEqual({ class: "situation", ids: [id] });
    expect(await copyAt(sqlD, "zz-listed")).toEqual(await copyAt(sqlA, "zz-listed"));
    expect((await copyAt(sqlD, "zz-listed-rejected"))?.tombstone_reason).toBe("rejected");
  }, 60_000);

  it("still asks about an unlisted live copy when its class and kind match", async () => {
    await writeAtA([situationDraft("zz-missing")]);
    expect((await pull()).error).toBeUndefined();
    const id = situationId("zz-missing");
    await sqlA`DELETE FROM conditions.situation WHERE id = ${id}`;
    await resumeAfter("zz-m");
    const peer = watching();
    expect(await reconcile({ fetchImpl: peer.fetchWatched })).toMatchObject({
      status: "finished",
      counts: { compared: 1, retired: 1 },
    });
    expect(JSON.parse(peer.asked[1]!.body!)).toEqual({ class: "situation", ids: [id] });
    expect((await copyAt(sqlD, "zz-missing"))?.tombstone_reason).toBe("withdrawn");
  }, 60_000);
});
