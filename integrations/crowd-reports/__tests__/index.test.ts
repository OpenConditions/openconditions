import type { HttpClient, Logger } from "@openmapx/integration-sdk";
import {
  createFencedMemoryCache,
  createMockIntegrationContext,
  createNoopLogger,
  type FakeHttpClient,
  fakeHttpClient,
  httpStatus,
  type MockContextOverrides,
  routeRequest,
} from "@openmapx/integration-sdk/testing";
import { assert, describe, expect, it, vi } from "vitest";
import manifest from "../manifest.json" with { type: "json" };
import { setup } from "../src/backend/index.js";
import { RELAY_TOKEN_MIN_LENGTH } from "../src/backend/relay.js";

interface Captured {
  status: number;
  body: unknown;
  headers: Record<string, string>;
}

const CONTRIBUTIONS_URL = "http://openmapx-openconditions-contributions-api:4200";
const CONTRIBUTIONS = { "openconditions-contributions-api": CONTRIBUTIONS_URL };

/** A reply double capturing status/send/header for a registered route handler. */
function fakeReply(): { reply: unknown; captured: Captured } {
  const captured: Captured = { status: 200, body: undefined, headers: {} };
  const reply = {
    send: (data: unknown) => {
      captured.body = data;
    },
    status: (code: number) => {
      captured.status = code;
      return {
        send: (data: unknown) => {
          captured.body = data;
        },
      };
    },
    header: (name: string, value: string) => {
      captured.headers[name] = value;
    },
    type: () => {},
  };
  return { reply, captured };
}

/** The stored settings a test gives the integration, by key. */
function storedSecrets(values: Record<string, string>): MockContextOverrides["secrets"] {
  return { get: async (key) => values[key] ?? null };
}

async function routesOf(overrides: MockContextOverrides = {}) {
  const ctx = createMockIntegrationContext({
    id: "crowd-reports",
    requiredServices: CONTRIBUTIONS,
    ...overrides,
  });
  await setup(ctx);
  const byKey = new Map<string, (typeof ctx.registered.routes)[number]>();
  for (const r of ctx.registered.routes) byKey.set(`${r.method} ${r.path}`, r);
  return byKey;
}

/** Resolves a registered route's handler, failing loudly when the route is missing. */
async function handlerFor(key: string, http: HttpClient, overrides: MockContextOverrides = {}) {
  const route = (await routesOf({ http, ...overrides })).get(key);
  if (!route) throw new Error(`no route registered for ${key}`);
  return route.handler;
}

/** A host client whose every relay answers with this upstream status + JSON body. */
function upstream(status: number, body: unknown): FakeHttpClient {
  return fakeHttpClient(() => ({ status, headers: {}, body }));
}

