import { createFetchState, heldBuffers, heldBytes } from "@openconditions/ingest-framework";
import { expect, test } from "vitest";
import { repoFeed } from "../../__tests__/helpers/catalog.js";
import { stubAuthority } from "../../__tests__/helpers/stub-authority.js";
import { slotOf } from "../../domains.js";
import { heardBy } from "../heard.js";
import { discardReplaced } from "../poll-schedule.js";
import { fetchDataRoles } from "../run-fetch.js";
import { createRoleState, dataRoles, rolesDue } from "../run-types.js";

test("a large paged role survives a dropped or cancelled refresh", async () => {
  const src = repoFeed("de-bw-mobidata-charging");
  const roles = createRoleState();
  const fetchState = createFetchState();
  const attemptAt = "2026-10-06T03:00:00Z";
  const { pathname, search } = new URL(src.endpoints["status"]!.url!);
  const pages = Array.from({ length: 16 }, (_, page) =>
    JSON.stringify({
      items: [{ uid: String(page), name: "Å".repeat(256 * 1024) }],
      total_count: 16,
      next_path: page === 15 ? null : `${pathname}${search}&page=${page + 1}`,
    }),
  );
  const poll = (fetch: typeof globalThis.fetch, signal?: AbortSignal) =>
    fetchDataRoles({
      src,
      slot: slotOf(src),
      deps: {
        authority: stubAuthority("heavy"),
        sql: {} as never,
        fetch,
        signal,
        lookup: async () => [{ address: "93.184.216.34", family: 4 }],
        now: () => attemptAt,
        roles,
        fetchState,
      },
      importers: {} as never,
      reader: "a".repeat(64),
      credentials: {},
      due: ["status", "sources"],
      attemptAt,
      start: Date.now(),
      httpDeadline: Date.now() + 120_000,
      facts: { fetchedAt: attemptAt, cadenceSec: 300 },
      statusState: { sourceClockNetworkValidated: false },
      recordStatus: async () => {},
      failFetch: async (error) => {
        throw error;
      },
    });

  const snapshot: typeof globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/sources")) return new Response("{}", { headers: { etag: '"v1"' } });
    return new Response(pages[Number(url.searchParams.get("page"))]);
  };
  const first = await poll(snapshot);
  if (first.status !== "fetched") throw Error("expected the initial snapshot");
  first.acceptFetch("a".repeat(64));
  const held = roles.payloads.status!;
  const bytes = pages.reduce((total, page) => total + Buffer.byteLength(page), 0);
  expect(heldBytes(held)).toBe(bytes);
  expect(held.reduce((n, p) => n + p.data.buffer.byteLength, 0)).toBeLessThan(bytes / 10);
  expect(roles.urls.status?.map((url) => Number(new URL(url).searchParams.get("page")))).toEqual(
    pages.map((_, i) => i),
  );

  const next = await poll(async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/sources")) {
      expect(new Headers(init?.headers).get("If-None-Match")).toBe('"v1"');
      return new Response(null, { status: 304 });
    }
    if (url.searchParams.has("page")) throw new Error("dropped page");
    return new Response(
      JSON.stringify({
        items: [{ uid: "one" }],
        next_path: `${pathname}${search}&page=1`,
        total_count: 2,
      }),
    );
  });
  // The sources file was unchanged. It cannot confirm live status after a lost page.
  expect(next).toMatchObject({
    status: "done",
    result: { outcome: "failed", error: expect.stringMatching(/dropped page/) },
  });
  expect(roles.failing.status).toBe(true);
  expect(roles.payloads.status).toBe(held);
  expect((await heldBuffers(held)).every((b, i) => b.equals(Buffer.from(pages[i]!)))).toBe(true);

  // A new status snapshot would also discard all changes since the old one.
  const changes = [{ data: Buffer.from("[]"), bytes: 2, gzipped: false }];
  roles.payloads.changes = changes;
  const controller = new AbortController();
  const cancelled = poll(async (input, init) => {
    if (String(input).includes("/sources")) {
      setImmediate(() => controller.abort(new Error("stop refresh")));
    }
    return snapshot(input, init);
  }, controller.signal);
  await expect(cancelled).rejects.toThrow("stop refresh");
  expect(roles.payloads.status).toBe(held);
  expect(roles.payloads.changes).toBe(changes);
});

const src = repoFeed("de-bw-mobidata-charging");
const start = Date.parse("2026-12-30T12:00:00Z");
const reader = "fixture";

