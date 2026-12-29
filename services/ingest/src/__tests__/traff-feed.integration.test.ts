import { syncSources } from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import Fastify from "fastify";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { registerApiRoutes } from "../api/routes.js";
import { registerScope } from "../api/scope.js";
import {
  registry,
  seedBulkSituations,
  situationDraft,
  writeSituations,
} from "./helpers/situations.js";

let db: TestDatabase;
let sql: postgres.Sql;
let app: ReturnType<typeof Fastify>;
const AT = "at=2026-09-06T10:00:00Z";
const TOKEN = "traff-operator-token-01234567890123456789";

beforeAll(async () => {
  db = await createTestDatabase();
  sql = db.sql;
  app = Fastify();
  registerScope(app, TOKEN);
  registerApiRoutes(app, sql, { registry, now: () => new Date("2026-09-06T10:00:00Z") });
  await app.ready();
});
afterAll(async () => {
  await app?.close();
  await db?.close();
});
beforeEach(async () => {
  await sql`TRUNCATE conditions.situation CASCADE`;
});

const messageIds = (body: string) => [...body.matchAll(/<message id="([^"]+)"/g)].map((m) => m[1]);

describe("complete public TraFF feeds", () => {
  it("reads beyond a full internal page, including when every message on that page is withheld", async () => {
    await seedBulkSituations(sql, 5001);
    // An unknown source-axis direction cannot be faithfully projected to TraFF.
    await sql`UPDATE conditions.situation SET record = jsonb_set(record, '{location,direction}',
      '{"value":"negative","basis":"alert_c"}'::jsonb) WHERE source_record_id <> 'item-05001'`;
    const res = await app.inject(`/traff.xml?${AT}`);
    expect(res.statusCode).toBe(200);
    expect(messageIds(res.body)).toEqual(["oc:situation:de-autobahn-events:item-05001"]);
    expect(res.headers["link"]).toBeUndefined();
  });

  it("delivers every eligible record once in one HTTP response", async () => {
    await seedBulkSituations(sql, 5001);
    const res = await app.inject(`/traff.xml?${AT}`);
    expect(res.statusCode).toBe(200);
    const ids = messageIds(res.body);
    expect(ids).toHaveLength(5001);
    expect(new Set(ids).size).toBe(5001);
    expect(ids.at(0)).toBe("oc:situation:de-autobahn-events:item-00001");
    expect(ids.at(-1)).toBe("oc:situation:de-autobahn-events:item-05001");
    expect(res.headers["link"]).toBeUndefined();
  });

  it("refuses oversized selections without sending a partial XML document", async () => {
    await seedBulkSituations(sql, 20001);
    const res = await app.inject(`/traff.xml?${AT}`);
    expect(res.statusCode).toBe(413);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["content-type"]).toContain("application/json");
    expect(res.body).not.toContain("<feed");
    expect(res.json()).toMatchObject({ error: expect.stringMatching(/narrow/i) });
    const narrowed = await app.inject(`/traff.xml?${AT}&source=not-a-source`);
    expect(narrowed.statusCode).toBe(200);
    expect(messageIds(narrowed.body)).toEqual([]);
  });

  it("bounds UTF-8 bytes even when a small selection contains very large text", async () => {
    await seedBulkSituations(sql, 1);
    await sql`UPDATE conditions.situation SET record = jsonb_set(record, '{location,roads}',
      jsonb_build_array(jsonb_build_object('ref', repeat('é', 17 * 1024 * 1024))))`;
    const res = await app.inject(`/traff.xml?${AT}`);
    expect(res.statusCode).toBe(413);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body).not.toContain("<feed");
  });

  it.each(["limit=1", "cursor=oc%3Asituation%3Ax%3Ay"])(
    "rejects page controls (%s)",
    async (query) => {
      const res = await app.inject(`/traff.xml?${AT}&${query}`);
      expect(res.statusCode).toBe(400);
    },
  );

  it("keeps public licence and source restrictions even with the operator token", async () => {
    const source = "de-autobahn-events";
    const draft = situationDraft("sa");
    await writeSituations(sql, source, [
      situationDraft("open"),
      {
        ...draft,
        provenance: {
          ...(draft["provenance"] as Record<string, unknown>),
          attribution: { provider: "SA", license: "CC-BY-SA-4.0" },
        },
      },
    ]);
    await writeSituations(sql, "traff-restricted", [
      situationDraft("secret", {}, "traff-restricted"),
    ]);
    await syncSources(sql, [
      {
        id: "traff-restricted",
        domain: "roads",
        format: "autobahn",
        product: "events",
        tier: "authoritative",
        country: "DE",
        operator: "test",
        license: "CC0-1.0",
        attribution: "test",
        restricted: true,
        cadenceSec: 60,
        freshnessWindowSec: 3600,
      },
    ]);
    for (const headers of [{}, { authorization: `Bearer ${TOKEN}` }]) {
      const res = await app.inject({ url: `/traff.xml?${AT}`, headers });
      expect(res.statusCode).toBe(200);
      expect(messageIds(res.body)).toEqual(["oc:situation:de-autobahn-events:open"]);
      expect(res.headers["x-data-license"]).toBe("DL-DE-BY-2.0");
      const subscription = await app.inject({
        method: "POST",
        url: "/traff.xml",
        headers: { ...headers, "content-type": "application/xml" },
        payload:
          '<request operation="SUBSCRIBE"><filter_list><filter bbox="51 6 52 7"/></filter_list></request>',
      });
      expect(messageIds(subscription.body)).toEqual(messageIds(res.body));
      expect(subscription.headers["x-data-license"]).toBe(res.headers["x-data-license"]);
    }
  });
});

it("tracks real movement, unchanged polls and source withdrawal through POST", async () => {
  const source = "de-autobahn-events";
  await writeSituations(sql, source, [situationDraft("open")]);
  async function post(payload: string) {
    const res = await app.inject({
      method: "POST",
      url: "/traff.xml",
      headers: { "content-type": "application/xml" },
      payload,
    });
    expect(res.body).toContain('status="OK"');
    return res.body;
  }
  const xml = await post(
    '<request operation="SUBSCRIBE"><filter_list><filter bbox="51 6 52 7"/></filter_list></request>',
  );
  expect(messageIds(xml)).toEqual(["oc:situation:de-autobahn-events:open"]);
  const id = xml.match(/subscription_id="([^"]+)"/)?.[1];
  const poll = () => post(`<request operation="POLL" subscription_id="${id}"/>`);
  expect(await poll()).toContain("<feed/>");
  // Move both the root and its inherited effect geometry outside the box.
  await sql`UPDATE conditions.situation SET geom=ST_Translate(geom,2,0),
    record=jsonb_set(record,'{location,geometry}',ST_AsGeoJSON(ST_Translate(geom,2,0))::jsonb)`;
  await sql`UPDATE conditions.situation_effect SET geom=ST_Translate(geom,2,0)`;
  expect(await poll()).toContain("+51.20001 +8.805");
  await writeSituations(sql, source, [], "2026-09-06T10:01:00Z");
  const withdrawn = await poll();
  expect(messageIds(withdrawn)).toEqual(messageIds(xml));
  expect(withdrawn).toContain('cancellation="true"');
  expect(await poll()).toContain("<feed/>");
});
