import type { IntegrationManifest } from "@openmapx/extension-contracts/integration";
import {
  createMockIntegrationContext,
  fakeHttpClient,
  httpStatus,
} from "@openmapx/integration-sdk/testing";
import { assert, describe, expect, test, vi } from "vitest";
import manifest from "../manifest.json" with { type: "json" };
import { createOpenConditionsClient } from "../src/backend/client.js";
import { setup } from "../src/backend/index.js";
import sourcesAnswer from "./fixtures/sources.json" with { type: "json" };
import { expectProviders, nth } from "./support.js";

const SERVICE = { url: "http://oc.test:4100/" };
const INGEST_URL = "http://openmapx-openconditions-ingest:4100";
const OPERATOR_TOKEN = "o".repeat(64);

test.each([null, OPERATOR_TOKEN])(
  "reads stored data even if a provider requests acquisition (case %#)",
  async (token) => {
    const http = fakeHttpClient(({ method }) => (method === "getResponse" ? httpStatus(404) : {}));
    const client = createOpenConditionsClient(SERVICE, token, http);
    assert.isNotNull(client);
    const params = { acquisition: "interactive", acquireSource: "private", source: "visible" };
    for (const path of ["/features", "/observations/latest", "/offers"]) {
      await client.get(path, params);
    }
    await client.getOptional("/features/oc%3Afeature%3Atest", params);
    for (const call of http.calls) {
      expect(call.options?.params).toEqual({ acquisition: "stored", source: "visible" });
    }
    for (const path of ["/situations", "/segments/conditions.json", "/observations/grid"]) {
      await client.get(path, { source: "visible" });
      expect(http.calls.at(-1)?.options?.params).toEqual({ source: "visible" });
    }
  },
);

