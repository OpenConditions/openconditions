import { readFileSync, writeFileSync } from "node:fs";
import {
  CLAIM_VERSION,
  generateReporterKey,
  type ObservationClaim,
  signReport,
  signSubClaim,
} from "@openconditions/contrib-core";
import { NONCE_PATTERN } from "@openconditions/model";
import { productionRegistry } from "@openconditions/model-registry";
import type { FastifyInstance, HTTPMethods } from "fastify";
import type postgres from "postgres";
import { describe, expect, it } from "vitest";
import { createReportingGrant } from "../attester/grant.js";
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

  it("documents mandatory ES256 envelope and claim/sub-claim schema constraints", () => {
    const doc = openApiDocument();

    const reports = getOperation(doc, "POST", "/contrib/reports");
    const reportsSchema = reports.requestBody?.content["application/json"]?.schema as {
      properties: {
        report: {
          required: string[];
          properties: {
            alg: Record<string, unknown>;
            claim: {
              oneOf: Array<{
                additionalProperties: boolean;
                required: string[];
                properties: Record<string, Record<string, unknown>>;
              }>;
              discriminator: { propertyName: string };
            };
          };
        };
      };
    };
    const reportSchema = reportsSchema.properties.report;
    expect(reportSchema.required).toEqual(
      expect.arrayContaining(["alg", "keyId", "claim", "signature"]),
    );
    expect(reportSchema.properties.alg).toMatchObject({ type: "string", const: "ES256" });
    expect(reportSchema.properties.claim.discriminator).toEqual({ propertyName: "claimClass" });
    expect(reportSchema.properties.claim.oneOf).toHaveLength(2);

    const [situationClaim, observationClaim] = reportSchema.properties.claim.oneOf;
    expect(situationClaim?.additionalProperties).toBe(false);
    expect(situationClaim?.properties["claimClass"]).toMatchObject({
      type: "string",
      const: "situation",
    });
    expect(situationClaim?.required).toEqual(
      expect.arrayContaining([
        "v",
        "claimClass",
        "kind",
        "type",
        "geometry",
        "fuzziness",
        "reportedAt",
        "nonce",
      ]),
    );
    expect(situationClaim?.properties["nonce"]).toMatchObject({
      type: "string",
      minLength: 16,
      maxLength: 64,
      pattern: NONCE_PATTERN.source,
    });

    expect(observationClaim?.additionalProperties).toBe(false);
    expect(observationClaim?.properties["claimClass"]).toMatchObject({
      type: "string",
      const: "observation",
    });
    expect(observationClaim?.required).toEqual(
      expect.arrayContaining([
        "v",
        "claimClass",
        "subject",
        "property",
        "result",
        "geometry",
        "reportedAt",
        "nonce",
      ]),
    );

    const subClaimOp = getOperation(doc, "POST", "/contrib/reports/{class}/{id}/{action}");
    const subClaimBodySchema = subClaimOp.requestBody?.content["application/json"]?.schema as {
      properties: {
        subClaim: {
          additionalProperties: boolean;
          required: string[];
          properties: Record<string, Record<string, unknown>>;
        };
      };
    };
    const subClaimSchema = subClaimBodySchema.properties.subClaim;
    expect(subClaimSchema.additionalProperties).toBe(false);
    expect(subClaimSchema.required).toEqual(
      expect.arrayContaining([
        "v",
        "alg",
        "keyId",
        "claimType",
        "subject",
        "reportedAt",
        "nonce",
        "signature",
      ]),
    );
    expect(subClaimSchema.properties["alg"]).toMatchObject({ type: "string", const: "ES256" });
    expect(subClaimSchema.properties["reportedAt"]).toMatchObject({
      type: "string",
      format: "date-time",
    });
    expect(subClaimSchema.properties["nonce"]).toMatchObject({
      type: "string",
      minLength: 16,
      maxLength: 64,
      pattern: NONCE_PATTERN.source,
    });
  });

  it("runtime report and sub-claim validation agrees with the documented OpenAPI schemas", async () => {
    const nowIso = "2026-01-01T00:00:00.000Z";
    const registry = productionRegistry();
    const grantSecret = new TextEncoder().encode(TEST_ENV["OPENCONDITIONS_GRANT_SECRET"]);
    const key = await generateReporterKey();
    const reportingGrant = await createReportingGrant(key.keyId, nowIso, grantSecret);

    const app = await build({
      sql: stubSql(),
      registry,
      env: TEST_ENV,
      logger: false,
      now: () => nowIso,
    });

    try {
      const validSituationReport = await signReport(
        registry,
        {
          v: CLAIM_VERSION,
          claimClass: "situation",
          kind: "incident",
          type: "obstruction",
          geometry: { type: "Point", coordinates: [8.4, 49.0] },
          fuzziness: "exact",
          reportedAt: nowIso,
          nonce: "situation-nonce-01",
        },
        key,
      );
      const observationClaim: ObservationClaim = {
        v: CLAIM_VERSION,
        claimClass: "observation",
        subject: { featureId: "oc:feature:de-bnetza:site-1", componentKey: "evse-1" },
        property: "charging.evse_status",
        result: { type: "category", value: "out_of_order", vocabulary: "evse_status" },
        geometry: { type: "Point", coordinates: [8.40478, 49.00062] },
        reportedAt: nowIso,
        nonce: "observation-000001",
      };
      const validObservationReport = await signReport(registry, observationClaim, key);

      // Valid signed situation and observation reports pass schema, envelope, and
      // signature checks, reaching the post-verification enrollment check (403).
      for (const report of [validSituationReport, validObservationReport]) {
        const res = await app.inject({
          method: "POST",
          url: "/contrib/reports",
          payload: { report, reportingGrant },
        });
        expect(res.statusCode).toBe(403);
      }

      // Missing `alg` is rejected with 400.
      const { alg: _droppedReportAlg, ...reportWithoutAlg } = validSituationReport;
      const missingAlgRes = await app.inject({
        method: "POST",
        url: "/contrib/reports",
        payload: { report: reportWithoutAlg, reportingGrant },
      });
      expect(missingAlgRes.statusCode).toBe(400);
      expect(missingAlgRes.json()).toMatchObject({ error: expect.stringContaining("alg") });

      // Missing required claim fields (`claimClass`, `reportedAt`, `fuzziness`, `property`)
      // are rejected with 400.
      const { claimClass: _droppedClass, ...claimWithoutClass } = validSituationReport.claim;
      const missingClaimClassRes = await app.inject({
        method: "POST",
        url: "/contrib/reports",
        payload: {
          report: { ...validSituationReport, claim: claimWithoutClass },
          reportingGrant,
        },
      });
      expect(missingClaimClassRes.statusCode).toBe(400);
      expect(missingClaimClassRes.json()).toMatchObject({
        error: expect.stringContaining("claim.claimClass:"),
      });

      const { reportedAt: _droppedReportAt, ...claimWithoutReportedAt } =
        validSituationReport.claim;
      const missingClaimReportedAtRes = await app.inject({
        method: "POST",
        url: "/contrib/reports",
        payload: {
          report: { ...validSituationReport, claim: claimWithoutReportedAt },
          reportingGrant,
        },
      });
      expect(missingClaimReportedAtRes.statusCode).toBe(400);
      expect(missingClaimReportedAtRes.json()).toMatchObject({
        error: expect.stringContaining("claim.reportedAt:"),
      });

      const { result: _droppedResult, ...obsWithoutResult } = observationClaim;
      const missingObsResultRes = await app.inject({
        method: "POST",
        url: "/contrib/reports",
        payload: {
          report: { ...validObservationReport, claim: obsWithoutResult },
          reportingGrant,
        },
      });
      expect(missingObsResultRes.statusCode).toBe(400);
      expect(missingObsResultRes.json()).toMatchObject({
        error: expect.stringContaining("claim.result:"),
      });

      // Valid signed sub-claim passes schema, envelope, signature, and route checks (403).
      const validSubClaim = await signSubClaim(
        {
          v: CLAIM_VERSION,
          subject: { class: "situation", id: "oc:situation:test-1" },
          claimType: "confirm",
          reportedAt: nowIso,
          nonce: "subclaim-nonce-001",
        },
        key,
      );
      const validSubRes = await app.inject({
        method: "POST",
        url: "/contrib/reports/situation/oc:situation:test-1/confirm",
        payload: { subClaim: validSubClaim, reportingGrant },
      });
      expect(validSubRes.statusCode).toBe(403);

      // Sub-claim missing `alg` is rejected with 400.
      const { alg: _droppedSubAlg, ...subWithoutAlg } = validSubClaim;
      const subMissingAlgRes = await app.inject({
        method: "POST",
        url: "/contrib/reports/situation/oc:situation:test-1/confirm",
        payload: { subClaim: subWithoutAlg, reportingGrant },
      });
      expect(subMissingAlgRes.statusCode).toBe(400);
      expect(subMissingAlgRes.json()).toMatchObject({ error: expect.stringContaining("alg") });

      // Sub-claim missing `reportedAt` is rejected with 400.
      const { reportedAt: _droppedSubReportedAt, ...subWithoutReportedAt } = validSubClaim;
      const subMissingReportedAtRes = await app.inject({
        method: "POST",
        url: "/contrib/reports/situation/oc:situation:test-1/confirm",
        payload: { subClaim: subWithoutReportedAt, reportingGrant },
      });
      expect(subMissingReportedAtRes.statusCode).toBe(400);
      expect(subMissingReportedAtRes.json()).toMatchObject({
        error: expect.stringContaining("reportedAt"),
      });

      // Sub-claim with too-short `nonce` (< 16 chars) is rejected with 400.
      const subShortNonceRes = await app.inject({
        method: "POST",
        url: "/contrib/reports/situation/oc:situation:test-1/confirm",
        payload: { subClaim: { ...validSubClaim, nonce: "too-short" }, reportingGrant },
      });
      expect(subShortNonceRes.statusCode).toBe(400);
      expect(subShortNonceRes.json()).toMatchObject({ error: expect.stringContaining("nonce") });

      // Structurally invalid claims also rejected by both OpenAPI schema and runtime:
      // 1. `effects: [{}]`
      const emptyEffectReport = {
        ...validSituationReport,
        claim: { ...validSituationReport.claim, effects: [{}] },
      };
      const emptyEffectRes = await app.inject({
        method: "POST",
        url: "/contrib/reports",
        payload: { report: emptyEffectReport, reportingGrant },
      });
      expect(emptyEffectRes.statusCode).toBe(400);
      expect(emptyEffectRes.json()).toMatchObject({
        error: expect.stringContaining("claim.effects.0.kind:"),
      });

      // 2. Empty `GeometryCollection`
      const emptyCollectionReport = {
        ...validSituationReport,
        claim: {
          ...validSituationReport.claim,
          geometry: { type: "GeometryCollection", geometries: [] },
        },
      };
      const emptyCollectionRes = await app.inject({
        method: "POST",
        url: "/contrib/reports",
        payload: { report: emptyCollectionReport, reportingGrant },
      });
      expect(emptyCollectionRes.statusCode).toBe(400);
      expect(emptyCollectionRes.json()).toMatchObject({
        error: expect.stringContaining("claim.geometry.geometries:"),
      });

      // 3. Situation sub-claim with `subject.componentKey` (only valid on features)
      const badComponentSubRes = await app.inject({
        method: "POST",
        url: "/contrib/reports/situation/oc:situation:test-1/confirm",
        payload: {
          subClaim: {
            ...validSubClaim,
            subject: { ...validSubClaim.subject, componentKey: "evse-1" },
          },
          reportingGrant,
        },
      });
      expect(badComponentSubRes.statusCode).toBe(400);
      expect(badComponentSubRes.json()).toMatchObject({
        error: expect.stringContaining(
          "subClaim.subject.componentKey: only a feature has components",
        ),
      });

      // Verify OpenAPI schemas mirror all three structural constraints.
      const doc = openApiDocument();
      const postReport = (
        doc.paths["/contrib/reports"] as {
          post: { requestBody: { content: Record<string, { schema: Record<string, unknown> }> } };
        }
      ).post.requestBody.content["application/json"]!.schema as {
        properties: {
          report: {
            properties: {
              claim: {
                oneOf: Array<{
                  properties: {
                    effects?: { items: { required: string[] } };
                    geometry: {
                      oneOf: Array<{
                        properties: {
                          type: { const: string };
                          geometries?: { minItems: number };
                        };
                      }>;
                    };
                  };
                }>;
              };
            };
          };
        };
      };
      const sitSchema = postReport.properties.report.properties.claim.oneOf[0]!;
      expect(sitSchema.properties.effects?.items.required).toEqual(
        expect.arrayContaining(["id", "kind", "v", "applicability", "compliance", "normalization"]),
      );
      const geomCol = sitSchema.properties.geometry.oneOf.find(
        (g) => g.properties.type.const === "GeometryCollection",
      );
      expect(geomCol?.properties.geometries?.minItems).toBe(1);

      const postSub = (
        doc.paths["/contrib/reports/{class}/{id}/{action}"] as {
          post: { requestBody: { content: Record<string, { schema: Record<string, unknown> }> } };
        }
      ).post.requestBody.content["application/json"]!.schema as {
        properties: {
          subClaim: {
            properties: {
              subject: {
                oneOf: Array<{
                  additionalProperties: boolean;
                  properties: Record<string, unknown>;
                }>;
              };
            };
          };
        };
      };
      const subjectVariants = postSub.properties.subClaim.properties.subject.oneOf;
      expect(subjectVariants).toHaveLength(2);
      const nonFeatureVariant = subjectVariants.find(
        (v) => (v.properties["class"] as { enum?: string[] })?.enum !== undefined,
      );
      expect(nonFeatureVariant?.additionalProperties).toBe(false);
      expect(nonFeatureVariant?.properties["componentKey"]).toBeUndefined();
    } finally {
      await app.close();
    }
  });
});
