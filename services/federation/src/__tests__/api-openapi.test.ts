import { readFileSync, writeFileSync } from "node:fs";
import {
  ACTOR_WELL_KNOWN_PATH,
  FEDERATION_JSON,
  PEERS_WELL_KNOWN_PATH,
  RECORD_FILTER_KEYS,
} from "@openconditions/federation";
import {
  fastifyUrl,
  getOperation,
  registeredRoutes,
  stubSql,
} from "@openconditions/test-database/openapi";
import type { HTTPMethods } from "fastify";
import type postgres from "postgres";
import { describe, expect, it, vi } from "vitest";
import { API_VERSION, FEDERATION_ROUTES, openApiDocument } from "../openapi.js";
import { build } from "../server.js";

const CHECKED_IN = new URL("../../openapi.json", import.meta.url);

const ACTOR_CONFIG = {
  instanceId: "oc-openapi-test",
  baseUrl: "https://conditions.example.org",
  operator: "OpenAPI Test Operator",
  jurisdiction: "NL",
  coverage: { iso3166: ["NL"] },
  license: "ODbL-1.0",
  trustTier: 1,
  capabilities: {
    convergenceBound: 300,
  },
};

const ENABLED_ENV: Record<string, string> = {
  OPENCONDITIONS_FEDERATION_ENABLED: "true",
  OPENCONDITIONS_SECRETS_KEY: "01".repeat(32),
  OPENCONDITIONS_INSTANCE_ID: ACTOR_CONFIG.instanceId,
  OPENCONDITIONS_FEDERATION_ACTOR: JSON.stringify(ACTOR_CONFIG),
};

