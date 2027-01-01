import { contentHash, schemaVersions, sha256Hex } from "@openconditions/model";
import { productionRegistry } from "@openconditions/model-registry";
import type postgres from "postgres";
import { expect, it } from "vitest";
import { DisposalPending, disposeBatch } from "../receive/disposal.js";
import { landWithErasures } from "../receive/erasures.js";
import { type HeldGrant, stillHeld, takeChecks } from "../receive/grants.js";
import { itemSource, landEventsPage, type PageContext } from "../receive/landing.js";
import { landPushedPage } from "../receive/push.js";
import convergence from "./vectors/convergence.json" with { type: "json" };

const asked = {
  ref: 1,
  source_id: "crowd",
  grant_id: "grant",
  generation: 1,
  epoch: "epoch",
  baseline: 1,
  control_revision: 3,
};
const now = () => "2026-10-01T10:00:00Z";

it("shares current storage across releases only for the same signed projection", () => {
  const projection = (generation: number, digest: string) =>
    itemSource(
      { ...asked, generation, terms: { projection: "public", rights: { digest } } } as HeldGrant,
      { peerVersions: [] },
      now(),
    ).projection;
  expect(projection(1, "a".repeat(32))).toBe(projection(2, "a".repeat(32)));
  expect(projection(2, "a".repeat(32))).not.toBe(projection(3, "b".repeat(32)));
});

// The row returned by the grant lock, with trust and time checks satisfied.
function locked(
  controls_pending: boolean | null,
  control_revision: number,
  over: Partial<HeldGrant> = {},
) {
  const row: Partial<HeldGrant> = {
    ...asked,
    state: "pending",
    expires_at: new Date("2026-10-02"),
    controls_pending,
    control_revision,
    ...over,
  };
  return Object.assign(async () => [{}], {
    unsafe: async () => [row],
  }) as unknown as postgres.TransactionSql;
}

it("admits a data page only after checking retained history and draining controls", async () => {
  expect(await stillHeld(locked(false, 3), asked, now)).toMatchObject(asked);
  expect(await stillHeld(locked(null, 3), asked, now)).toBeUndefined();
  expect(await stillHeld(locked(true, 3), asked, now)).toBeUndefined();
});

it("rejects a page sent before a control even after the last erasure landed", async () => {
  expect(await stillHeld(locked(false, 4), asked, now)).toBeUndefined();
});

it.each([false, true])(
  "rechecks the grant after one disposal turn (still pending: %s)",
  async (pending) => {
    let commits = 0;
    const sql = {
      begin: async (run: (tx: postgres.TransactionSql) => Promise<unknown>) => {
        // Another worker took the queued batch before this transaction.
        const result = await run((() => []) as unknown as postgres.TransactionSql);
        commits++;
        return result;
      },
    } as unknown as postgres.Sql;
    const at: number[] = [];
    const landing = landWithErasures(sql, async () => {
      at.push(commits);
      if (at.length === 1 || pending) throw new DisposalPending("a.example.org");
      // The control revision moved during disposal, invalidating the page.
      return stillHeld(locked(false, 4), asked, now);
    });
    if (pending) await expect(landing).rejects.toBeInstanceOf(DisposalPending);
    else expect(await landing).toBeUndefined();
    expect(at).toEqual([0, 2]);
  },
);

it("keeps a walk due when a quiet check crosses an unfinished control page", async () => {
  const grant = {
    ...asked,
    state: "current",
    walk: null,
    missing: {},
    received_version: 1,
    base_version: 1,
  } as HeldGrant;
  const ctx = {
    now,
    sql: {
      begin: async (run: (tx: postgres.TransactionSql) => Promise<unknown>) =>
        run(locked(true, 3, grant)),
    },
  } as unknown as PageContext;
  const due = await takeChecks(ctx, [grant], {
    type: "ChecksAnswer",
    protocol: "0.4",
    origin: "a.example.org",
    audience: "b.example.org",
    history: { epoch: "publisher", startedAt: now() },
    checkedAt: now(),
    results: [{ grant: grant.grant_id, status: "unchanged", controls: false, events: false }],
  });
  expect(due).toMatchObject([{ controls: true, walk: true }]);
});

