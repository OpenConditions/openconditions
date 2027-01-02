import { describe, expect, it } from "vitest";
import { INGEST_POOL_DEFAULTS, ingestPoolOptions, resolveIngestPoolLimits } from "../db-pools.js";

describe("ingest database pool budget", () => {
  it("sizes primary pools to 11 connections by default", () => {
    const limits = resolveIngestPoolLimits({});
    expect(limits).toEqual({
      role: "primary",
      writer: 4,
      api: 3,
      maintenance: 2,
      authority: 1,
      lease: 1,
    });
    expect(limits.writer + limits.api + limits.maintenance + limits.authority + limits.lease).toBe(
      11,
    );

    const options = ingestPoolOptions({});
    expect(options.writer.max).toBe(INGEST_POOL_DEFAULTS.primary.writer);
    expect(options.api?.max).toBe(INGEST_POOL_DEFAULTS.primary.api);
    expect(options.maintenance.max).toBe(INGEST_POOL_DEFAULTS.primary.maintenance);
    expect(options.lease.max).toBe(INGEST_POOL_DEFAULTS.primary.lease);
  });

  it("sizes heavy-role pools to 6 connections and omits the API pool", () => {
    const limits = resolveIngestPoolLimits({ OPENCONDITIONS_INGEST_ROLE: "heavy" });
    expect(limits).toEqual({
      role: "heavy",
      writer: 3,
      api: 0,
      maintenance: 1,
      authority: 1,
      lease: 1,
    });
    expect(limits.writer + limits.api + limits.maintenance + limits.authority + limits.lease).toBe(
      6,
    );

    const options = ingestPoolOptions({ OPENCONDITIONS_INGEST_ROLE: "heavy" });
    expect(options.writer.max).toBe(INGEST_POOL_DEFAULTS.heavy.writer);
    expect(options.api).toBeUndefined();
    expect(options.maintenance.max).toBe(INGEST_POOL_DEFAULTS.heavy.maintenance);
    expect(options.lease.max).toBe(INGEST_POOL_DEFAULTS.heavy.lease);
  });

  it("lets standalone deployments override writer, API and maintenance pool maxima", () => {
    const primary = resolveIngestPoolLimits({
      OPENCONDITIONS_DB_WRITER_MAX: "8",
      OPENCONDITIONS_DB_API_MAX: "10",
      OPENCONDITIONS_DB_MAINTENANCE_MAX: "3",
    });
    expect(primary).toEqual({
      role: "primary",
      writer: 8,
      api: 10,
      maintenance: 3,
      authority: 1,
      lease: 1,
    });

    const feeds = resolveIngestPoolLimits({
      OPENCONDITIONS_INGEST_ROLE: "heavy",
      OPENCONDITIONS_DB_WRITER_MAX: "6",
      OPENCONDITIONS_DB_API_MAX: "9",
      OPENCONDITIONS_DB_MAINTENANCE_MAX: "2",
    });
    expect(feeds).toEqual({
      role: "heavy",
      writer: 6,
      api: 0,
      maintenance: 2,
      authority: 1,
      lease: 1,
    });
  });

  it.each([
    ["OPENCONDITIONS_DB_WRITER_MAX", "0"],
    ["OPENCONDITIONS_DB_WRITER_MAX", "-2"],
    ["OPENCONDITIONS_DB_API_MAX", "abc"],
    ["OPENCONDITIONS_DB_MAINTENANCE_MAX", "1.5"],
  ])("rejects invalid %s=%s", (key, value) => {
    expect(() => resolveIngestPoolLimits({ [key]: value })).toThrow(new RegExp(key));
  });
});
