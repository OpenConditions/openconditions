import type postgres from "postgres";
import { expect, it } from "vitest";
import { DisposalPending } from "../receive/disposal.js";
import { landWithErasures } from "../receive/erasures.js";
import { type HeldGrant, stillHeld, takeChecks } from "../receive/grants.js";
import { itemSource, landEventsPage, type PageContext } from "../receive/landing.js";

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
