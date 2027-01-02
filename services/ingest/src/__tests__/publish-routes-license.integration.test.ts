import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import Fastify from "fastify";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { registerApiRoutes } from "../api/routes.js";
import { registerScope } from "../api/scope.js";
import { FeedStatusStore } from "../feed-status.js";
import { registerPublishRoutes } from "../publish-routes.js";
import { REPO_CATALOG } from "./helpers/catalog.js";
import { registry as model, situationDraft, writeSituations } from "./helpers/situations.js";

const BBOX = "13,52,14,53";
const TOKEN = "operator-token-of-the-licence-suite-0123456789";

let db: TestDatabase;
let sql: postgres.Sql;

beforeAll(async () => {
  db = await createTestDatabase({ pool: { max: 3 } });
  sql = db.sql;
});

afterAll(async () => {
  await db?.close();
}, 30_000);

describe("license enforcement on the redistributable export routes", () => {
  it("does not let unbound geometry bypass the direct Valhalla evidence gate", async () => {
    const closure = (local: string, coordinates: [number, number], license: string) => {
      const draft = situationDraft(local, {}, "lic-test-valhalla");
      return situationDraft(
        local,
        {
          location: {
            geometry: { type: "Point", coordinates },
            extent: "point",
            geometryOrigin: "source",
            fuzziness: "exact",
            admin: { country: "DE" },
          },
          provenance: {
            ...(draft["provenance"] as Record<string, unknown>),
            attribution: { provider: "p", license },
          },
        },
        "lic-test-valhalla",
      );
    };
    await writeSituations(sql, "lic-test-valhalla", [
      closure("vh-sa-1", [13.41, 52.51], "CC-BY-SA-4.0"),
      closure("vh-ok-1", [13.45, 52.55], "CC-BY-4.0"),
    ]);

    const app = Fastify();
    registerPublishRoutes(app, sql, new FeedStatusStore(), REPO_CATALOG);
    await app.ready();
    try {
      const res = await app.inject({
        method: "GET",
        url: `/valhalla/exclusions.json?bbox=${BBOX}`,
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as {
        exclude_locations: { lon: number; lat: number }[];
        routing_evidence?: { schema_version?: number; conditions?: unknown[] };
      };
      expect(body.exclude_locations).toEqual([]);
      expect(body.routing_evidence).toMatchObject({ schema_version: 2, conditions: [] });
      // An answer without rows has no licence, which is not one that nobody knows.
      expect(res.headers["x-data-license"]).toBe("none");
      for (const url of [
        `/segments/conditions.json?bbox=${BBOX}`,
        "/segments.geojson?bbox=-30,-30,-29,-29",
        "/segments/speed.csv",
        "/segments/speed-ways.csv",
        "/segments/profiles.json",
      ]) {
        const empty = await app.inject({ method: "GET", url });
        expect([url, empty.statusCode, empty.headers["x-data-license"]]).toEqual([
          url,
          200,
          "none",
        ]);
      }
    } finally {
      await app.close();
    }
  });

  describe("GET /stream (SSE)", () => {
    it("never emits a CC-BY-SA record", async () => {
      const licensed = (local: string, source: string, license: string) => {
        const draft = situationDraft(local, {}, source);
        return {
          ...draft,
          location: {
            ...(draft["location"] as Record<string, unknown>),
            geometry: { type: "Point", coordinates: [13.9, 52.9] },
            extent: "point",
          },
          provenance: {
            ...(draft["provenance"] as Record<string, unknown>),
            attribution: { provider: source, license },
          },
        };
      };
      await writeSituations(sql, "lic-test-sa", [
        licensed("sse-sa-1", "lic-test-sa", "CC-BY-SA-4.0"),
      ]);
      await writeSituations(sql, "lic-test-ok", [licensed("sse-ok-1", "lic-test-ok", "CC-BY-4.0")]);

      const app = Fastify();
      registerScope(app, TOKEN);
      registerApiRoutes(app, sql, { registry: model });
      await app.listen({ port: 0, host: "127.0.0.1" });
      const address = app.server.address();
      const port = typeof address === "object" && address ? address.port : 0;

      const readFrames = async (url: string, headers: Record<string, string> = {}) => {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 5_000);
        try {
          const res = await fetch(url, { signal: controller.signal, headers });
          const reader = res.body!.getReader();
          const decoder = new TextDecoder();
          let buf = "";
          try {
            while (!buf.includes("\n\n")) {
              const { value, done } = await reader.read();
              if (done) break;
              if (value) buf += decoder.decode(value, { stream: true });
            }
          } finally {
            await reader.cancel().catch(() => undefined);
          }
          return buf;
        } finally {
          clearTimeout(timeout);
        }
      };

      try {
        const frames = await readFrames(`http://127.0.0.1:${port}/stream?bbox=${BBOX}`);
        expect(frames).toContain("oc:situation:lic-test-ok:sse-ok-1");
        expect(frames).not.toContain("sse-sa-1");
        // The stream is a public emitter: the operator token widens nothing.
        const operatorFrames = await readFrames(`http://127.0.0.1:${port}/stream?bbox=${BBOX}`, {
          authorization: `Bearer ${TOKEN}`,
        });
        expect(operatorFrames).toContain("oc:situation:lic-test-ok:sse-ok-1");
        expect(operatorFrames).not.toContain("sse-sa-1");
      } finally {
        await app.close();
      }
    }, 15_000);
  });
});
