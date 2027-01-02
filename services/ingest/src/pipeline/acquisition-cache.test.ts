import { appendFile, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serialize } from "node:v8";
import { type CatalogFeed, createFetchState } from "@openconditions/ingest-framework";
import { describe, expect, test, vi } from "vitest";
import { REPO_CATALOG, repoFeed } from "../__tests__/helpers/catalog.js";
import {
  loadAcquisitionCache,
  recall,
  saveAcquisitionCache,
  slowAnswers,
  slowRoles,
} from "./acquisition-cache.js";
import { createRoleState, dataRoles } from "./run.js";
import { keepsAnswers } from "./run-types.js";

const race = vi.hoisted(() => ({ afterStat: undefined as (() => Promise<void>) | undefined }));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    stat: async (...args: Parameters<typeof fs.stat>) => {
      const result = await fs.stat(...args);
      await race.afterStat?.();
      return result;
    },
    open: async (...args: Parameters<typeof fs.open>) => {
      const handle = await fs.open(...args);
      const stat = handle.stat.bind(handle);
      handle.stat = (async (...args: Parameters<typeof handle.stat>) => {
        const result = await stat(...args);
        await race.afterStat?.();
        return result;
      }) as typeof handle.stat;
      return handle;
    },
  };
});

test("refuses a cache that grows after its size check", async () => {
  const dir = await mkdtemp(join(tmpdir(), "oc-cache-growth-"));
  const path = join(dir, "cache");
  try {
    await saveAcquisitionCache(path, "config", createRoleState(), createFetchState());
    race.afterStat = () => appendFile(path, Buffer.from([0]));
    expect(await loadAcquisitionCache(path, "config")).toBeUndefined();
  } finally {
    race.afterStat = undefined;
    await rm(dir, { recursive: true });
  }
});

test("restart restores exact buffers, item clocks and validators, but not pacing queues", async () => {
  const dir = await mkdtemp(join(tmpdir(), "oc-dwd-cache-"));
  try {
    const path = join(dir, "cache");
    const roles = createRoleState();
    const state = createFetchState();
    roles.items.tu = new Map([
      [
        "https://example.org/a",
        { at: 10, version: "v1", body: { data: Buffer.from("zip"), gzipped: false, bytes: 3 } },
      ],
    ]);
    state.conditional.set("key", { etag: "v1" });
    state.pacers.set("dwd", { starts: [10], turn: Promise.resolve() });
    await saveAcquisitionCache(path, "config", roles, state);
    const restored = await loadAcquisitionCache(path, "config");
    expect(restored?.roles).toEqual(roles);
    expect(restored?.state.conditional).toEqual(state.conditional);
    expect(restored?.state.pacers.size).toBe(0);
    expect(await loadAcquisitionCache(path, "changed")).toBeUndefined();
    await writeFile(path, "interrupted");
    expect(await loadAcquisitionCache(path, "config")).toBeUndefined();
  } finally {
    await rm(dir, { recursive: true });
  }
});