describe("federation OpenAPI document", () => {
  it("matches the checked-in copy (UPDATE_OPENAPI=1 rewrites it, never under CI)", () => {
    const generated = `${JSON.stringify(openApiDocument(), null, 2)}\n`;
    if (process.env["UPDATE_OPENAPI"] === "1") {
      if (process.env["CI"]) throw new Error("UPDATE_OPENAPI is refused under CI");
      writeFileSync(CHECKED_IN, generated);
    }
    expect(JSON.parse(generated)).toEqual(JSON.parse(readFileSync(CHECKED_IN, "utf8")));
  });

  it("matches every route registered by enabled build() 1:1 with no undocumented or extra routes", async () => {
    const app = await build({
      sql: stubSql(),
      env: ENABLED_ENV,
      logger: false,
      now: () => "2026-01-01T00:00:00.000Z",
    });
    try {
      await app.ready();

      for (const route of FEDERATION_ROUTES) {
        const url = fastifyUrl(route.path);
        expect(
          app.hasRoute({ method: route.method as HTTPMethods, url }),
          `${route.method} ${route.path}`,
        ).toBe(true);
      }

      const registered = [...new Set(registeredRoutes(app))].sort();
      const documented = [
        ...new Set(FEDERATION_ROUTES.map((r) => `${r.method} ${fastifyUrl(r.path)}`)),
      ].sort();
      expect(registered).toEqual(documented);
      expect(registered).toHaveLength(11);
    } finally {
      await app.close();
    }
  });

  it("uses OpenAPI 3.1.0 with unique operationIds and RFC-9421 + mTLS security schemes", () => {
    const doc = openApiDocument();
    expect(doc.openapi).toBe("3.1.0");
    expect(doc.info.version).toBe(API_VERSION);
    expect(doc.components.securitySchemes).toMatchObject({
      httpSignature: { type: "apiKey", in: "header", name: "Signature" },
      peerMtls: { type: "mutualTLS" },
    });
    const opIds = FEDERATION_ROUTES.map((r) => r.operationId);
    expect(new Set(opIds).size).toBe(opIds.length);
  });

  it("separates public discovery, optional-auth outbox and required RFC-9421/mTLS peer routes", () => {
    const doc = openApiDocument();

    for (const path of [
      "/status",
      "/status/journal",
      ACTOR_WELL_KNOWN_PATH,
      PEERS_WELL_KNOWN_PATH,
    ]) {
      expect(getOperation(doc, "GET", path).security, `GET ${path}`).toEqual([{}]);
    }

    expect(getOperation(doc, "GET", "/peer/outbox").security).toEqual([
      {},
      { httpSignature: [] },
      { httpSignature: [], peerMtls: [] },
    ]);

    for (const [method, path] of [
      ["POST", "/peer/products"],
      ["POST", "/peer/grants"],
      ["POST", "/peer/checks"],
      ["POST", "/peer/controls"],
      ["POST", "/peer/current"],
      ["POST", "/peer/events"],
    ] as const) {
      const op = getOperation(doc, method, path);
      expect(op.security, `${method} ${path}`).toEqual([
        { httpSignature: [] },
        { httpSignature: [], peerMtls: [] },
      ]);
      expect(op.responses["401"], `${method} ${path} 401`).toBeDefined();
      expect(op.responses["403"], `${method} ${path} 403`).toBeDefined();
    }
  });

  it("documents query/path/header parameters, media types and status codes", () => {
    const doc = openApiDocument();

    const outbox = getOperation(doc, "GET", "/peer/outbox");
    const outboxQuery = outbox.parameters?.filter((p) => p.in === "query").map((p) => p.name) ?? [];
    expect(outboxQuery).toEqual(["after", "limit", ...RECORD_FILTER_KEYS]);
    expect(outbox.parameters?.find((p) => p.in === "header")?.name).toBe("If-None-Match");
    expect(Object.keys(outbox.responses["200"]!.content!)).toEqual([FEDERATION_JSON]);
    expect(outbox.responses["304"]).toBeDefined();
    expect(outbox.responses["429"]).toBeDefined();

    // A page is a signed answer of the contract, and so is the refusal of a grant.
    for (const [path, request, answer] of [
      ["/peer/current", "CurrentRequest", "CurrentPage"],
      ["/peer/events", "EventsRequest", "EventsPage"],
      ["/peer/controls", "ControlsRequest", "ControlsPage"],
    ] as const) {
      const op = getOperation(doc, "POST", path);
      expect(op.requestBody?.required, path).toBe(true);
      expect(op.requestBody!.content[FEDERATION_JSON]?.schema, path).toEqual({
        $ref: `#/components/schemas/${request}`,
      });
      expect(op.responses["200"]!.content![FEDERATION_JSON], path).toEqual({
        schema: { $ref: `#/components/schemas/${answer}` },
      });
      expect(op.responses["409"]!.content![FEDERATION_JSON], path).toEqual({
        schema: { $ref: "#/components/schemas/GrantRefusal" },
      });
      expect(op.responses["429"], path).toBeDefined();
      expect(doc.components.schemas, path).toHaveProperty(request);
      expect(doc.components.schemas, path).toHaveProperty(answer);
    }
  });

  it("serves the documented 404 on every route when disabled, without SQL", async () => {
    const doc = openApiDocument();
    const rejectSql = vi.fn(() => {
      throw new Error("disabled federation attempted database access");
    });
    const sql = Object.assign(rejectSql, { unsafe: rejectSql, begin: rejectSql });
    const app = await build({
      sql: sql as unknown as postgres.Sql,
      env: {},
      logger: false,
      now: () => "2026-01-01T00:00:00.000Z",
    });

    try {
      await app.ready();
      const disabled = [...new Set(registeredRoutes(app))];
      const documented = new Set(FEDERATION_ROUTES.map((r) => `${r.method} ${fastifyUrl(r.path)}`));
      expect(disabled).toHaveLength(documented.size);
      for (const route of disabled) {
        expect(documented.has(route), `disabled route ${route} missing from OpenAPI`).toBe(true);
      }
      expect(disabled).toContain("GET /status");

      const statusRes = await app.inject({ method: "GET", url: "/status" });
      expect(statusRes.statusCode).toBe(200);
      expect(statusRes.json()).toMatchObject({ status: "ok", federation: false });

      for (const route of FEDERATION_ROUTES) {
        if (route.path === "/status") continue;
        const url = route.path.replace(/\{(\w+)\}/g, "test-id");
        const res = await app.inject({
          method: route.method as HTTPMethods,
          url,
        });
        expect(res.statusCode, `disabled ${route.method} ${route.path}`).toBe(404);

        const op = getOperation(doc, route.method, route.path);
        expect(op.responses["404"], `OpenAPI 404 for ${route.method} ${route.path}`).toBeDefined();
      }
    } finally {
      await app.close();
    }
    expect(rejectSql).not.toHaveBeenCalled();
  });

  it("describes beyondWindow and conditional archive inclusion accurately on the outbox", () => {
    const doc = openApiDocument();
    const { summary } = getOperation(doc, "GET", "/peer/outbox");
    expect(summary).toContain("beyondWindow: true");
    expect(summary).toContain("if a complete archive has been built");
    expect(summary).not.toContain("redirect");
  });
});