it("does not advance an empty event cursor with a page from before a retention reset", async () => {
  const grant = {
    ...asked,
    origin: "a.example.org",
    terms: { projection: "public", rights: { digest: "a".repeat(32) } },
    selection: { source: "crowd", coverage: { situation: "events" } },
    keep_events: true,
    event_version: null,
    event_ordinal: null,
    history_revision: 1,
    dependency_revision: 1,
  } as HeldGrant;
  const request = {
    type: "EventsRequest",
    protocol: "0.4",
    grant: grant.grant_id,
    epoch: grant.epoch,
    origin: grant.origin,
    audience: "b.example.org",
    generation: grant.generation,
  } as const;
  const page = {
    ...request,
    type: "EventsPage" as const,
    history: { epoch: "publisher", startedAt: now() },
    through: { version: 5, ordinal: 1 },
    after: null,
    source: grant.source_id,
    events: [],
    gaps: [],
    more: false,
  };
  const ctx = {
    now,
    localInstanceId: request.audience,
    peerVersions: [],
    sql: {
      begin: async (run: (tx: postgres.TransactionSql) => Promise<unknown>) =>
        run(locked(false, 3, { ...grant, history_revision: 2 })),
    },
  } as unknown as PageContext;
  expect(await landEventsPage(ctx, grant, request, page)).toEqual({ status: "stale" });
});

const [change] = convergence.steps.flatMap((step) => step.beforeAnswer?.orderedItems ?? []);
if (!change?.recordId) throw new Error("expected a pushed change");

/** Lands one push against a grant in this state, and returns its writes in order. */
async function pushUnder(
  state: Partial<HeldGrant>,
  entry: Record<string, unknown>,
  /** What the grant's row says once it is locked, where that differs. */
  meanwhile: Partial<HeldGrant> = {},
) {
  const grant = {
    ...asked,
    origin: "a.example.org",
    source_id: change!.sourceId,
    authority_generation: 1,
    epoch: change!.sourceEpoch,
    terms: { projection: "public", rights: { digest: "a".repeat(32) } },
    selection: { source: change!.sourceId, coverage: { situation: "current" } },
    state: "current",
    walk: null,
    missing: {},
    expires_at: new Date("2026-10-02"),
    base_version: 98,
    received_version: 98,
    controls_pending: false,
    ...state,
  } as unknown as HeldGrant;
  const writes: { does: string; values: unknown[] }[] = [];
  const answer = (text: string, values: unknown[]): unknown[] => {
    const does = /^\s*(?:INSERT INTO|DELETE FROM|UPDATE) conditions\.(\w+)/.exec(text);
    if (does) {
      writes.push({ does: `${text.trim().split(/\s/)[0]} ${does[1]}`, values });
      return Object.assign([{ record_id: change!.recordId, ref: 7 }], { count: 1 });
    }
    if (text.includes("conditions.source_authority"))
      return [{ source_id: change!.sourceId, origin: "a.example.org", generation: 1 }];
    if (text.includes("AS disposing")) return [{ disposing: false }];
    if (/FROM conditions\.(federation_tombstone|peer_mark|peer_record)/.test(text)) return [];
    if (text.includes("FROM conditions.peer_member m")) return [{ ref: "7", version: "98" }];
    return [{}];
  };
  const tx = Object.assign(
    async (text: TemplateStringsArray, ...values: unknown[]) => answer(text.join("?"), values),
    {
      unsafe: async (text: string, values: unknown[] = []) =>
        text.includes("FOR UPDATE") ? [{ ...grant, ...meanwhile }] : answer(text, values),
    },
  );
  const ctx = {
    now,
    registry: productionRegistry(),
    localInstanceId: "b.example.org",
    peerVersions: schemaVersions(productionRegistry()),
    sql: {
      unsafe: async () => [grant],
      begin: async (run: (tx: unknown) => Promise<unknown>) => run(tx),
    },
  } as unknown as PageContext;
  const { record: _record, ...place } = change!;
  const landed = await landPushedPage(ctx, "a.example.org", {
    orderedItems: [{ ...place, ...entry }],
  });
  return { landed, writes };
}
const marked = (writes: { does: string; values: unknown[] }[]) =>
  writes
    .filter(({ does }) => does === "INSERT peer_mark")
    .flatMap(({ values }) => JSON.parse(values.find((v) => String(v).startsWith("[")) as string));

it.each([
  ["while an erasure is still to be read", { controls_pending: true }, {}],
  ["before a renewed grant was checked", { controls_pending: null }, {}],
  ["as an erasure is advertised", {}, { controls_pending: true, control_revision: 4 }],
  ["as the last erasure lands", {}, { control_revision: 4 }],
  // The walk waits for the same erasures, so it cannot say this end either.
  [
    "a walk held up by an erasure covers",
    { controls_pending: true, walk: { startVersion: 120 } as HeldGrant["walk"] },
    {},
  ],
])("takes a cancellation %s", async (_when, state, meanwhile) => {
  const { landed, writes } = await pushUnder(
    state,
    { operation: "delete", reason: "cancelled" },
    meanwhile,
  );
  expect(landed).toEqual({ landed: 1, unused: 0, skipped: [] });
  expect(writes.map(({ does }) => does)).toEqual([
    "INSERT peer_mark",
    "DELETE peer_member",
    "DELETE peer_record",
  ]);
  expect(marked(writes)).toEqual([{ at: change.position, version: 99 }]);
});

