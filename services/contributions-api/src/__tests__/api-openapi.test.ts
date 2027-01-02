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
import {
  fastifyUrl,
  getOperation,
  registeredRoutes,
  stubSql,
} from "@openconditions/test-database/openapi";
import type { HTTPMethods } from "fastify";
import { describe, expect, it } from "vitest";
import { createReportingGrant } from "../attester/grant.js";
import { API_VERSION, CONTRIB_ROUTES, openApiDocument } from "../openapi.js";
import { build } from "../server.js";

const CHECKED_IN = new URL("../../openapi.json", import.meta.url);

const TEST_ENV: Record<string, string> = {
  OPENCONDITIONS_SECRETS_KEY: "01".repeat(32),
  OPENCONDITIONS_INSTANCE_ID: "oc-openapi-test",
  OPENCONDITIONS_GRANT_SECRET: "openapi-test-grant-secret-of-32-characters-and-more",
  OPENCONDITIONS_REVIEWER_TOKEN: "openapi-test-reviewer-token-of-32-characters-and-more",
};

interface ObjectSchema {
  additionalProperties: boolean;
  required: string[];
  properties: Record<string, Record<string, unknown>>;
}

function jsonRequestProperty(
  operation: ReturnType<typeof getOperation>,
  name: string,
): ObjectSchema {
  const schema = operation.requestBody?.content["application/json"]?.schema;
  const properties = schema?.["properties"] as Record<string, ObjectSchema> | undefined;
  const field = properties?.[name];
  if (!field) throw new Error(`missing ${name} in JSON request for ${operation.operationId}`);
  return field;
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
    expect(Object.keys(flagged.responses).sort()).toEqual(["200", "400", "401", "429"]);

    const decide = getOperation(doc, "POST", "/contrib/reviewer/{class}/{id}/{decision}");
    expect(decide.parameters?.map((p) => p.name)).toEqual(["class", "id", "decision"]);
    expect(Object.keys(decide.responses).sort()).toEqual([
      "200",
      "401",
      "404",
      "409",
      "422",
      "429",
    ]);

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
    const reportSchema = jsonRequestProperty(reports, "report");
    expect(reportSchema.required).toEqual(
      expect.arrayContaining(["alg", "keyId", "claim", "signature"]),
    );
    expect(reportSchema.properties["alg"]).toMatchObject({ type: "string", const: "ES256" });
    const claim = reportSchema.properties["claim"]!;
    expect(claim["discriminator"]).toEqual({ propertyName: "claimClass" });
    expect(claim["oneOf"]).toHaveLength(2);

    const [situationClaim, observationClaim] = claim["oneOf"] as ObjectSchema[];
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

    expect(situationClaim?.properties["effects"]).toMatchObject({
      items: {
        required: expect.arrayContaining([
          "id",
          "kind",
          "v",
          "applicability",
          "compliance",
          "normalization",
        ]),
      },
    });
    type GeometryVariant = {
      properties: { type: { const: string }; geometries?: { minItems: number } };
    };
    const geometries = situationClaim?.properties["geometry"]?.["oneOf"] as GeometryVariant[];
    const collection = geometries.find((g) => g.properties.type.const === "GeometryCollection");
    expect(collection?.properties.geometries?.minItems).toBe(1);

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
    const subClaimSchema = jsonRequestProperty(subClaimOp, "subClaim");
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
    type SubjectVariant = { additionalProperties: boolean; properties: Record<string, unknown> };
    const subjectVariants = subClaimSchema.properties["subject"]?.["oneOf"] as SubjectVariant[];
    expect(subjectVariants).toHaveLength(2);
    const nonFeatureVariant = subjectVariants.find(
      (v) => (v.properties["class"] as { enum?: string[] })?.enum !== undefined,
    );
    expect(nonFeatureVariant?.additionalProperties).toBe(false);
    expect(nonFeatureVariant?.properties["componentKey"]).toBeUndefined();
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

      // A stale signature also returns 400. Each mutation must fail on the named field.
      const { claimClass: _droppedClass, ...claimWithoutClass } = validSituationReport.claim;
      const { reportedAt: _droppedReportAt, ...claimWithoutReportedAt } =
        validSituationReport.claim;
      const { result: _droppedResult, ...obsWithoutResult } = observationClaim;
      for (const [signed, claim, detail] of [
        [validSituationReport, claimWithoutClass, "claim.claimClass:"],
        [validSituationReport, claimWithoutReportedAt, "claim.reportedAt:"],
        [validObservationReport, obsWithoutResult, "claim.result:"],
        [
          validSituationReport,
          { ...validSituationReport.claim, effects: [{}] },
          "claim.effects.0.kind:",
        ],
        [
          validSituationReport,
          {
            ...validSituationReport.claim,
            geometry: { type: "GeometryCollection", geometries: [] },
          },
          "claim.geometry.geometries:",
        ],
      ] as const) {
        const res = await app.inject({
          method: "POST",
          url: "/contrib/reports",
          payload: { report: { ...signed, claim }, reportingGrant },
        });
        expect(res.statusCode, detail).toBe(400);
        expect(res.json(), detail).toMatchObject({ error: expect.stringContaining(detail) });
      }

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

      // Only a feature sub-claim may name a component.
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
    } finally {
      await app.close();
    }
  });
});