describe("crowd-reports setup", () => {
  it("registers the five relay routes", async () => {
    const routes = await routesOf();
    expect([...routes.keys()].sort()).toEqual(
      [
        "GET /issuer-keys",
        "POST /enroll",
        "POST /reports",
        "POST /reports/:class/:id/:action",
        "POST /tokens",
      ].sort(),
    );
  });

  it("limits the write routes per client address in their own tiers", async () => {
    const routes = await routesOf();
    for (const key of ["POST /reports", "POST /reports/:class/:id/:action", "POST /tokens"])
      expect(routes.get(key)?.options).toEqual({ rateLimitTier: "contribution" });
    expect(routes.get("POST /enroll")?.options).toEqual({ rateLimitTier: "enrollment" });
    expect(routes.get("GET /issuer-keys")?.options?.rateLimitTier).toBeUndefined();
  });

  it("refuses to start with a relay token shorter than 32 characters", async () => {
    await expect(routesOf({ secrets: storedSecrets({ relayToken: "short" }) })).rejects.toThrow(
      "at least 32 characters",
    );
  });

  it("declares the relay token setting as a secret with the length setup enforces", () => {
    expect(manifest.configSchema.properties.relayToken).toMatchObject({
      type: "string",
      minLength: RELAY_TOKEN_MIN_LENGTH,
      "x-openmapx-secret": true,
    });
  });

  it("registers a custom health check probing /status on the resolved contributions service", async () => {
    let statusResponse: unknown = { status: "ok", service: "openconditions-contributions-api" };
    const http = fakeHttpClient((req) => {
      if (req.url === `${CONTRIBUTIONS_URL}/status`) {
        if (statusResponse instanceof Error) throw statusResponse;
        return statusResponse;
      }
      return undefined;
    });
    const ctx = createMockIntegrationContext({
      id: "crowd-reports",
      http,
      requiredServices: CONTRIBUTIONS,
    });
    await setup(ctx);

    expect(ctx.registered.healthChecks).toHaveLength(1);
    const [check] = ctx.registered.healthChecks;
    assert.isDefined(check);

    await expect(check()).resolves.toMatchObject({
      status: "up",
      responseTime: expect.any(Number),
    });
    expect(http.calls.at(-1)?.url).toBe(`${CONTRIBUTIONS_URL}/status`);
    expect(http.calls.at(-1)?.options).toMatchObject({
      headers: { Accept: "application/json" },
      timeoutMs: 5_000,
      maxBytes: 16 * 1024,
      contentTypes: ["application/json"],
      redirect: "error",
    });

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

  it("reports health down without calling HTTP while the contributions service is unresolved", async () => {
    const http = fakeHttpClient(() => ({ status: "ok" }));
    const ctx = createMockIntegrationContext({
      id: "crowd-reports",
      http,
      requiredServices: {},
    });
    await setup(ctx);

    expect(ctx.registered.healthChecks).toHaveLength(1);
    const [check] = ctx.registered.healthChecks;
    assert.isDefined(check);

    await expect(check()).resolves.toMatchObject({
      status: "down",
      responseTime: expect.any(Number),
      error: "contributions service unavailable",
    });
    expect(http.calls).toHaveLength(0);
  });

  it("sends the relay token on every relayed request", async () => {
    const token = "t".repeat(32);
    const http = upstream(200, { ok: true });
    const secrets = storedSecrets({ relayToken: token });
    for (const key of ["POST /enroll", "POST /reports", "GET /issuer-keys"]) {
      const { reply } = fakeReply();
      await (await handlerFor(key, http, { secrets }))(
        routeRequest({ query: {}, body: {} }),
        reply as never,
      );
    }
    expect(http.calls).toHaveLength(3);
    for (const call of http.calls)
      expect(call.options?.headers).toMatchObject({ Authorization: `Bearer ${token}` });
  });

  it("relays without a token after one warning when none is stored", async () => {
    const warn = vi.fn();
    const log: Logger = { ...createNoopLogger(), warn };
    const http = upstream(201, { id: "r1" });
    const handler = await handlerFor("POST /reports", http, { log });
    const { reply, captured } = fakeReply();

    await handler(routeRequest({ query: {}, body: {} }), reply as never);
    await handler(routeRequest({ query: {}, body: {} }), reply as never);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(http.calls).toHaveLength(2);
    for (const call of http.calls)
      expect(call.options?.headers).toEqual({ Accept: "application/json" });
    expect(captured.status).toBe(201);
  });

  it("answers 502 while the contributions service is not resolved", async () => {
    const http = upstream(200, {});
    for (const key of ["POST /reports", "POST /enroll", "POST /tokens", "GET /issuer-keys"]) {
      const handler = await handlerFor(key, http, { requiredServices: {} });
      const { reply, captured } = fakeReply();
      await handler(routeRequest({ query: {}, body: {} }), reply as never);
      expect(captured.status).toBe(502);
      expect(captured.body).toEqual({ error: "contributions service unavailable" });
    }
    expect(http.calls).toHaveLength(0);
  });

  it("POST /reports forwards the signed body to the resolved contributions-api and passes status through", async () => {
    const http = upstream(201, { id: "r1" });
    const handler = await handlerFor("POST /reports", http);
    const { reply, captured } = fakeReply();

    await handler(
      routeRequest({ query: {}, body: { alg: "ES256", signature: "sig", claim: {} } }),
      reply as never,
    );

    expect(http.calls).toHaveLength(1);
    expect(http.calls[0]?.method).toBe("postResponse");
    expect(http.calls[0]?.url).toBe(`${CONTRIBUTIONS_URL}/contrib/reports`);
    expect(http.calls[0]?.body).toEqual({ alg: "ES256", signature: "sig", claim: {} });
    expect(captured.status).toBe(201);
    expect(captured.body).toEqual({ id: "r1" });
  });

  it.each([
    ["an unknown action", { class: "situation", id: "r1", action: "delete" }, {}],
    ["an unknown record class", { class: "report", id: "r1", action: "confirm" }, {}],
    ["a path-traversal class", { class: "..", id: "r1", action: "confirm" }, {}],
    ["a path-traversal id", { class: "situation", id: "..", action: "confirm" }, {}],
    [
      "a repeated component",
      { class: "feature", id: "f1", action: "confirm" },
      { component: ["a", "b"] },
    ],
    ["an empty component", { class: "feature", id: "f1", action: "confirm" }, { component: "" }],
  ])("POST /reports/:class/:id/:action rejects %s before relaying", async (_, params, query) => {
    const http = upstream(200, {});
    const handler = await handlerFor("POST /reports/:class/:id/:action", http);
    const { reply, captured } = fakeReply();

    await handler(routeRequest({ query, params, body: {} }), reply as never);

    expect(http.calls).toHaveLength(0);
    expect(captured.status).toBe(400);
  });

  it("refuses observation flags without forwarding the signed body", async () => {
    const http = upstream(200, {});
    const handler = await handlerFor("POST /reports/:class/:id/:action", http);
    const { reply, captured } = fakeReply();
    await handler(
      routeRequest({
        query: {},
        params: { class: "observation", id: "o1", action: "flag" },
        body: {},
      }),
      reply as never,
    );
    expect(captured.status).toBe(422);
    expect(captured.body).toMatchObject({ reason: "unsupported_record_class" });
    expect(http.calls).toHaveLength(0);
  });

  it("POST /reports/:class/:id/:action relays a valid confirm to the encoded path", async () => {
    const http = upstream(200, { record: { class: "situation", id: "s 1" } });
    const handler = await handlerFor("POST /reports/:class/:id/:action", http);
    const { reply, captured } = fakeReply();

    await handler(
      routeRequest({
        query: {},
        params: { class: "situation", id: "crowd:a b", action: "confirm" },
        body: { subClaim: {} },
      }),
      reply as never,
    );

    expect(http.calls[0]?.url).toMatch(/\/contrib\/reports\/situation\/crowd%3Aa%20b\/confirm$/);
    expect(captured.status).toBe(200);
    expect(captured.body).toEqual({ record: { class: "situation", id: "s 1" } });
  });

  it("POST /reports/:class/:id/:action passes a feature component through", async () => {
    const http = upstream(422, { reason: "unsupported_record_class" });
    const handler = await handlerFor("POST /reports/:class/:id/:action", http);
    const { reply, captured } = fakeReply();

    await handler(
      routeRequest({
        query: { component: "lane 1&x=y" },
        params: { class: "feature", id: "f1", action: "negate" },
        body: { subClaim: {} },
      }),
      reply as never,
    );

    expect(http.calls[0]?.url).toMatch(
      /\/contrib\/reports\/feature\/f1\/negate\?component=lane%201%26x%3Dy$/,
    );
    expect(captured.status).toBe(422);
    expect(captured.body).toEqual({ reason: "unsupported_record_class" });
  });

  it("GET /issuer-keys retries after a 503 and caches the next success", async () => {
    let calls = 0;
    const http = fakeHttpClient(() =>
      ++calls === 1
        ? { status: 503, headers: {}, body: { error: "down" } }
        : { status: 200, headers: {}, body: { keys: ["fresh"] } },
    );
    const handler = await handlerFor("GET /issuer-keys", http, {
      cache: createFencedMemoryCache(),
    });
    async function read() {
      const { reply, captured } = fakeReply();
      await handler(routeRequest({ query: {} }), reply as never);
      return captured;
    }
    expect(await read()).toMatchObject({ status: 503, headers: { "Cache-Control": "no-cache" } });
    expect(http.calls[0]?.method).toBe("getResponse");
    const fresh = await read();
    expect(fresh).toMatchObject({ status: 200, body: { keys: ["fresh"] } });
    expect(http.calls).toHaveLength(2);
    expect(await read()).toEqual(fresh);
    expect(http.calls).toHaveLength(2);
  });

  it("returns 502 when the contributions service is unreachable", async () => {
    const http = fakeHttpClient(() => {
      throw new Error("ECONNREFUSED");
    });
    const handler = await handlerFor("POST /enroll", http);
    const { reply, captured } = fakeReply();

    await handler(routeRequest({ query: {}, body: {} }), reply as never);
    expect(captured.status).toBe(502);
  });

  it("returns 502 rather than relaying an answer the host client refuses", async () => {
    const http = fakeHttpClient(() => {
      throw new Error("integration HTTP response has unexpected content type");
    });
    const handler = await handlerFor("POST /tokens", http);
    const { reply, captured } = fakeReply();

    await handler(routeRequest({ query: {}, body: {} }), reply as never);
    expect(captured.status).toBe(502);
    expect(captured.body).toEqual({ error: "contributions service unavailable" });
  });
});