describe("setup", () => {
  test("reports unconfigured without polling when neither endpoint is available", async () => {
    const get = vi.fn(async () => OPERATOR_TOKEN);
    const http = fakeHttpClient();
    const ctx = createMockIntegrationContext({ id: "openconditions", http, secrets: { get } });
    await expect(setup(ctx)).resolves.toBeUndefined();
    expect(get).not.toHaveBeenCalled();
    expectProviders(ctx.registered, "bare");
    expect(ctx.registered.dataSourceLists).toEqual([]);
    expect(await nth(ctx.registered.healthChecks, 0)()).toMatchObject({
      status: "unconfigured",
      error: expect.stringContaining("openconditions-ingest"),
    });
    expect(http.calls).toEqual([]);
  });

  test.each([
    "http://example.org",
    "http://10.2.3.4:4100",
    "https://user:password@example.org",
    "https://user@example.org/path",
    "https://@example.org",
    "https://example.org?token=secret",
    "https://example.org/#path",
    "https:///path",
    "https://",
    "not a URL",
  ])("rejects %s without falling back to local ingest", async (remoteEndpoint) => {
    const pattern = manifest.configSchema.properties.remoteEndpoint.oneOf.find(
      (rule) => rule.pattern,
    )?.pattern;
    assert.isDefined(pattern);
    expect(remoteEndpoint).not.toMatch(new RegExp(pattern));
    const http = fakeHttpClient();
    const ctx = createMockIntegrationContext({
      id: "openconditions",
      http,
      config: { remoteEndpoint },
      requiredServices: { "openconditions-ingest": INGEST_URL },
    });
    await setup(ctx);
    expect(http.calls).toEqual([]);
    expect(ctx.registered.roadConditions).toEqual([]);
    expect(await nth(ctx.registered.healthChecks, 0)()).toMatchObject({
      status: "unconfigured",
      error: expect.stringContaining("HTTPS"),
    });
  });

  test.each([
    { local: false, base: "https://conditions.example.org/api" },
    { local: true, base: "https://conditions.example.org/api" },
    { local: true, base: "https://10.2.3.4:8443/api" },
    { local: false, base: "https://conditions.internal:8443/api" },
  ])(
    "leaves authentication to the host and reads public data from $base with local ingest = $local",
    async ({ local, base }) => {
      const get = vi.fn(async () => OPERATOR_TOKEN);
      const source = sourcesAnswer.sources.find((s) => s.id === "nl-ndw-events");
      assert.isDefined(source);
      const event = {
        id: "oc:situation:nl-ndw-events:test",
        class: "situation",
        kind: "closure",
        type: "closure",
        location: { geometry: { type: "Point", coordinates: [4.5, 51.5] } },
        provenance: {
          origin: "feed",
          sourceId: source.id,
          attribution: { provider: source.name, licensing: source.licensing },
        },
      };
      const http = fakeHttpClient(({ url }) => {
        // Even a remote server returning an operator catalogue cannot enable restricted sources.
        if (url === `${base}/sources`)
          return local ? sourcesAnswer : { ...sourcesAnswer, scope: "public" };
        if (url === `${base}/status`) return { status: "ok" };
        if (url === `${base}/situations`) return { records: [event], next: null };
        if (url === `${base}/segments/conditions.json`)
          return { schema_version: 2, complete: true, conditions: [] };
        return httpStatus(404);
      });
      const ctx = createMockIntegrationContext({
        id: "openconditions",
        http,
        secrets: { get },
        manifest: manifest as unknown as IntegrationManifest,
        config: { remoteEndpoint: `${base}/` },
        requiredServices: local ? { "openconditions-ingest": INGEST_URL } : {},
      });
      await setup(ctx);
      expect(await nth(ctx.registered.healthChecks, 0)()).toMatchObject({ status: "up" });
      expect(ctx.registered.dataSourceLists[0]?.map((source) => source.sourceId)).toEqual([
        "nl-ndw-events",
      ]);
      const road = nth(ctx.registered.roadConditions, 0);
      assert.isDefined(road.getRoutingEvents);
      assert.isDefined(road.getBindings);
      expect(await road.getRoutingEvents([4, 51, 5, 52])).toMatchObject({
        complete: true,
        events: [{ id: event.id, source: source.id }],
      });
      expect(await road.getBindings("oc:situation:test")).toBeNull();
      expect(http.calls.map((call) => call.url)).toEqual([
        `${base}/sources`,
        `${base}/status`,
        `${base}/situations`,
        `${base}/segments/conditions.json`,
        `${base}/situations/oc%3Asituation%3Atest`,
      ]);
      expect(get).not.toHaveBeenCalled();
      for (const call of http.calls) expect(call.options?.headers).toEqual({});
    },
  );

  test("reads the ingest service the registry resolved, with the operator token", async () => {
    const http = fakeHttpClient({ "/sources": sourcesAnswer });
    const ctx = createMockIntegrationContext({
      id: "openconditions",
      http,
      requiredServices: { "openconditions-ingest": INGEST_URL },
      config: { remoteEndpoint: "" },
      secrets: { get: async (key) => (key === "operatorToken" ? OPERATOR_TOKEN : null) },
    });
    await setup(ctx);
    expect(nth(http.calls, 0).url).toBe(`${INGEST_URL}/sources`);
    expect(nth(http.calls, 0).options?.headers).toEqual({
      Authorization: `Bearer ${OPERATOR_TOKEN}`,
    });
    expectProviders(ctx.registered, "configured");
  });

  test("reads in public scope without an operator token", async () => {
    const http = fakeHttpClient({ "/sources": sourcesAnswer });
    const ctx = createMockIntegrationContext({
      id: "openconditions",
      http,
      requiredServices: { "openconditions-ingest": INGEST_URL },
    });
    await setup(ctx);
    expect(nth(http.calls, 0).url).toBe(`${INGEST_URL}/sources`);
    expect(nth(http.calls, 0).options?.headers).toEqual({});
  });

  test("registers a custom health check probing /status on the resolved ingest service", async () => {
    let statusResponse: unknown = { status: "ok", service: "openconditions-ingest" };
    let resolveSources: ((value: unknown) => void) | undefined;
    let sourcesRequested: (() => void) | undefined;
    const sourcesStarted = new Promise<void>((resolve) => {
      sourcesRequested = resolve;
    });
    const http = fakeHttpClient((req) => {
      if (req.url === `${INGEST_URL}/sources`) {
        sourcesRequested?.();
        return new Promise((resolve) => {
          resolveSources = resolve;
        });
      }
      if (req.url === `${INGEST_URL}/status`) {
        if (statusResponse instanceof Error) throw statusResponse;
        return statusResponse;
      }
      return undefined;
    });
    const ctx = createMockIntegrationContext({
      id: "openconditions",
      http,
      requiredServices: { "openconditions-ingest": INGEST_URL },
      secrets: { get: async (key) => (key === "operatorToken" ? OPERATOR_TOKEN : null) },
    });
    const pendingSetup = setup(ctx);
    await sourcesStarted;

    expect(ctx.registered.healthChecks).toHaveLength(1);
    expect(ctx.registered.roadConditions).toHaveLength(0);

    resolveSources?.(sourcesAnswer);
    await pendingSetup;

    expect(ctx.registered.healthChecks).toHaveLength(1);
    const [check] = ctx.registered.healthChecks;
    assert.isDefined(check);

    await expect(check()).resolves.toMatchObject({
      status: "up",
      responseTime: expect.any(Number),
    });
    expect(http.calls.at(-1)?.url).toBe(`${INGEST_URL}/status`);
    expect(http.calls.at(-1)?.options).toMatchObject({
      headers: { Authorization: `Bearer ${OPERATOR_TOKEN}` },
      timeoutMs: 5_000,
    });

    statusResponse = { status: "ok", recovery: "held", restricted: 22 };
    await expect(check()).resolves.toMatchObject({
      status: "down",
      error: expect.stringMatching(/recovery/i),
    });
    statusResponse = { status: "ok", importers: "halted" };
    await expect(check()).resolves.toMatchObject({
      status: "down",
      error: expect.stringMatching(/importers.*halted/i),
    });
    statusResponse = {};
    await expect(check()).resolves.toMatchObject({ status: "down" });
    statusResponse = { status: "ok", restricted: 22 };
    await expect(check()).resolves.toMatchObject({ status: "up" });

    statusResponse = httpStatus(503);
    await expect(check()).resolves.toMatchObject({
      status: "down",
      responseTime: expect.any(Number),
      error: expect.stringMatching(/503/),
    });

    statusResponse = new Error("connect ECONNREFUSED");
    await expect(check()).resolves.toMatchObject({
      status: "down",
      responseTime: expect.any(Number),
      error: expect.stringMatching(/ECONNREFUSED/),
    });
  });
});

