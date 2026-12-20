import { readFileSync, writeFileSync } from "node:fs";
import type { FastifyInstance, HTTPMethods } from "fastify";
import type postgres from "postgres";
import { describe, expect, it } from "vitest";
import { API_VERSION, CONTRIB_ROUTES, openApiDocument } from "../openapi.js";
import { build } from "../server.js";

const CHECKED_IN = new URL("../../openapi.json", import.meta.url);

const TEST_ENV: Record<string, string> = {
  OPENCONDITIONS_SECRETS_KEY: "01".repeat(32),
  OPENCONDITIONS_INSTANCE_ID: "oc-openapi-test",
  OPENCONDITIONS_GRANT_SECRET: "openapi-test-grant-secret",
  OPENCONDITIONS_REVIEWER_TOKEN: "openapi-test-reviewer-token",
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

describe("contributions-api OpenAPI document", () => {
  it("matches the checked-in copy (UPDATE_OPENAPI=1 rewrites it, never under CI)", () => {
    const generated = `${JSON.stringify(openApiDocument(), null, 2)}\n`;
    if (process.env["UPDATE_OPENAPI"] === "1") {
      if (process.env["CI"]) throw new Error("UPDATE_OPENAPI is refused under CI");
      writeFileSync(CHECKED_IN, generated);
    }
    expect(JSON.parse(generated)).toEqual(JSON.parse(readFileSync(CHECKED_IN, "utf8")));
  });

  it("matches every route registered by build() 1:1 with no undocumented or extra routes", async () => {
    const app = await build({
      sql: stubSql(),
      env: TEST_ENV,
      logger: false,
      now: () => "2026-01-01T00:00:00.000Z",
    });
    try {
      await app.ready();

      for (const route of CONTRIB_ROUTES) {
        const url = fastifyUrl(route.path);
        expect(
          app.hasRoute({ method: route.method as HTTPMethods, url }),
          `${route.method} ${route.path}`,
        ).toBe(true);
      }

      const registered = [...new Set(registeredRoutes(app))].sort();
      const documented = [
        ...new Set(CONTRIB_ROUTES.map((r) => `${r.method} ${fastifyUrl(r.path)}`)),
      ].sort();
      expect(registered).toEqual(documented);
      expect(registered).toHaveLength(12);
    } finally {
      await app.close();
    }
  });

  it("uses OpenAPI 3.1.0 with unique operationIds and declared security schemes", () => {
    const doc = openApiDocument();
    expect(doc.openapi).toBe("3.1.0");
    expect(doc.info.version).toBe(API_VERSION);
    expect(Object.keys(doc.components.securitySchemes).sort()).toEqual([
      "relayToken",
      "reportingGrant",
      "reviewerToken",
    ]);
    const opIds = CONTRIB_ROUTES.map((r) => r.operationId);
    expect(new Set(opIds).size).toBe(opIds.length);
  });

  it("separates public, reporter, relay-optional and reviewer security schemes", () => {
    const doc = openApiDocument();

    for (const [method, path] of [
      ["GET", "/status"],
      ["GET", "/contrib/issuer-keys"],
    ] as const) {
      expect(getOperation(doc, method, path).security, `${method} ${path}`).toEqual([{}]);
    }

    expect(getOperation(doc, "POST", "/contrib/enroll").security).toEqual([{}, { relayToken: [] }]);

    expect(getOperation(doc, "GET", "/contrib/reporter/me").security).toEqual([
      { reportingGrant: [] },
    ]);

    for (const [method, path] of [
      ["GET", "/contrib/reviewer/flagged"],
      ["POST", "/contrib/reviewer/{class}/{id}/{decision}"],
      ["GET", "/contrib/reviewer/blocklist"],
      ["POST", "/contrib/reviewer/blocklist"],
      ["DELETE", "/contrib/reviewer/blocklist/{keyId}"],
    ] as const) {
      const op = getOperation(doc, method, path);
      expect(op.security, `${method} ${path}`).toEqual([{ reviewerToken: [] }]);
      expect(op.responses["401"], `${method} ${path} 401`).toBeDefined();
    }
  });

  it("documents path, query parameters, request bodies and key status codes", () => {
    const doc = openApiDocument();

    const subClaim = getOperation(doc, "POST", "/contrib/reports/{class}/{id}/{action}");
    expect(subClaim.parameters?.map((p) => `${p.in}:${p.name}`)).toEqual([
      "path:class",
      "path:id",
      "path:action",
      "query:component",
    ]);
    expect(subClaim.parameters?.filter((p) => p.required).map((p) => p.name)).toEqual([
      "class",
      "id",
      "action",
    ]);
    expect(Object.keys(subClaim.responses).sort()).toEqual([
      "200",
      "400",
      "401",
      "403",
      "404",
      "409",
      "422",
    ]);

    const flagged = getOperation(doc, "GET", "/contrib/reviewer/flagged");
    expect(flagged.parameters?.map((p) => p.name)).toEqual(["limit", "before", "beforeId"]);
    expect(flagged.parameters?.find((p) => p.name === "limit")?.schema).toMatchObject({
      type: "integer",
      minimum: 1,
      maximum: 200,
      default: 50,
    });
    expect(Object.keys(flagged.responses).sort()).toEqual(["200", "400", "401"]);

    const decide = getOperation(doc, "POST", "/contrib/reviewer/{class}/{id}/{decision}");
    expect(decide.parameters?.map((p) => p.name)).toEqual(["class", "id", "decision"]);
    expect(Object.keys(decide.responses).sort()).toEqual(["200", "401", "404", "409", "422"]);

    const reports = getOperation(doc, "POST", "/contrib/reports");
    expect(reports.requestBody?.required).toBe(true);
    expect(Object.keys(reports.responses).sort()).toEqual([
      "200",
      "400",
      "401",
      "403",
      "409",
      "422",
      "429",
    ]);

    const tokens = getOperation(doc, "POST", "/contrib/tokens");
    expect(tokens.requestBody?.required).toBe(true);
    expect(Object.keys(tokens.responses).sort()).toEqual(["200", "400", "401", "403", "429"]);

    const enroll = getOperation(doc, "POST", "/contrib/enroll");
    expect(enroll.requestBody?.required).toBe(true);
    expect(Object.keys(enroll.responses).sort()).toEqual(["200", "400", "403", "429"]);

    const unblock = getOperation(doc, "DELETE", "/contrib/reviewer/blocklist/{keyId}");
    expect(unblock.parameters?.map((p) => `${p.in}:${p.name}`)).toEqual(["path:keyId"]);
  });
});
