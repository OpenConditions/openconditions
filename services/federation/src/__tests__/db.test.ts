import { describe, expect, it } from "vitest";
import {
  FEDERATION_POOL_DEFAULTS,
  federationLockPoolOptions,
  federationPoolOptions,
  pagesAtOnce,
  pullPools,
} from "../db.js";

describe("federation database pool budget", () => {
  it("sizes federation to 5 connections by default (4 API/pull + 1 process lock)", () => {
    const api = federationPoolOptions({});
    const lock = federationLockPoolOptions();
    expect(api.max).toBe(FEDERATION_POOL_DEFAULTS.api);
    expect(lock.max).toBe(FEDERATION_POOL_DEFAULTS.lock);
    expect((api.max ?? 0) + (lock.max ?? 0)).toBe(5);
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

it("makes two pages fewer at a time than it has connections to make them on", () => {
  const options = federationPoolOptions({});
  expect(pagesAtOnce(options)).toBe(2);
  expect(pagesAtOnce(pullPools(options).api)).toBe(1);
  expect(pagesAtOnce(federationPoolOptions({ OPENCONDITIONS_DB_POOL_MAX: "10" }))).toBe(8);
  expect(pagesAtOnce(federationPoolOptions({ OPENCONDITIONS_DB_POOL_MAX: "1" }))).toBe(1);
});

it("reserves a control connection within the configured maximum", () => {
  const { api, control } = pullPools(federationPoolOptions({}));
  expect(api.max + control.max).toBe(FEDERATION_POOL_DEFAULTS.api);
  expect(control.connection).toMatchObject({ statement_timeout: 2000, lock_timeout: 500 });
  expect(() => pullPools(federationPoolOptions({ OPENCONDITIONS_DB_POOL_MAX: "1" }))).toThrow(
    /at least 2/,
  );
});