describe("the answers of slower endpoints", () => {
  const irve = repoFeed("fr-irve-charging");
  const ALL = [...REPO_CATALOG.feeds, ...REPO_CATALOG.discovered, ...REPO_CATALOG.disabled];
  const held = (text: string) => [{ data: Buffer.from(text), gzipped: false, bytes: text.length }];
  const key = (feed: CatalogFeed, role: string) =>
    `${feed.id}#${role}\0https://example.org/${role}`;
  const answered = (feed: CatalogFeed) => {
    const roles = createRoleState();
    const state = createFetchState();
    for (const [n, role] of dataRoles(feed).entries()) {
      roles.lastFetchedAt[role] = 1000 + n;
      roles.acceptedRevision[role] = 10 + n;
      roles.payloads[role] = held(role);
      roles.urls[role] = [`https://example.org/${role}`];
      state.conditional.set(key(feed, role), { etag: role, reader: "a" });
      state.sourceConfig.set(`${feed.id}#${role}`, role);
    }
    state.conditional.set(key(repoFeed("lu-cita-parking"), "sites"), { etag: "another feed's" });
    return { roles, state };
  };

  test("go on with their bodies, clocks, revisions and validators, and nothing else does", () => {
    const { roles, state } = answered(irve);
    const kept = slowAnswers(irve, roles, state);
    expect(kept.roles.payloads).toEqual({ main: held("main"), tariffs: held("tariffs") });
    expect(kept.roles.lastFetchedAt).toEqual({ main: 1000, tariffs: 1002 });
    expect([...kept.state.conditional.keys()]).toEqual([key(irve, "main"), key(irve, "tariffs")]);

    const next = createRoleState();
    next.lastFetchedAt["tariffs"] = 5000;
    const fetchState = createFetchState();
    recall(next, fetchState, irve, kept);
    // What the process was answered itself is newer than the volume.
    expect(next.lastFetchedAt).toEqual({ main: 1000, tariffs: 5000 });
    expect(next.payloads).toEqual({ main: held("main") });
    expect(next.acceptedRevision).toEqual({ main: 10 });
    expect([...fetchState.conditional.keys()]).toEqual([key(irve, "main")]);
  });

  test("carry no validator where the body is not held, and no answer nobody accepted", () => {
    const single = repoFeed("ca-bc-drivebc-cameras");
    const { roles, state } = answered(single);
    // A feed of one endpoint goes on without its body: what it said is in the database.
    const kept = slowAnswers(single, roles, state);
    expect(kept.roles.lastFetchedAt).toEqual({ main: 1000 });
    expect(kept.state.conditional.size).toBe(0);

    const pending = answered(irve);
    pending.roles.unaccepted["main"] = { before: undefined, failures: 1, accept: () => {} };
    expect(slowAnswers(irve, pending.roles, pending.state).roles.lastFetchedAt).toEqual({
      tariffs: 1002,
    });
    // The process itself goes on with it.
    expect(pending.roles.lastFetchedAt["main"]).toBe(1000);
  });

  test("leave no credential on the volume where the address is made with one, only the body", () => {
    const keyed = ALL.filter((feed) =>
      slowRoles(feed).some((role) => {
        const { url = "", urls = [], expand } = feed.endpoints[role]!;
        return expand !== undefined || [url, ...urls].some((address) => address.includes("${"));
      }),
    );
    expect(keyed.map(({ id }) => id)).toContain("pl-eipa-charging");
    const address = "https://example.org/?key=hunter22";
    for (const feed of keyed) {
      const { roles, state } = answered(feed);
      for (const role of dataRoles(feed)) {
        const [body] = held(role);
        roles.urls[role] = [address];
        roles.items[role] = new Map([[address, { at: 1, body: body! }]]);
        roles.answers[role] = { [address]: { at: 1, body: body! } };
        state.conditional.set(`${feed.id}#${role}\0${address}`, {});
        state.sourceConfig.set(`${feed.id}#${role}`, address);
      }
      const kept = slowAnswers(feed, roles, state);
      expect(serialize(kept).toString("latin1"), feed.id).not.toContain("hunter22");
      // What came from there is kept all the same, and the next process goes on with it.
      const next = createRoleState();
      const fetchState = createFetchState();
      recall(next, fetchState, feed, kept);
      for (const role of slowRoles(feed)) {
        // A feed of one endpoint keeps no body at all.
        expect(next.payloads[role], `${feed.id} ${role}`).toEqual(
          keepsAnswers(feed) ? held(role) : undefined,
        );
        expect(next.lastFetchedAt[role]).toBe(roles.lastFetchedAt[role]);
        expect(next.acceptedRevision[role]).toBe(roles.acceptedRevision[role]);
      }
      // Without its validator it is asked for whole once its interval is over.
      expect(fetchState.conditional.size).toBe(0);
    }
  });

  test("are not read back where the database was put back since, nor kept beyond the budget", async () => {
    const dir = await mkdtemp(join(tmpdir(), "oc-answers-"));
    try {
      const path = join(dir, "cache");
      const { roles, state } = slowAnswers(irve, answered(irve).roles, answered(irve).state);
      await saveAcquisitionCache(path, "config", roles, state);
      const at = Date.now();
      expect(await loadAcquisitionCache(path, "config", { notBefore: at - 60_000 })).toBeDefined();
      expect(
        await loadAcquisitionCache(path, "config", { notBefore: at + 60_000 }),
      ).toBeUndefined();
      const month = { maxAgeMs: 30 * 86_400_000 };
      await utimes(path, new Date(at), new Date(at - 2 * 86_400_000));
      expect(await loadAcquisitionCache(path, "config")).toBeUndefined();
      expect(await loadAcquisitionCache(path, "config", month)).toBeDefined();
      roles.payloads["main"] = [
        { data: Buffer.alloc(33 * 2 ** 20), gzipped: true, bytes: 2 ** 27 },
      ];
      await expect(saveAcquisitionCache(path, "config", roles, state)).rejects.toThrow(/budget/);
      expect((await loadAcquisitionCache(path, "config", month))?.roles.payloads["main"]).toEqual(
        held("main"),
      );
    } finally {
      await rm(dir, { recursive: true });
    }
  });
});
