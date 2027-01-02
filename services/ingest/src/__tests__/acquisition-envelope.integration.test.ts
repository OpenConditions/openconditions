import { createTestDatabase } from "@openconditions/test-database";
import { expect, it, onTestFinished, vi } from "vitest";
import { spentBy } from "../authority/spent.js";
import { pollSpace } from "../capacity/poll.js";
import { acquisitionBudget } from "../pipeline/acquisition-budget.js";
import { approveFeed, openAttempt } from "./helpers/authority.js";
import { repoFeed } from "./helpers/catalog.js";
import { testStorage } from "./helpers/storage.js";

it("admits both manifests and 5,618 shards at one request per second and stops at the PUN deadline", async () => {
  vi.stubEnv("OPENCONDITIONS_PUN_TIMEOUT_MS", undefined);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const db = await createTestDatabase();
  onTestFinished(() => db.close());
  const { sql } = db;
  const feed = repoFeed("it-agid-pun-charging");
  await sql`INSERT INTO conditions.instance_state (revision,capacity) VALUES (1,'{"databaseBytes":100000000000}') ON CONFLICT(id) DO UPDATE SET capacity=excluded.capacity`;
  await approveFeed(sql, feed);
  const permit = await openAttempt(sql, feed);
  const guard = await testStorage(sql);
  const spent = spentBy(permit);
  let ms = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => ms);
  onTestFinished(() => {
    clock.mockRestore();
  });
  const claim = await pollSpace(guard, sql, feed, permit);
  const transport: typeof fetch = async () => {
    spent.storage!.dispatch();
    spent.requests++;
    spent.receivedBytes += 100;
    return new Response(new Uint8Array(100));
  };
  const budget = acquisitionBudget(claim.limits!);
  const send = budget.metered(transport);
  try {
    for (let i = 0; i < 5620; i++) {
      await (await send("https://fixture.invalid")).arrayBuffer();
      ms += 1000;
    }
    expect(spent.requests).toBe(5620);
    ms = 14400000;
    await expect(send("https://fixture.invalid")).rejects.toThrow("deadline");
  } finally {
    budget.close();
    await claim.release();
  }
  expect(await sql`SELECT 1 FROM conditions.storage_reservation`).toHaveLength(0);
});