test("keeps the covered snapshot and changes frontier through a delayed, incomplete replacement", async () => {
  const roles = createRoleState();
  const fetchState = createFetchState();
  for (const role of dataRoles(src)) {
    if (role === "status" || role === "changes") continue;
    roles.payloads[role] = [];
    roles.lastFetchedAt[role] = start;
  }
  const bounds: string[] = [];
  const run = async (minute: number, due: string[], ids: string[] | undefined) => {
    const attemptAt = new Date(start + minute * 60_000).toISOString();
    const deps: Parameters<typeof fetchDataRoles>[0]["deps"] = {
      authority: stubAuthority("heavy"),
      sql: {} as never,
      now: () => attemptAt,
      roles,
      fetchState,
      scheduled: true,
      lookup: async () => [{ address: "93.184.216.34", family: 4 as const }],
      fetch: async (url) => {
        const since = new URL(String(url)).searchParams.get("last_updated_since");
        if (since) bounds.push(since);
        if (!ids) return new Response(null, { status: 304 });
        return Response.json({ items: ids.map((uid) => ({ uid })), total_count: ids.length });
      },
    };
    const result = await fetchDataRoles({
      src,
      slot: slotOf(src),
      deps,
      importers: {} as never,
      reader,
      due,
      attemptAt,
      credentials: {},
      start: Date.now(),
      httpDeadline: Date.now() + 60_000,
      facts: { fetchedAt: attemptAt },
      statusState: { sourceClockNetworkValidated: false },
      recordStatus: async () => {},
      failFetch: async (err) => {
        throw err;
      },
    });
    if (result.status === "fetched") result.acceptFetch(reader);
    return result;
  };
  await run(0, ["status"], ["a", "b"]);
  await run(5, ["changes"], ["b"]);
  // Only the live list has been covered. The daily endpoints still go by the first poll.
  const live = { readings: ["status"], offers: [], records: [] };
  const heard = { reads: false, states: "heard" } as const;
  const answered = (role: string) => heardBy(src, roles, [role], heard).parts;
  expect(answered("changes")).toEqual(live);
  // A publication is made of every answer that is held, and not of one that is no longer at hand.
  const read = (held: typeof roles, reads = true) =>
    heardBy(src, held, ["changes"], { reads, states: "heard" }).read;
  expect([...read(roles)].sort()).toEqual(Object.keys(roles.payloads).sort());
  expect(read(roles)).toContain("tariffs");
  const { tariffs: _tariffs, ...payloads } = roles.payloads;
  expect(read({ ...roles, payloads })).not.toContain("tariffs");
  expect(read(roles, false)).toEqual(["status", "changes"]);
  const { changesSince: _, ...unbounded } = src.endpoints["changes"]!;
  const withoutSince = { ...src, endpoints: { ...src.endpoints, changes: unbounded } };
  expect(heardBy(withoutSince, roles, ["changes"], heard).parts.readings).toEqual(["changes"]);
  roles.acceptedRevision = { status: 1, changes: 2 };
  const snapshot = roles.payloads.status;
  const changes = roles.payloads.changes;
  expect(changes).toHaveLength(1);
  const failed = await run(60, ["status"], ["a", "a"]);
  expect(roles.payloads.status).toBe(snapshot);
  expect(roles.payloads.changes).toBe(changes);
  expect(roles.lastFetchedAt.status).toBe(start);
  // Nothing else was asked, so nothing was heard.
  expect(failed).toMatchObject({ status: "done", result: { outcome: "failed" } });
  // Linked requests have no conditional validators. An unsolicited 304
  // cannot validate these pages or reset their dependent changes.
  expect(await run(61, ["status"], undefined)).toMatchObject({
    status: "done",
    result: { outcome: "failed" },
  });
  expect(roles.payloads.changes).toBe(changes);
  const spent = { status: start + 60 * 60_000, changes: start + 60 * 60_000 };
  const due = rolesDue(src, roles, start + 65 * 60_000, undefined, { requested: spent });
  expect(due).toEqual(["changes"]);
  discardReplaced(src, roles, { status: 1, changes: 2 }, fetchState);
  await run(65, due, ["b"]);
  expect(bounds.at(-1)).toBe("2026-12-30T12:04:00Z");
  expect(roles.payloads.changes).toHaveLength(2);
  expect(answered("changes")).toEqual(live);
  const count = bounds.length;
  // A change cursor alone is not a base, even if its clock survived.
  delete roles.payloads.status;
  expect(await run(70, ["changes"], ["a"])).toMatchObject({
    status: "done",
    result: { outcome: "failed" },
  });
  expect(bounds).toHaveLength(count);
  roles.payloads.status = snapshot!;
  // Another worker really did replace the list. Its changes cannot be
  // requested from a guessed time, or joined to the previous list.
  discardReplaced(src, roles, { status: 4 }, fetchState);
  expect(roles.payloads.changes).toBeUndefined();
  expect(await run(75, ["changes"], ["b"])).toMatchObject({
    status: "done",
    result: { outcome: "failed" },
  });
  expect(bounds).toHaveLength(count);
  // The catalogue can list the changes endpoint before the full list.
  await run(130, ["changes", "status"], ["a", "b"]);
  expect(roles.lastFetchedAt.status).toBe(start + 130 * 60_000);
  expect(bounds.at(-1)).toBe("2026-12-30T14:09:00Z");
  expect(roles.payloads.changes).toHaveLength(1);
  await run(190, ["status"], ["b"]);
  expect(answered("status")).toEqual(live);
  await run(195, ["changes"], ["b"]);
  delete roles.payloads.changes;
  await run(200, ["changes"], []);
  expect(bounds.at(-1)).toBe("2026-12-30T15:09:00Z");
  expect(answered("changes")).toEqual(live);
});
