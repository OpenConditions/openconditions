import { readFileSync, writeFileSync } from "node:fs";
import {
  ACTOR_WELL_KNOWN_PATH,
  FEDERATION_JSON,
  PEERS_WELL_KNOWN_PATH,
  RECORD_FILTER_KEYS,
  SubscriptionValidationError,
  validateSubscriptionShape,
} from "@openconditions/federation";
import type { FastifyInstance, HTTPMethods } from "fastify";
import type postgres from "postgres";
import { describe, expect, it } from "vitest";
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

/** Minimal no-op SQL stub sufficient to boot `build()` and inspect registered routes. */
function stubSql(): postgres.Sql {
  const query = async () => [];
  const fn = Object.assign(query, {
    unsafe: async () => [],
    begin: async <T>(cb: (tx: postgres.TransactionSql) => Promise<T>) =>
      cb(fn as unknown as postgres.TransactionSql),
  });
  return fn as unknown as postgres.Sql;
}

/** Extracts every registered `METHOD /path` from Fastify's route tree (excluding auto `HEAD`). */
function registeredRoutes(app: FastifyInstance): string[] {
  const tree = app.printRoutes({ commonPrefix: false });
  const stack: string[] = [];
  const routes: string[] = [];
  for (const line of tree.split("\n")) {
    const match = /^((?:│ {3}| {4})*)(?:├── |└── )(\S+?)(?: \(([^)]+)\))?$/.exec(line);
    if (match === null) continue;
    const depth = (match[1]?.length ?? 0) / 4;
    const segment = match[2] ?? "";
    stack.length = depth;
    stack[depth] = segment;
    const methods = match[3];
    if (methods === undefined) continue;
    const fullPath = stack.join("");
    for (const raw of methods.split(",")) {
      const method = raw.trim();
      if (method === "HEAD") continue;
      routes.push(`${method} ${fullPath}`);
    }
  }
  return routes;
}

function fastifyUrl(openApiPath: string): string {
  return openApiPath.replace(/\{(\w+)\}/g, ":$1");
}

interface OperationDoc {
  operationId: string;
  summary: string;
  parameters?: { name: string; in: string; required: boolean; schema: Record<string, unknown> }[];
  requestBody?: {
    required: boolean;
    content: Record<string, { schema: Record<string, unknown> }>;
  };
  security: Record<string, string[]>[];
  responses: Record<string, { description: string; content?: Record<string, unknown> }>;
}

