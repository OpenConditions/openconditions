import { describe, expect, it } from "vitest";
import { INGEST_POOL_DEFAULTS, ingestPoolOptions, resolveIngestPoolLimits } from "../db-pools.js";

describe("ingest database pool budget", () => {
  it("sizes primary pools to 10 connections by default", () => {
    const limits = resolveIngestPoolLimits({});
    expect(limits).toEqual({
      role: "primary",
      writer: 4,
      api: 3,
      maintenance: 2,
      claims: 1,
    });
    expect(limits.writer + limits.api + limits.maintenance + limits.claims).toBe(10);

    const options = ingestPoolOptions({});
    expect(options.writer.max).toBe(INGEST_POOL_DEFAULTS.primary.writer);
    expect(options.api?.max).toBe(INGEST_POOL_DEFAULTS.primary.api);
    expect(options.maintenance.max).toBe(INGEST_POOL_DEFAULTS.primary.maintenance);
    expect(options.claims.max).toBe(INGEST_POOL_DEFAULTS.primary.claims);
  });

  it("sizes feeds-role pools to 5 connections and omits the API pool", () => {
    const limits = resolveIngestPoolLimits({ OPENCONDITIONS_INGEST_ROLE: "feeds" });
    expect(limits).toEqual({
      role: "feeds",
      writer: 3,
      api: 0,
      maintenance: 1,
      claims: 1,
    });
    expect(limits.writer + limits.api + limits.maintenance + limits.claims).toBe(5);

    const options = ingestPoolOptions({ OPENCONDITIONS_INGEST_ROLE: "feeds" });
    expect(options.writer.max).toBe(INGEST_POOL_DEFAULTS.feeds.writer);
    expect(options.api).toBeUndefined();
    expect(options.maintenance.max).toBe(INGEST_POOL_DEFAULTS.feeds.maintenance);
    expect(options.claims.max).toBe(INGEST_POOL_DEFAULTS.feeds.claims);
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
      claims: 1,
    });

    const feeds = resolveIngestPoolLimits({
      OPENCONDITIONS_INGEST_ROLE: "feeds",
      OPENCONDITIONS_DB_WRITER_MAX: "6",
      OPENCONDITIONS_DB_API_MAX: "9",
      OPENCONDITIONS_DB_MAINTENANCE_MAX: "2",
    });
    expect(feeds).toEqual({
      role: "feeds",
      writer: 6,
      api: 0,
      maintenance: 2,
      claims: 1,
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