it("ends only the earlier version on a subscription exit while an erasure is still to be read", async () => {
  const { landed, writes } = await pushUnder({ controls_pending: true }, { operation: "exit" });
  expect(landed).toMatchObject({ landed: 1 });
  expect(marked(writes)).toEqual([{ at: change.position, version: 98 }]);
  // The record can still be in the grant at the version it left the subscription.
  expect(writes.find(({ does }) => does === "UPDATE peer_grant")?.values).toEqual([99, 1]);
});

it.each([
  ["another generation", { generation: 2 }],
  ["another epoch", { epoch: "other" }],
  ["a baseline begun anew", { baseline: 2 }],
  ["a grant that ended", { state: "closed" as const }],
  ["a base that covers it", { base_version: 99 }],
])("takes no cancellation for %s", async (_what, meanwhile) => {
  const entry = { operation: "delete", reason: "cancelled" };
  const { landed, writes } = await pushUnder({ controls_pending: true }, entry, meanwhile);
  expect(landed).toEqual({ landed: 0, unused: 1, skipped: [] });
  expect(writes).toEqual([]);
});

it("keeps a pushed record out until the last erasure was read", async () => {
  const entry = { record: change.record };
  const waiting = await pushUnder({ controls_pending: true }, entry);
  expect(waiting).toEqual({ landed: { landed: 0, unused: 1, skipped: [] }, writes: [] });
  expect((await pushUnder({}, entry)).landed).toMatchObject({ landed: 1 });
});

const erasedId = `oc:situation:${change.sourceId}:erased`;

/**
 * Lands an events page with two events of other records: one names a record
 * that was erased, the other ends one.
 */
async function landReferring(over: Record<string, unknown>) {
  const grant = {
    ...asked,
    origin: "a.example.org",
    source_id: change!.sourceId,
    authority_generation: 1,
    terms: { projection: "public", rights: { digest: "a".repeat(32) } },
    selection: { source: change!.sourceId, coverage: { situation: "events" } },
    keep_events: true,
    event_version: 90,
    event_ordinal: 4,
    history_revision: 1,
    dependency_revision: 1,
  } as unknown as HeldGrant;
  const head = {
    class: "situation" as const,
    revision: 1,
    journalledAt: now(),
  };
  const request = {
    type: "EventsRequest",
    protocol: "0.4",
    origin: grant.origin,
    audience: "b.example.org",
    grant: grant.grant_id,
    generation: grant.generation,
    epoch: grant.epoch,
    after: { version: 90, ordinal: 4 },
  } as const;
  const page = {
    ...request,
    type: "EventsPage" as const,
    history: { epoch: "publisher", startedAt: now() },
    source: grant.source_id,
    through: { version: 99, ordinal: 2_147_483_647 },
    events: [
      {
        ...head,
        at: { version: 95, ordinal: 2 },
        position: change!.position,
        id: change!.recordId,
        operation: "update",
        record: { ...change!.record, ...over },
      },
      {
        ...head,
        at: { version: 97, ordinal: 1 },
        position: 7,
        id: `oc:situation:${change!.sourceId}:ended`,
        operation: "delete",
        reason: "cancelled",
      },
    ],
    gaps: [],
    more: false,
  };
  const stored: unknown[] = [];
  const gaps: unknown[] = [];
  let cursor: unknown;
  const answer = (text: string, values: unknown[]): unknown[] => {
    const rows = () => JSON.parse(values.find((v) => String(v).startsWith("[")) as string);
    if (text.includes("conditions.source_authority"))
      return [{ source_id: grant.source_id, origin: grant.origin, generation: 1 }];
    if (text.includes("AS disposing")) return [{ disposing: false }];
    if (text.includes("peer_instance_id = ''")) return [];
    if (text.includes("record_id_hash AS digest") && text.includes("SELECT"))
      return [{ digest: sha256Hex(erasedId) }];
    if (text.includes("INSERT INTO conditions.peer_event\n")) stored.push(...rows());
    if (text.includes("INSERT INTO conditions.peer_event_gap")) {
      gaps.push(values);
    }
    if (text.includes("UPDATE conditions.peer_grant")) cursor = values.slice(0, 2);
    return [{}];
  };
  const tx = Object.assign(
    async (text: TemplateStringsArray, ...values: unknown[]) => answer(text.join("?"), values),
    {
      unsafe: async (text: string, values: unknown[] = []) =>
        text.includes("FOR UPDATE")
          ? [
              {
                ...grant,
                state: "current",
                expires_at: new Date("2026-10-02"),
                controls_pending: false,
              },
            ]
          : answer(text, values),
    },
  );
  const ctx = {
    now,
    registry: productionRegistry(),
    localInstanceId: request.audience,
    peerVersions: schemaVersions(productionRegistry()),
    sql: { begin: async (run: (tx: unknown) => Promise<unknown>) => run(tx) },
  } as unknown as PageContext;
  const landed = await landEventsPage(ctx, grant, request, page as never);
  return {
    landed,
    stored: stored as { id: string; record: Record<string, unknown> | null }[],
    gaps,
    cursor,
  };
}
const refersTo = (id: string) => ({
  relations: [{ ref: { class: "situation", id }, relation: "related" }],
});