function getOperation(
  doc: ReturnType<typeof openApiDocument>,
  method: string,
  path: string,
): OperationDoc {
  const pathItem = doc.paths[path] as Record<string, OperationDoc> | undefined;
  const op = pathItem?.[method.toLowerCase()];
  if (op === undefined) throw new Error(`missing operation ${method} ${path}`);
  return op;
}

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
      expect(registered).toHaveLength(15);
    } finally {
      await app.close();
    }
  });

  it("registers a strict subset of documented routes when federation is disabled", async () => {
    const app = await build({
      sql: stubSql(),
      env: {},
      logger: false,
      now: () => "2026-01-01T00:00:00.000Z",
    });
    try {
      await app.ready();
      const disabled = [...new Set(registeredRoutes(app))];
      const documented = new Set(FEDERATION_ROUTES.map((r) => `${r.method} ${fastifyUrl(r.path)}`));
      expect(disabled.length).toBeGreaterThan(0);
      expect(disabled.length).toBeLessThan(documented.size);
      for (const route of disabled) {
        expect(documented.has(route), `disabled route ${route} missing from OpenAPI`).toBe(true);
      }
      expect(disabled).toContain("GET /status");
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
      ["GET", "/peer/backfill"],
      ["POST", "/peer/inbox"],
      ["POST", "/peer/subscriptions"],
      ["GET", "/peer/subscriptions"],
      ["GET", "/peer/subscriptions/{id}"],
      ["PATCH", "/peer/subscriptions/{id}"],
      ["DELETE", "/peer/subscriptions/{id}"],
      ["GET", "/peer/stream"],
      ["GET", "/peer/state"],
      ["POST", "/peer/records"],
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

    const backfill = getOperation(doc, "GET", "/peer/backfill");
    expect(backfill.parameters?.map((p) => p.name)).toEqual([
      "after",
      "limit",
      ...RECORD_FILTER_KEYS,
    ]);
    expect(Object.keys(backfill.responses["200"]!.content!)).toEqual([FEDERATION_JSON]);

    const stream = getOperation(doc, "GET", "/peer/stream");
    expect(stream.parameters?.map((p) => `${p.in}:${p.name}`)).toEqual([
      "query:subscriptionId",
      "query:after",
      "header:Last-Event-ID",
    ]);
    expect(stream.parameters?.filter((p) => p.required).map((p) => p.name)).toEqual([
      "subscriptionId",
    ]);
    expect(Object.keys(stream.responses["200"]!.content!)).toEqual(["text/event-stream"]);

    const state = getOperation(doc, "GET", "/peer/state");
    expect(state.parameters?.map((p) => p.name)).toEqual([
      "class",
      "after",
      "limit",
      ...RECORD_FILTER_KEYS,
    ]);
    expect(state.parameters?.filter((p) => p.required).map((p) => p.name)).toEqual(["class"]);
    expect(Object.keys(state.responses["200"]!.content!)).toEqual([FEDERATION_JSON]);

    const records = getOperation(doc, "POST", "/peer/records");
    expect(records.requestBody?.required).toBe(true);
    expect(Object.keys(records.requestBody!.content)).toEqual([FEDERATION_JSON]);
    expect(Object.keys(records.responses["200"]!.content!)).toEqual([FEDERATION_JSON]);

    const inbox = getOperation(doc, "POST", "/peer/inbox");
    expect(Object.keys(inbox.requestBody!.content)).toEqual([FEDERATION_JSON]);
    expect(inbox.responses["503"]).toBeDefined();

    const createSub = getOperation(doc, "POST", "/peer/subscriptions");
    expect(createSub.responses["201"]).toBeDefined();
    expect(createSub.responses["404"]).toBeDefined();
    expect(createSub.responses["409"]).toBeDefined();
    expect(createSub.responses["422"]).toBeDefined();

    const deleteSub = getOperation(doc, "DELETE", "/peer/subscriptions/{id}");
    expect(deleteSub.parameters?.map((p) => `${p.in}:${p.name}`)).toEqual(["path:id"]);
    expect(deleteSub.responses["204"]).toBeDefined();
    expect(deleteSub.responses["204"]!.content).toBeUndefined();
  });

  it("matches runtime subscription filter validation rules on maxAgeSec, non-empty arrays, bbox and observations", () => {
    const doc = openApiDocument();
    const createSub = getOperation(doc, "POST", "/peer/subscriptions");
    const bodySchema = createSub.requestBody?.content[FEDERATION_JSON]?.schema as {
      properties: {
        filter: {
          additionalProperties: boolean;
          properties: Record<string, Record<string, unknown>>;
          allOf: Array<Record<string, unknown>>;
        };
      };
    };
    const filterSchema = bodySchema.properties.filter;

    expect(filterSchema.additionalProperties).toBe(false);

    // maxAgeSec: finite number strictly greater than 0 (rejects 0, accepts 0.5).
    expect(filterSchema.properties["maxAgeSec"]).toMatchObject({
      type: "number",
      exclusiveMinimum: 0,
    });
    expect(filterSchema.properties["maxAgeSec"]?.["minimum"]).toBeUndefined();

    expect(() =>
      validateSubscriptionShape({
        filter: { maxAgeSec: 0 },
        deliveryMode: "pull",
        inboxUrl: null,
        priorityOnly: true,
      }),
    ).toThrow(SubscriptionValidationError);
    expect(() =>
      validateSubscriptionShape({
        filter: { maxAgeSec: 0.5 },
        deliveryMode: "pull",
        inboxUrl: null,
        priorityOnly: true,
      }),
    ).not.toThrow();

    // All allow-list arrays require at least 1 item (and non-blank strings for open lists).
    for (const field of ["classes", "kinds", "domains", "properties", "privacyClasses"] as const) {
      expect(filterSchema.properties[field], `filter.${field}`).toMatchObject({
        type: "array",
        minItems: 1,
      });
      expect(
        () =>
          validateSubscriptionShape({
            filter: { [field]: [] },
            deliveryMode: "pull",
            inboxUrl: null,
            priorityOnly: true,
          }),
        `empty ${field} rejected at runtime`,
      ).toThrow(SubscriptionValidationError);
    }

    // Blank strings are rejected in open allow-lists.
    expect(() =>
      validateSubscriptionShape({
        filter: { properties: ["   "] },
        deliveryMode: "pull",
        inboxUrl: null,
        priorityOnly: true,
      }),
    ).toThrow(SubscriptionValidationError);

    // Observations require explicit `properties`.
    expect(filterSchema.allOf[0]).toEqual({
      anyOf: [
        {
          not: {
            type: "object",
            required: ["classes"],
            properties: {
              classes: {
                type: "array",
                contains: { const: "observation" },
              },
            },
          },
        },
        {
          required: ["properties"],
        },
      ],
    });
    expect(() =>
      validateSubscriptionShape({
        filter: { classes: ["observation"] },
        deliveryMode: "pull",
        inboxUrl: null,
        priorityOnly: true,
      }),
    ).toThrow(SubscriptionValidationError);
    expect(() =>
      validateSubscriptionShape({
        filter: { classes: ["observation"], properties: ["traffic.flow"] },
        deliveryMode: "pull",
        inboxUrl: null,
        priorityOnly: true,
      }),
    ).not.toThrow();

    // bbox enforces WGS84 longitude [-180, 180] and latitude [-90, 90] bounds.
    expect(filterSchema.properties["bbox"]).toMatchObject({
      type: "array",
      prefixItems: [
        { type: "number", minimum: -180, maximum: 180 },
        { type: "number", minimum: -90, maximum: 90 },
        { type: "number", minimum: -180, maximum: 180 },
        { type: "number", minimum: -90, maximum: 90 },
      ],
      items: false,
      minItems: 4,
      maxItems: 4,
    });
    expect(() =>
      validateSubscriptionShape({
        filter: { bbox: [-181, 0, 10, 10] },
        deliveryMode: "pull",
        inboxUrl: null,
        priorityOnly: true,
      }),
    ).toThrow(SubscriptionValidationError);
    expect(() =>
      validateSubscriptionShape({
        filter: { bbox: [4, 51, 6, 53] },
        deliveryMode: "pull",
        inboxUrl: null,
        priorityOnly: true,
      }),
    ).not.toThrow();

    // PATCH subscription schema carries conditional constraints matching runtime when
    // deliveryMode is supplied alongside filter or inboxUrl.
    const patchSub = getOperation(doc, "PATCH", "/peer/subscriptions/{id}");
    const patchSchema = patchSub.requestBody?.content[FEDERATION_JSON]?.schema as {
      allOf?: Array<Record<string, unknown>>;
    };
    expect(patchSchema.allOf).toHaveLength(2);

    expect(() =>
      validateSubscriptionShape({
        filter: {},
        deliveryMode: "sse",
        inboxUrl: null,
        priorityOnly: true,
      }),
    ).toThrow(SubscriptionValidationError);
    expect(() =>
      validateSubscriptionShape({
        filter: { maxAgeSec: 1 },
        deliveryMode: "webhook",
        inboxUrl: null,
        priorityOnly: true,
      }),
    ).toThrow(SubscriptionValidationError);
  });

  it("returns 404 for every federation route when disabled and documents 404 on each", async () => {
    const doc = openApiDocument();
    const app = await build({
      sql: stubSql(),
      env: {},
      logger: false,
      now: () => "2026-01-01T00:00:00.000Z",
    });

    try {
      const statusRes = await app.inject({ method: "GET", url: "/status" });
      expect(statusRes.statusCode).toBe(200);
      expect(statusRes.json()).toMatchObject({ federation: false });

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
  });

  it("describes beyondWindow and conditional archive inclusion accurately on outbox and backfill", () => {
    const doc = openApiDocument();
    for (const path of ["/peer/outbox", "/peer/backfill"]) {
      const op = getOperation(doc, "GET", path);
      expect(op.summary, path).toContain("beyondWindow: true");
      expect(op.summary, path).toContain("if a complete archive has been built");
      expect(op.summary, path).not.toContain("redirect");
    }
  });
});
