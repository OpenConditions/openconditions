import { createTestDatabase } from "@openconditions/test-database";
import { expect, it } from "vitest";
import { reserveDelivery, reserveDeliveryWithStatus } from "../delivery.js";

it("meters a single UTC day across writers and never withholds control traffic", async () => {
  const db = await createTestDatabase({ pool: { max: 4 } });
  try {
    const { sql } = db;
    await sql`INSERT INTO conditions.instance_state (revision, capacity)
      VALUES (1,'{"peerEgressPerDay":100}') ON CONFLICT (id) DO UPDATE SET capacity=excluded.capacity`;
    const spent = async () =>
      Number((await sql`SELECT bytes FROM conditions.federation_egress`)[0]?.bytes ?? 0);
    expect(await reserveDelivery(sql, 101)).toBe(false);
    expect(await reserveDeliveryWithStatus(sql, 101)).toEqual({
      ok: false,
      reason: "delivery-too-large",
    });
    expect(await spent()).toBe(0);
    const answers = await Promise.all(Array.from({ length: 6 }, () => reserveDelivery(sql, 25)));
    expect(answers.filter(Boolean)).toHaveLength(4);
    expect(await spent()).toBe(100);
    expect(await reserveDelivery(sql, 1)).toBe(false);
    expect(await reserveDeliveryWithStatus(sql, 100)).toMatchObject({
      ok: false,
      reason: "delivery-day-spent",
    });
    expect(await reserveDelivery(sql, 12, "control")).toBe(true);
    expect(await spent()).toBe(112);
    await sql`UPDATE conditions.federation_egress SET day=day-interval '1 day'`;
    expect(await reserveDelivery(sql, 60)).toBe(true);
    expect(await spent()).toBe(60);
    await sql`INSERT INTO conditions.instance_recovery(origin,exported_at,exported_revision) VALUES ('database',now(),1)`;
    expect(await reserveDelivery(sql, 1)).toBe(false);
    expect(await reserveDeliveryWithStatus(sql, 1)).toMatchObject({
      ok: false,
      reason: "delivery-day-spent",
    });
    expect(await reserveDeliveryWithStatus(sql, 101)).toEqual({
      ok: false,
      reason: "delivery-too-large",
    });
    expect(await reserveDelivery(sql, 2, "control")).toBe(true);
    await sql`UPDATE conditions.instance_state SET capacity='{}'`;
    expect(await reserveDelivery(sql, 1000)).toBe(true);
    expect(await spent()).toBe(1062);
  } finally {
    await db.close();
  }
}, 60000);
