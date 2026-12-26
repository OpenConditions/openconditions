import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { updateFintrafficNativeBaselines } from "../pipeline/fintraffic-native.js";
import { testFeed } from "./helpers/catalog.js";

let db: TestDatabase;
let sql: postgres.Sql;

const stations = JSON.stringify({
  type: "FeatureCollection",
  features: [
    {
      type: "Feature",
      id: 23001,
      properties: {},
      geometry: { type: "Point", coordinates: [24.9, 60.2] },
    },
  ],
});

const constants = JSON.stringify({
  id: 23001,
  sensorConstantValues: [{ name: "VVAPAAS1", value: 118, validFrom: "01-01", validTo: "12-31" }],
});

const feed = testFeed({
  id: "fi-fintraffic-flow",
  product: "flow",
  format: "fintraffic-tms",
  endpoints: {
    main: { url: "https://tie.digitraffic.fi/api/tms/v1/stations/data", cadenceSec: 60 },
    sites: {
      url: "https://tie.digitraffic.fi/api/tms/v1/stations",
      decoder: "fintraffic-stations",
      cadenceSec: 21600,
    },
  },
});

const fetchFn = (async (url: string) =>
  new Response(String(url).includes("sensor-constants") ? constants : stations, {
    status: 200,
  })) as unknown as typeof fetch;

beforeAll(async () => {
  db = await createTestDatabase({ pool: { max: 3 } });
  sql = db.sql;
});

afterAll(async () => {
  await db?.close();
}, 30_000);

