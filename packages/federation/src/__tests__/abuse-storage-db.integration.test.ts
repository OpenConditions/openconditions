import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { blockPeer, isPeerBlocked, listBlockedPeers, unblockPeer } from "../peer-blocklist.js";

let db: TestDatabase;
let sql: postgres.Sql;

const NOW = "2026-07-14T00:00:00.000Z";

beforeAll(async () => {
  db = await createTestDatabase({ pool: { max: 3 } });
  sql = db.sql;
});

afterAll(async () => {
  await db?.close();
}, 30_000);

describe("federation_blocklist storage", () => {
  it("blocks, reports, lists and unblocks a peer", async () => {
    const peer = "peer-block-1";
    expect(await isPeerBlocked(sql, peer)).toBe(false);

    await blockPeer(sql, { peerId: peer, reason: "abuse", createdBy: "operator-a", now: NOW });
    expect(await isPeerBlocked(sql, peer)).toBe(true);

    const list = await listBlockedPeers(sql);
    const entry = list.find((b) => b.peerId === peer);
    expect(entry?.reason).toBe("abuse");
    expect(entry?.createdBy).toBe("operator-a");

    await unblockPeer(sql, peer);
    expect(await isPeerBlocked(sql, peer)).toBe(false);
  });

  it("re-blocking refreshes the reason and operator (idempotent)", async () => {
    const peer = "peer-block-2";
    await blockPeer(sql, { peerId: peer, reason: "first", createdBy: "op-1", now: NOW });
    await blockPeer(sql, { peerId: peer, reason: "second", createdBy: "op-2", now: NOW });
    const entry = (await listBlockedPeers(sql)).find((b) => b.peerId === peer);
    expect(entry?.reason).toBe("second");
    expect(entry?.createdBy).toBe("op-2");
  });
});