describe("createOpenConditionsClient", () => {
  test("no resolved service, no client", () => {
    expect(createOpenConditionsClient(null, "s3cret", fakeHttpClient())).toBeNull();
    expect(createOpenConditionsClient({ url: "   " }, null, fakeHttpClient())).toBeNull();
  });

  test("the client sends the operator token as a bearer header", async () => {
    const http = fakeHttpClient({ "/situations": { records: [], next: null } });
    const client = createOpenConditionsClient(SERVICE, " s3cret ", http);
    assert.exists(client);
    await client.get("/situations", { bbox: "1,2,3,4", limit: 10, kind: undefined });
    expect(http.calls).toHaveLength(1);
    expect(http.calls[0]?.url).toBe("http://oc.test:4100/situations");
    expect(http.calls[0]?.options).toMatchObject({
      params: { bbox: "1,2,3,4", limit: 10 },
      headers: { Authorization: "Bearer s3cret" },
    });
  });

  test("the client sends no Authorization header without a token", async () => {
    const http = fakeHttpClient({ "/feeds/status": {} });
    const client = createOpenConditionsClient(SERVICE, "", http);
    assert.exists(client);
    await client.get("/feeds/status");
    const [call] = http.calls;
    assert.isDefined(call);
    const headers = (call.options?.headers ?? {}) as Record<string, string>;
    expect(Object.keys(headers).map((k) => k.toLowerCase())).not.toContain("authorization");
  });

  test("the client passes its timeout and response cap and never asks for a shared cache", async () => {
    const http = fakeHttpClient({ "/segments/conditions.json": {} });
    const client = createOpenConditionsClient(SERVICE, null, http);
    assert.exists(client);
    await client.get("/segments/conditions.json", undefined, {
      timeoutMs: 2000,
      maxResponseBytes: 1024,
    });
    const [call] = http.calls;
    assert.isDefined(call);
    expect(call.options).toMatchObject({ timeoutMs: 2000, maxResponseBytes: 1024 });
    expect(call.options?.cache).toBeUndefined();
  });

  test("an optional read is null on 404 and fails on any other error status", async () => {
    const http = fakeHttpClient((req) =>
      req.url.endsWith("/features/missing")
        ? { status: 404, headers: {}, body: { error: "no such feature" } }
        : req.url.endsWith("/features/broken")
          ? { status: 500, headers: {}, body: { error: "boom" } }
          : { status: 200, headers: {}, body: { record: { id: "x" } } },
    );
    const client = createOpenConditionsClient(SERVICE, "s3cret", http);
    assert.exists(client);

    expect(await client.getOptional("/features/missing")).toBeNull();
    await expect(client.getOptional("/features/broken")).rejects.toThrow(/500/);
    expect(await client.getOptional("/features/x", { expand: "latest" })).toEqual({
      record: { id: "x" },
    });
    const third = http.calls[2];
    assert.isDefined(third);
    expect(third.options).toMatchObject({
      params: { expand: "latest" },
      headers: { Authorization: "Bearer s3cret" },
      contentTypes: ["application/json"],
    });
    expect(third.options?.cache).toBeUndefined();
  });
});