describe("updateFintrafficNativeBaselines", () => {
  it("upserts native overall baselines from VVAPAAS constants, keyed to the flow parser's per-direction site", async () => {
    const { updated } = await updateFintrafficNativeBaselines(sql, feed, {
      fetch: fetchFn,
      now: () => new Date("2026-07-15T00:00:00Z"),
      batchCap: 50,
    });
    expect(updated).toBe(1);

    const rows = await sql<
      { free_flow_kph: number; method: string; dow_bucket: number; tod_bucket: number }[]
    >`
      SELECT free_flow_kph, method, dow_bucket, tod_bucket FROM conditions.sensor_baseline
      WHERE subject_key = 'feature:oc:feature:fi-fintraffic-flow:23001-1'`;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.method).toBe("native");
    expect(rows[0]!.dow_bucket).toBe(-1);
    expect(rows[0]!.tod_bucket).toBe(-1);
    expect(rows[0]!.free_flow_kph).toBe(118);
  }, 60_000);

  it("upserts on re-run (ON CONFLICT DO UPDATE) rather than duplicating rows", async () => {
    const updatedConstants = JSON.stringify({
      id: 23001,
      sensorConstantValues: [
        { name: "VVAPAAS1", value: 130, validFrom: "01-01", validTo: "12-31" },
      ],
    });
    const bumpedFetch = (async (url: string) =>
      new Response(String(url).includes("sensor-constants") ? updatedConstants : stations, {
        status: 200,
      })) as unknown as typeof fetch;

    await updateFintrafficNativeBaselines(sql, feed, {
      fetch: bumpedFetch,
      now: () => new Date("2026-07-15T00:00:00Z"),
      batchCap: 50,
    });

    const rows = await sql<{ free_flow_kph: number }[]>`
      SELECT free_flow_kph FROM conditions.sensor_baseline
      WHERE subject_key = 'feature:oc:feature:fi-fintraffic-flow:23001-1'`;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.free_flow_kph).toBe(130);
  }, 30_000);

  it("is tolerant of a per-station constants fetch failure and does not throw", async () => {
    const stationsWithTwo = JSON.stringify({
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: 23001,
          properties: {},
          geometry: { type: "Point", coordinates: [24.9, 60.2] },
        },
        {
          type: "Feature",
          id: 99999,
          properties: {},
          geometry: { type: "Point", coordinates: [25.0, 60.3] },
        },
      ],
    });
    const flaky = (async (url: string) => {
      if (String(url).includes("99999")) throw new Error("network down");
      if (String(url).includes("sensor-constants")) return new Response(constants, { status: 200 });
      return new Response(stationsWithTwo, { status: 200 });
    }) as unknown as typeof fetch;

    const { updated } = await updateFintrafficNativeBaselines(sql, feed, {
      fetch: flaky,
      now: () => new Date("2026-07-15T00:00:00Z"),
      batchCap: 50,
    });
    // The failing station is skipped; the healthy one still updates.
    expect(updated).toBe(1);
  }, 30_000);

  it("preserves the registry HTTP error when cancelling its body rejects", async () => {
    const cancel = vi.fn(async () => {
      throw new Error("connection dropped");
    });
    const response = new Response(new ReadableStream({ cancel }), { status: 503 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await updateFintrafficNativeBaselines(sql, feed, {
        fetch: async () => response,
        now: () => new Date(),
        batchCap: 50,
      });
      expect(result.updated).toBe(0);
      expect(cancel).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("station list"),
        new Error("HTTP 503"),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("keeps polling when station cancellation stalls or rejects and writes only the success", async () => {
    const mixed = { ...feed, id: "fi-fintraffic-mixed" };
    const registry = Response.json({
      type: "FeatureCollection",
      features: [23002, 23003, 23004, 23001].map((id) => ({
        type: "Feature",
        id,
        properties: {},
        geometry: { type: "Point", coordinates: [24.9, 60.2] },
      })),
    });
    const cancel = vi
      .fn<() => Promise<void>>()
      .mockReturnValueOnce(new Promise<void>(() => {}))
      .mockRejectedValueOnce(new Error("cancel failed"));
    const dropped = new Response(
      new ReadableStream({
        start(controller) {
          controller.error(new Error("connection dropped"));
        },
      }),
    );
    const result = await updateFintrafficNativeBaselines(sql, mixed, {
      fetch: async (url) => {
        if (String(url).includes("/23004/")) return dropped;
        if (String(url).includes("/23001/")) return new Response(constants);
        if (String(url).endsWith("/sensor-constants")) {
          return new Response(new ReadableStream({ cancel }), { status: 503 });
        }
        return registry;
      },
      now: () => new Date("2026-07-15T00:00:00Z"),
      batchCap: 50,
    });

    expect(cancel).toHaveBeenCalledTimes(2);
    expect(dropped.bodyUsed).toBe(true);
    expect(result.updated).toBe(1);
    const rows = await sql`
      SELECT subject_key, free_flow_kph FROM conditions.sensor_baseline WHERE source = ${mixed.id}`;
    expect(rows).toEqual([
      { subject_key: "feature:oc:feature:fi-fintraffic-mixed:23001-1", free_flow_kph: 118 },
    ]);
  });

  it("never throws when the station-registry fetch itself fails", async () => {
    const bad = (async () => {
      throw new Error("down");
    }) as unknown as typeof fetch;
    const { updated } = await updateFintrafficNativeBaselines(sql, feed, {
      fetch: bad,
      now: () => new Date(),
      batchCap: 50,
    });
    expect(updated).toBe(0);
  }, 30_000);

  it("returns 0 and does nothing when the feed declares no station registry", async () => {
    const noRegistry = testFeed({ id: "fi-fintraffic-flow" });
    const { updated } = await updateFintrafficNativeBaselines(sql, noRegistry, {
      fetch: fetchFn,
      now: () => new Date(),
      batchCap: 50,
    });
    expect(updated).toBe(0);
  }, 30_000);

  it("respects batchCap, never requesting more stations than the cap", async () => {
    const manyStations = JSON.stringify({
      type: "FeatureCollection",
      features: Array.from({ length: 5 }, (_, i) => ({
        type: "Feature",
        id: 30000 + i,
        properties: {},
        geometry: { type: "Point", coordinates: [24.9, 60.2] },
      })),
    });
    let constantsRequests = 0;
    const counting = (async (url: string) => {
      if (String(url).includes("sensor-constants")) {
        constantsRequests += 1;
        return new Response(constants, { status: 200 });
      }
      return new Response(manyStations, { status: 200 });
    }) as unknown as typeof fetch;

    await updateFintrafficNativeBaselines(sql, feed, {
      fetch: counting,
      now: () => new Date("2026-07-15T00:00:00Z"),
      batchCap: 2,
    });
    expect(constantsRequests).toBe(2);
  }, 30_000);

  it("sends the sites endpoint's headers on both the registry and sensor-constants sub-fetches", async () => {
    const seenHeaders: (Record<string, string> | undefined)[] = [];
    const headerFetch = (async (url: string, init?: RequestInit) => {
      seenHeaders.push(init?.headers as Record<string, string> | undefined);
      return new Response(String(url).includes("sensor-constants") ? constants : stations, {
        status: 200,
      });
    }) as unknown as typeof fetch;
    const feedWithHeaders = {
      ...feed,
      endpoints: {
        ...feed.endpoints,
        sites: {
          ...feed.endpoints["sites"]!,
          headers: { "Digitraffic-User": "OpenConditions/1.0" },
        },
      },
    };

    await updateFintrafficNativeBaselines(sql, feedWithHeaders, {
      fetch: headerFetch,
      now: () => new Date("2026-07-15T00:00:00Z"),
      batchCap: 50,
    });

    // One registry fetch + one sensor-constants fetch, both carrying the header.
    expect(seenHeaders).toHaveLength(2);
    for (const headers of seenHeaders) {
      expect(headers).toEqual({ "Digitraffic-User": "OpenConditions/1.0" });
    }
  }, 30_000);

  describe("station batch prioritization", () => {
    const priorityFeed = { ...feed, id: "fintraffic-tms-fi-priority" };

    // Registry order: 40001 (A), 40002 (B), 40003 (C), 40004 (D), 40005 (E).
    const REGISTRY_IDS = [40001, 40002, 40003, 40004, 40005];

    function priorityStationsGeoJson(): string {
      return JSON.stringify({
        type: "FeatureCollection",
        features: REGISTRY_IDS.map((id) => ({
          type: "Feature",
          id,
          properties: {},
          geometry: { type: "Point", coordinates: [24.9, 60.2] },
        })),
      });
    }

    /** Records the station id of every sensor-constants sub-fetch, in request order. */
    function trackingFetch(seen: string[]): typeof fetch {
      return (async (url: string) => {
        const s = String(url);
        if (s.includes("sensor-constants")) {
          const stationId = s.split("/").at(-2)!;
          seen.push(stationId);
          return new Response(constants, { status: 200 });
        }
        return new Response(priorityStationsGeoJson(), { status: 200 });
      }) as unknown as typeof fetch;
    }

    it("processes uncovered stations first, then oldest-baseline stations, over the raw registry slice", async () => {
      // 40001 (A) already has an old native baseline; 40003 (C) has a newer
      // one. 40002/40004/40005 (B/D/E) have none and must win priority.
      await sql`
        INSERT INTO conditions.sensor_baseline
          (subject_key, source, dow_bucket, tod_bucket, free_flow_kph, method, sample_count, computed_at)
        VALUES
          ('feature:oc:feature:fintraffic-tms-fi-priority:40001-1', ${priorityFeed.id}, -1, -1, 100, 'native', 0, '2020-01-01T00:00:00Z'),
          ('feature:oc:feature:fintraffic-tms-fi-priority:40003-1', ${priorityFeed.id}, -1, -1, 100, 'native', 0, '2025-01-01T00:00:00Z')`;

      const seen: string[] = [];
      await updateFintrafficNativeBaselines(sql, priorityFeed, {
        fetch: trackingFetch(seen),
        now: () => new Date("2026-07-15T00:00:00Z"),
        batchCap: 3,
      });

      expect(seen).toEqual(["40002", "40004", "40005"]);
    }, 30_000);

    it("falls back to the raw registry-order slice when the priority query fails", async () => {
      let selectAttempts = 0;
      const throwingSql = new Proxy(sql, {
        apply(target, thisArg, args) {
          const strings = args[0] as TemplateStringsArray;
          if (strings[0]?.includes("SELECT subject_key")) {
            selectAttempts += 1;
            throw new Error("existing-rows query failed");
          }
          return Reflect.apply(target, thisArg, args);
        },
      }) as typeof sql;

      const seen: string[] = [];
      const { updated } = await updateFintrafficNativeBaselines(throwingSql, priorityFeed, {
        fetch: trackingFetch(seen),
        now: () => new Date("2026-07-15T00:00:00Z"),
        batchCap: 3,
      });

      expect(selectAttempts).toBe(1);
      expect(seen).toEqual(["40001", "40002", "40003"]);
      expect(updated).toBeGreaterThan(0);
    }, 30_000);

    it("orders covered stations by oldest computed_at first once the batch exhausts uncovered stations", async () => {
      const coveredFeed = { ...feed, id: "fintraffic-tms-fi-priority-covered" };

      // Registry order: 50001 (A), 50002 (B), 50003 (C).
      const ids = [50001, 50002, 50003];
      const geo = JSON.stringify({
        type: "FeatureCollection",
        features: ids.map((id) => ({
          type: "Feature",
          id,
          properties: {},
          geometry: { type: "Point", coordinates: [24.9, 60.2] },
        })),
      });

      // 50001 (A) and 50002 (B) already have native baselines, B older than A;
      // 50003 (C) has none and wins priority as uncovered. batchCap covers the
      // whole registry, so the batch also reaches the two covered stations,
      // and must visit the older one (B) before the newer one (A).
      await sql`
        INSERT INTO conditions.sensor_baseline
          (subject_key, source, dow_bucket, tod_bucket, free_flow_kph, method, sample_count, computed_at)
        VALUES
          ('feature:oc:feature:fintraffic-tms-fi-priority-covered:50001-1', ${coveredFeed.id}, -1, -1, 100, 'native', 0, '2025-06-01T00:00:00Z'),
          ('feature:oc:feature:fintraffic-tms-fi-priority-covered:50002-1', ${coveredFeed.id}, -1, -1, 100, 'native', 0, '2020-01-01T00:00:00Z')`;

      const seen: string[] = [];
      const trackingFetch = (async (url: string) => {
        const s = String(url);
        if (s.includes("sensor-constants")) {
          const stationId = s.split("/").at(-2)!;
          seen.push(stationId);
          return new Response(constants, { status: 200 });
        }
        return new Response(geo, { status: 200 });
      }) as unknown as typeof fetch;

      await updateFintrafficNativeBaselines(sql, coveredFeed, {
        fetch: trackingFetch,
        now: () => new Date("2026-07-15T00:00:00Z"),
        batchCap: 3,
      });

      expect(seen).toEqual(["50003", "50002", "50001"]);
    }, 30_000);
  });
});