it("keeps an event that only refers to an erased record, without the reference", async () => {
  const { landed, stored, gaps, cursor } = await landReferring(refersTo(erasedId));
  expect(landed).toEqual({ status: "landed", events: 2, gaps: 0, refused: [] });
  const [kept] = stored;
  expect(kept).toMatchObject({ id: change!.recordId });
  expect(kept!.record).not.toHaveProperty("relations");
  expect(kept!.record!["contentHash"]).toBe(contentHash(kept!.record!));
  expect({ gaps, cursor }).toEqual({ gaps: [], cursor: [99, 2_147_483_647] });
});

it("leaves a reference to any other record alone", async () => {
  const other = refersTo(`oc:situation:${change!.sourceId}:other`);
  const { stored } = await landReferring(other);
  expect(stored[0]!.record).toMatchObject(other);
});

it("notes no gap for an event that goes with the erased record", async () => {
  const provenance = change.record!["provenance"] as object;
  const { landed, stored, gaps, cursor } = await landReferring({
    provenance: {
      ...provenance,
      derivedFrom: {
        records: [{ class: "situation", id: erasedId }],
        method: "test",
        version: "1",
      },
    },
  });
  expect(landed).toMatchObject({ status: "landed", refused: [] });
  expect({ stored: stored.map((e) => e.id.split(":").at(-1)), gaps, cursor }).toEqual({
    stored: ["ended"],
    gaps: [],
    cursor: [99, 2_147_483_647],
  });
});

it.each([
  ["refers", ["rewrite events"]],
  ["gone", ["delete events"]],
  [null, []],
] as const)(
  "disposes of an event that is %s without holding up more than it must",
  async (why, done) => {
    const steps: string[] = [];
    const event = {
      grant_ref: "1",
      history_revision: "1",
      dependency_revision: "1",
      epoch: "00000000-0000-0000-0000-000000000000",
      version: "95",
      ordinal: 2,
      why,
      record: why === "refers" ? refersTo(erasedId) : null,
    };
    const digests = [sha256Hex(erasedId)];
    const work = { origin: "a.example.org", revision: "1", digests, after_event: null };
    let kept: unknown;
    let written: unknown;
    const tx = Object.assign(
      (text: TemplateStringsArray, ...values: unknown[]) => {
        const sql = text.join("?");
        if (sql.includes("SELECT w.*")) return Promise.resolve([{ ...work, after_record: null }]);
        if (sql.includes("AS why")) return Promise.resolve([event]);
        if (sql.includes("UPDATE conditions.peer_grant")) steps.push("move a grant");
        if (sql.includes("DELETE FROM conditions.peer_event e")) steps.push("delete events");
        if (sql.includes("UPDATE conditions.peer_event e")) {
          steps.push("rewrite events");
          [written] = JSON.parse(values[0] as string);
        }
        if (sql.includes("UPDATE conditions.peer_erasure")) [kept] = values;
        return Promise.resolve(Object.assign([], { count: 1 }));
      },
      { json: (value: unknown) => value },
    );
    const sql = { begin: (run: (tx: unknown) => Promise<unknown>) => run(tx) };
    const counts = await disposeBatch(sql as unknown as postgres.Sql, undefined, { batch: 1 });
    expect(steps).toEqual(done);
    if (why === "refers") expect(written).toMatchObject({ version: "95", record: {} });
    expect(counts).toEqual({ events: why === "gone" ? 1 : 0, members: 0, records: 0 });
    // The next batch goes on behind the last event looked at, whatever became of it.
    expect(kept).toEqual(["1", "1", "1", event.epoch, "95", "2"]);
  },
);
