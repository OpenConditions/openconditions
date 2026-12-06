import { describe, expect, it } from "vitest";
import {
  FEDERATION_POOL_DEFAULTS,
  federationLockPoolOptions,
  federationPoolOptions,
} from "../db.js";

describe("federation database pool budget", () => {
  it("sizes federation to 3 connections by default (2 API/cron + 1 process lock)", () => {
    const api = federationPoolOptions({});
    const lock = federationLockPoolOptions();
    expect(api.max).toBe(FEDERATION_POOL_DEFAULTS.api);
    expect(lock.max).toBe(FEDERATION_POOL_DEFAULTS.lock);
    expect((api.max ?? 0) + (lock.max ?? 0)).toBe(3);
    expect(api.connection).toMatchObject({
      application_name: "openconditions-federation-api",
      statement_timeout: 30_000,
      lock_timeout: 10_000,
      idle_in_transaction_session_timeout: 60_000,
    });
    expect(lock.connection).toMatchObject({
      application_name: "openconditions-federation-lock",
    });
  });

  it("lets standalone deployments override OPENCONDITIONS_DB_POOL_MAX", () => {
    expect(federationPoolOptions({ OPENCONDITIONS_DB_POOL_MAX: "6" }).max).toBe(6);
  });

  it.each(["0", "-1", "five", "2.5"])("rejects invalid OPENCONDITIONS_DB_POOL_MAX=%s", (value) => {
    expect(() => federationPoolOptions({ OPENCONDITIONS_DB_POOL_MAX: value })).toThrow(
      /OPENCONDITIONS_DB_POOL_MAX/,
    );
  });
});
