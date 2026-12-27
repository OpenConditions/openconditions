import { CLAIM_VERSION } from "@openconditions/contrib-core";
import {
  EXTENTS,
  FUZZINESS,
  GEOMETRY_ORIGINS,
  NONCE_PATTERN,
  RECORD_CLASSES,
  RECORD_ID_MAX_BYTES,
  SUB_CLAIM_TYPES,
} from "@openconditions/model";
import { ATTESTER_POLICY } from "./attester/policy.js";
import { DEFAULT_RELAY_ENROLL_LIMIT_PER_MINUTE } from "./relay.js";
import { ADVISORY_CREDIBLE_LEVEL } from "./reviewer/queue.js";

/** HTTP method of a route in the contributions service. */
type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** One OpenAPI parameter (path, query or header) on a route. */
interface ParameterSpec {
  name: string;
  in: "path" | "query" | "header";
  required: boolean;
  description: string;
  schema: Record<string, unknown>;
}

/** One JSON request body specification on a route. */
interface RequestBodySpec {
  description: string;
  required: boolean;
  mediaType?: string;
  schema: Record<string, unknown>;
}

/** One HTTP response specification on a route. */
interface ResponseSpec {
  description: string;
  mediaTypes?: readonly string[];
}

/** One HTTP operation of the contributions service as the OpenAPI document describes it. */
export interface ContribRoute {
  method: HttpMethod;
  /** The OpenAPI path, `{name}` for a path parameter. */
  path: string;
  operationId: string;
  summary: string;
  security: readonly Record<string, readonly string[]>[];
  parameters?: readonly ParameterSpec[];
  requestBody?: RequestBodySpec;
  responses: Readonly<Record<string, ResponseSpec>>;
}

const JSON_MEDIA = ["application/json"] as const;
const PUBLIC_SECURITY: readonly Record<string, readonly string[]>[] = [{}];
const REPORTER_BEARER_SECURITY: readonly Record<string, readonly string[]>[] = [
  { reportingGrant: [] },
];
const REVIEWER_SECURITY: readonly Record<string, readonly string[]>[] = [{ reviewerToken: [] }];
const ENROLL_SECURITY: readonly Record<string, readonly string[]>[] = [{}, { relayToken: [] }];

const PUBLIC_P256_JWK_SCHEMA: Record<string, unknown> = {
  type: "object",
  required: ["kty", "crv", "x", "y"],
  properties: {
    kty: { type: "string", const: "EC" },
    crv: { type: "string", const: "P-256" },
    x: { type: "string", minLength: 1 },
    y: { type: "string", minLength: 1 },
  },
  description:
    'EC P-256 public JWK (must not contain private key material `"d"`). Optional once cached by the server; if present, its RFC 7638 thumbprint must match `keyId`.',
};

const POSITION_2D_SCHEMA: Record<string, unknown> = {
  type: "array",
  prefixItems: [
    { type: "number", minimum: -180, maximum: 180 },
    { type: "number", minimum: -90, maximum: 90 },
  ],
  items: false,
  minItems: 2,
  maxItems: 2,
  description: "2D WGS84 coordinate pair `[longitude, latitude]`.",
};

const POINT_GEOMETRY_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["type", "coordinates"],
  properties: {
    type: { type: "string", const: "Point" },
    coordinates: POSITION_2D_SCHEMA,
  },
  description: "2D WGS84 GeoJSON Point.",
};

const SIMPLE_GEOJSON_GEOMETRY_SCHEMAS: readonly Record<string, unknown>[] = [
  POINT_GEOMETRY_SCHEMA,
  {
    type: "object",
    additionalProperties: false,
    required: ["type", "coordinates"],
    properties: {
      type: { type: "string", const: "MultiPoint" },
      coordinates: { type: "array", minItems: 1, items: POSITION_2D_SCHEMA },
    },
  },
  {
    type: "object",
    additionalProperties: false,
    required: ["type", "coordinates"],
    properties: {
      type: { type: "string", const: "LineString" },
      coordinates: { type: "array", minItems: 2, items: POSITION_2D_SCHEMA },
    },
  },
  {
    type: "object",
    additionalProperties: false,
    required: ["type", "coordinates"],
    properties: {
      type: { type: "string", const: "MultiLineString" },
      coordinates: {
        type: "array",
        minItems: 1,
        items: { type: "array", minItems: 2, items: POSITION_2D_SCHEMA },
      },
    },
  },
  {
    type: "object",
    additionalProperties: false,
    required: ["type", "coordinates"],
    properties: {
      type: { type: "string", const: "Polygon" },
      coordinates: {
        type: "array",
        minItems: 1,
        items: {
          type: "array",
          minItems: 4,
          items: POSITION_2D_SCHEMA,
          description: "Closed linear ring (first position equals last).",
        },
      },
    },
  },
  {
    type: "object",
    additionalProperties: false,
    required: ["type", "coordinates"],
    properties: {
      type: { type: "string", const: "MultiPolygon" },
      coordinates: {
        type: "array",
        minItems: 1,
        items: {
          type: "array",
          minItems: 1,
          items: {
            type: "array",
            minItems: 4,
            items: POSITION_2D_SCHEMA,
          },
        },
      },
    },
  },
];

const GEOJSON_GEOMETRY_SCHEMA: Record<string, unknown> = {
  oneOf: [
    ...SIMPLE_GEOJSON_GEOMETRY_SCHEMAS,
    {
      type: "object",
      additionalProperties: false,
      required: ["type", "geometries"],
      properties: {
        type: { type: "string", const: "GeometryCollection" },
        geometries: {
          type: "array",
          minItems: 1,
          items: { oneOf: SIMPLE_GEOJSON_GEOMETRY_SCHEMAS },
        },
      },
    },
  ],
  description:
    "2D WGS84 GeoJSON geometry (Point, MultiPoint, LineString, MultiLineString, Polygon, MultiPolygon, or non-nested GeometryCollection).",
};

const LOCALIZED_TEXT_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["lang", "text"],
  properties: {
    lang: {
      type: "string",
      pattern: "^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8})*$",
      description: "BCP 47 language tag.",
    },
    text: { type: "string", minLength: 1 },
    machine: { type: "boolean", const: true },
  },
};

const NONCE_SCHEMA: Record<string, unknown> = {
  type: "string",
  minLength: 16,
  maxLength: 64,
  pattern: NONCE_PATTERN.source,
  description: "Anti-replay token: 16–64 URL-safe characters (`[A-Za-z0-9_-]`).",
};

const ISO8601_TIMESTAMP_SCHEMA: Record<string, unknown> = {
  type: "string",
  format: "date-time",
  description: "ISO 8601 instant with explicit timezone offset (`Z` or `±hh:mm`) and seconds.",
};

const LOCATION_REF_SCHEMA: Record<string, unknown> = {
  type: "object",
  required: ["geometry", "extent", "geometryOrigin", "fuzziness"],
  properties: {
    geometry: {
      oneOf: [GEOJSON_GEOMETRY_SCHEMA, { type: "null" }],
    },
    extent: { type: "string", enum: [...EXTENTS] },
    geometryOrigin: { type: "string", enum: [...GEOMETRY_ORIGINS] },
    fuzziness: { type: "string", enum: [...FUZZINESS] },
  },
  description:
    "Kernel `LocationRef` naming the observed place (plus optional road, direction, lanes, linear, TMC, OpenLR, OSM, admin, address or external references).",
};

const SITUATION_CLAIM_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["v", "claimClass", "kind", "type", "geometry", "fuzziness", "reportedAt", "nonce"],
  properties: {
    v: {
      type: "integer",
      const: CLAIM_VERSION,
      description: `Signed claim version (${CLAIM_VERSION}); other values answer 400 with \`code: "CLAIM_VERSION_UNSUPPORTED"\`.`,
    },
    claimClass: {
      type: "string",
      const: "situation",
      description: 'Discriminator selecting a situation claim (required; must be `"situation"`).',
    },
    kind: {
      type: "string",
      minLength: 1,
      description: "Registered crowd-reportable situation kind code.",
    },
    type: {
      type: "string",
      minLength: 1,
      description: "Registered situation type belonging to `kind`.",
    },
    subtype: {
      type: "string",
      minLength: 1,
      description: "Optional registered subtype belonging to `kind` and `type`.",
    },
    geometry: GEOJSON_GEOMETRY_SCHEMA,
    fuzziness: {
      type: "string",
      enum: [...FUZZINESS],
      description: "Spatial precision of the reported geometry.",
    },
    severityLevel: {
      type: "integer",
      minimum: 1,
      maximum: 5,
      description: "Optional severity level from 1 (lowest) to 5 (highest).",
    },
    effects: {
      type: "array",
      minItems: 1,
      items: {
        type: "object",
        required: ["id", "kind", "v", "applicability", "compliance", "normalization"],
        properties: {
          id: { type: "string", minLength: 1 },
          kind: { type: "string", minLength: 1 },
          v: { type: "integer", minimum: 1 },
          applicability: { type: "object" },
          compliance: { type: "string", enum: ["mandatory", "advisory", "unknown"] },
          normalization: { type: "string", enum: ["complete", "partial", "unsupported"] },
        },
      },
      description:
        "Optional non-empty array of kernel `Effect` objects with unique `id` values and valid registered effect shapes.",
    },
    details: {
      type: "object",
      description:
        "Optional kind-specific details object validated against the registry's details schema for `kind`.",
    },
    text: {
      type: "array",
      minItems: 1,
      items: LOCALIZED_TEXT_SCHEMA,
      description: "Optional non-empty localized free-text entries.",
    },
    reportedAt: ISO8601_TIMESTAMP_SCHEMA,
    nonce: NONCE_SCHEMA,
  },
};

const OBSERVATION_CLAIM_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["v", "claimClass", "subject", "property", "result", "geometry", "reportedAt", "nonce"],
  properties: {
    v: {
      type: "integer",
      const: CLAIM_VERSION,
      description: `Signed claim version (${CLAIM_VERSION}); other values answer 400 with \`code: "CLAIM_VERSION_UNSUPPORTED"\`.`,
    },
    claimClass: {
      type: "string",
      const: "observation",
      description:
        'Discriminator selecting an observation claim (required; must be `"observation"`).',
    },
    subject: {
      oneOf: [
        {
          type: "object",
          additionalProperties: false,
          required: ["featureId"],
          properties: {
            featureId: { type: "string", minLength: 1 },
            componentKey: { type: "string", minLength: 1 },
          },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["location"],
          properties: {
            location: LOCATION_REF_SCHEMA,
          },
        },
      ],
      description:
        "Target of the observation: either a feature (with optional `componentKey`) or a `LocationRef` place, as allowed by `property`.",
    },
    property: {
      type: "string",
      minLength: 1,
      description: "Registered crowd-reportable observation property code.",
    },
    qualifiers: {
      type: "object",
      description: "Optional property-specific qualifiers object validated against the registry.",
    },
    result: {
      type: "object",
      description: "Property-specific observation result object validated against the registry.",
    },
    geometry: {
      ...POINT_GEOMETRY_SCHEMA,
      description: "2D WGS84 GeoJSON Point where the reporter stood when taking the reading.",
    },
    reportedAt: ISO8601_TIMESTAMP_SCHEMA,
    nonce: NONCE_SCHEMA,
  },
};

/** The contributions service API version: it changes with the HTTP contract, not with each release. */
export const API_VERSION = "1.0.0";

/** Every HTTP route registered by `build()` in `services/contributions-api/src/server.ts`. */
export const CONTRIB_ROUTES: readonly ContribRoute[] = [
  {
    method: "GET",
    path: "/status",
    operationId: "getStatus",
    summary:
      'Service liveness probe returning `{ status: "ok", service: "openconditions-contributions-api" }`.',
    security: PUBLIC_SECURITY,
    responses: {
      "200": {
        description: "Service is healthy",
        mediaTypes: JSON_MEDIA,
      },
    },
  },
  {
    method: "POST",
    path: "/contrib/enroll",
    operationId: "enrollReporter",
    summary:
      `Enrolls or re-enrolls a reporter public key and mints an HMAC reporting grant for non-blocked keys. ` +
      `Proof verification requires \`proof.keyId\` to match the RFC 7638 thumbprint of \`pubJwk\`. ` +
      `Rate-limited to ${ATTESTER_POLICY.enrollRateLimitPerMinute}/min per client IP, or to the configured relay bucket ` +
      `(default ${DEFAULT_RELAY_ENROLL_LIMIT_PER_MINUTE}/min) when carrying the configured \`OPENCONDITIONS_RELAY_TOKEN\` bearer. ` +
      `Re-enrollment never resets reporter reputation.`,
    security: ENROLL_SECURITY,
    requestBody: {
      description: "Reporter public JWK and device proof carrying the key's RFC 7638 thumbprint.",
      required: true,
      schema: {
        type: "object",
        required: ["pubJwk", "proof"],
        properties: {
          pubJwk: {
            type: "object",
            description: "Reporter public key in JWK format.",
          },
          proof: {
            type: "object",
            required: ["keyId"],
            properties: {
              keyId: {
                type: "string",
                minLength: 1,
                description: "RFC 7638 thumbprint of `pubJwk`.",
              },
              attestation: {
                type: "object",
                required: ["kind", "blob"],
                properties: {
                  kind: {
                    type: "string",
                    enum: ["android-keystore", "app-attest", "play-integrity"],
                  },
                  blob: { type: "string", minLength: 1 },
                },
                description:
                  "Optional advisory platform attestation; grants a trust bump only when verified by a configured verifier.",
              },
              osmAuth: {
                type: "string",
                description:
                  "Optional advisory OSM auth token; grants a trust bump only when verified by a configured verifier.",
              },
            },
          },
        },
      },
    },
    responses: {
      "200": {
        description:
          "Enrollment entitlement (`{ reportingGrant, grantTokens, trustSignal, reason }`)",
        mediaTypes: JSON_MEDIA,
      },
      "400": {
        description:
          "Missing or malformed `pubJwk` or `proof`, or `proof.keyId` does not match the `pubJwk` thumbprint",
        mediaTypes: JSON_MEDIA,
      },
      "403": {
        description: "Reporter key is blocked (`grantTokens: 0`; no reporting grant issued)",
        mediaTypes: JSON_MEDIA,
      },
      "429": {
        description: "Enrollment rate limit exceeded",
        mediaTypes: JSON_MEDIA,
      },
    },
  },
  {
    method: "POST",
    path: "/contrib/tokens",
    operationId: "issueToken",
    summary:
      "Quota-gated Privacy Pass (RFC 9578 Blind-RSA) token issuance for the server-authoritative `report` purpose and UTC day epoch. " +
      "Authenticated by `reportingGrant` in the JSON body (the reporter key comes from the grant). " +
      'Client-supplied `taskId` and `epoch` are ignored; only `purpose: "report"` is accepted.',
    security: PUBLIC_SECURITY,
    requestBody: {
      description: "Reporting grant and base64url-encoded Blind-RSA TokenRequest.",
      required: true,
      schema: {
        type: "object",
        required: ["reportingGrant", "blindedRequest"],
        properties: {
          reportingGrant: {
            type: "string",
            minLength: 1,
            description: "Valid, unexpired HMAC reporting grant minted by `POST /contrib/enroll`.",
          },
          blindedRequest: {
            type: "string",
            minLength: 1,
            description: "Base64url-encoded RFC 9578 Blind-RSA `TokenRequest`.",
          },
          purpose: {
            type: "string",
            enum: ["report"],
            description: 'Optional purpose; only `"report"` is served here.',
          },
          taskId: {
            type: "string",
            description: "Accepted on the wire and ignored; context is server-authoritative.",
          },
          epoch: {
            type: "string",
            description: "Accepted on the wire and ignored; UTC day epoch is server-authoritative.",
          },
        },
      },
    },
    responses: {
      "200": {
        description: "Blind-RSA token response (`{ token }` base64url)",
        mediaTypes: JSON_MEDIA,
      },
      "400": {
        description:
          "Missing fields, unsupported `purpose`, invalid base64url `blindedRequest`, or invalid/unknown-key blinded token request",
        mediaTypes: JSON_MEDIA,
      },
      "401": {
        description: "Invalid or expired `reportingGrant`",
        mediaTypes: JSON_MEDIA,
      },
      "403": {
        description: "Reporter is not enrolled, is blocked, or token issuance was refused",
        mediaTypes: JSON_MEDIA,
      },
      "429": {
        description: "Per-epoch token issuance quota exhausted",
        mediaTypes: JSON_MEDIA,
      },
    },
  },
  {
    method: "POST",
    path: "/contrib/reports",
    operationId: "submitReport",
    summary:
      `Submits a key-signed crowd report (situation or observation, claim version \`v: ${CLAIM_VERSION}\`) bound to an active reporter's \`reportingGrant\`. ` +
      "Verifies grant, envelope signature, registry claim rules and WGS84 geometry plausibility, lands the record with initial evidence, and runs best-effort post-hoc flagging, auto-corroboration and official-feed cross-validation hooks.",
    security: PUBLIC_SECURITY,
    requestBody: {
      description: "Signed crowd report envelope and matching reporting grant.",
      required: true,
      schema: {
        type: "object",
        required: ["report", "reportingGrant"],
        properties: {
          report: {
            type: "object",
            required: ["alg", "keyId", "claim", "signature"],
            properties: {
              alg: {
                type: "string",
                const: "ES256",
                description:
                  'Signature algorithm; must be exactly `"ES256"` (ECDSA P-256 + SHA-256).',
              },
              keyId: {
                type: "string",
                minLength: 1,
                description: "RFC 7638 thumbprint of the signing reporter key.",
              },
              pubJwk: PUBLIC_P256_JWK_SCHEMA,
              claim: {
                oneOf: [SITUATION_CLAIM_SCHEMA, OBSERVATION_CLAIM_SCHEMA],
                discriminator: { propertyName: "claimClass" },
                description:
                  "Signed crowd claim (RFC 8785 canonical JSON, max 64 KiB). `claimClass` is required and selects either a `situation` or `observation` claim.",
              },
              signature: {
                type: "string",
                minLength: 1,
                description:
                  "Base64url-encoded raw 64-byte low-S ES256 (`r||s`) signature over the RFC 8785 canonical bytes of `claim`.",
              },
            },
          },
          reportingGrant: {
            type: "string",
            minLength: 1,
            description: "Valid, unexpired HMAC reporting grant bound to `report.keyId`.",
          },
        },
      },
    },
    responses: {
      "200": {
        description:
          "Landed crowd situation (`{ record, evidenceState, routingEligible }`) or crowd observation (`{ record, evidenceState }`)",
        mediaTypes: JSON_MEDIA,
      },
      "400": {
        description:
          'Missing fields, unsupported `report.claim.v` (`code: "CLAIM_VERSION_UNSUPPORTED"`), or failed signature/schema verification',
        mediaTypes: JSON_MEDIA,
      },
      "401": {
        description:
          "Invalid or expired `reportingGrant`, or grant key does not match `report.keyId`",
        mediaTypes: JSON_MEDIA,
      },
      "403": {
        description: "Reporter is not enrolled or is blocked",
        mediaTypes: JSON_MEDIA,
      },
      "409": {
        description:
          'Conflicting crowd observation reading for the same subject and instant (`reason: "conflicting_report"`)',
        mediaTypes: JSON_MEDIA,
      },
      "422": {
        description:
          'Implausible or invalid geometry, claim refused by the registry, or police category disabled on this instance (`reason: "police_category_disabled"`)',
        mediaTypes: JSON_MEDIA,
      },
      "429": {
        description: "Reporter submission rate limit exceeded",
        mediaTypes: JSON_MEDIA,
      },
    },
  },
  {
    method: "POST",
    path: "/contrib/reports/{class}/{id}/{action}",
    operationId: "submitSubClaim",
    summary:
      `Casts a signed \`confirm\`, \`negate\` or \`flag\` sub-claim (version \`v: ${CLAIM_VERSION}\`) on a situation, or a confirm or negate on a crowd observation, bound to an active reporter's \`reportingGrant\`. ` +
      "A `confirm` or `negate` appends evidence and recomputes state (without double-counting one key); a `flag` sets `flagged_at` on a situation for post-hoc reviewer triage without adding evidence.",
    security: PUBLIC_SECURITY,
    parameters: [
      {
        name: "class",
        in: "path",
        required: true,
        description:
          "Target record class (`situation` accepts all three actions, `observation` only confirm and negate; other valid record classes answer 422; unknown classes answer 404).",
        schema: { type: "string", enum: [...RECORD_CLASSES] },
      },
      {
        name: "id",
        in: "path",
        required: true,
        description: `URL-encoded target ID matching \`subClaim.subject.id\`. Situation, feature and offer IDs are at most ${RECORD_ID_MAX_BYTES} UTF-8 bytes before URL encoding.`,
        schema: { type: "string", minLength: 1 },
      },
      {
        name: "action",
        in: "path",
        required: true,
        description: "Vote action, matching `subClaim.claimType`.",
        schema: { type: "string", enum: ["confirm", "negate", "flag"] },
      },
      {
        name: "component",
        in: "query",
        required: false,
        description:
          "Optional component key of the target record, matching `subClaim.subject.componentKey`.",
        schema: { type: "string", minLength: 1 },
      },
    ],
    requestBody: {
      description: "Signed sub-claim envelope and matching reporting grant.",
      required: true,
      schema: {
        type: "object",
        required: ["subClaim", "reportingGrant"],
        properties: {
          subClaim: {
            type: "object",
            additionalProperties: false,
            anyOf: [
              { properties: { claimType: { enum: ["confirm", "negate"] } } },
              { properties: { subject: { properties: { class: { const: "situation" } } } } },
            ],
            required: [
              "v",
              "alg",
              "keyId",
              "claimType",
              "subject",
              "reportedAt",
              "nonce",
              "signature",
            ],
            properties: {
              v: {
                type: "integer",
                const: CLAIM_VERSION,
                description: `Signed claim version (${CLAIM_VERSION}); other values answer 400 with \`code: "CLAIM_VERSION_UNSUPPORTED"\`.`,
              },
              alg: {
                type: "string",
                const: "ES256",
                description:
                  'Signature algorithm; must be exactly `"ES256"` (ECDSA P-256 + SHA-256).',
              },
              keyId: {
                type: "string",
                minLength: 1,
                description: "RFC 7638 thumbprint of the signing reporter key.",
              },
              pubJwk: PUBLIC_P256_JWK_SCHEMA,
              claimType: { type: "string", enum: [...SUB_CLAIM_TYPES] },
              subject: {
                oneOf: [
                  {
                    type: "object",
                    additionalProperties: false,
                    required: ["class", "id"],
                    properties: {
                      class: { type: "string", const: "feature" },
                      id: { type: "string", minLength: 1 },
                      componentKey: {
                        type: "string",
                        minLength: 1,
                        description: "Optional component key identifying a feature sub-component.",
                      },
                    },
                  },
                  {
                    type: "object",
                    additionalProperties: false,
                    required: ["class", "id"],
                    properties: {
                      class: {
                        type: "string",
                        enum: RECORD_CLASSES.filter((c) => c !== "feature"),
                      },
                      id: { type: "string", minLength: 1 },
                    },
                  },
                ],
                description:
                  'Target record reference (`componentKey` is only valid when `class` is `"feature"`).',
              },
              reason: {
                type: "string",
                minLength: 1,
                maxLength: 2000,
                description:
                  "Optional non-empty reason (at most 2000 characters), e.g. why a record is flagged.",
              },
              geometry: {
                ...POINT_GEOMETRY_SCHEMA,
                description: "Optional 2D WGS84 GeoJSON Point where the vote was made.",
              },
              reportedAt: ISO8601_TIMESTAMP_SCHEMA,
              nonce: NONCE_SCHEMA,
              signature: {
                type: "string",
                minLength: 1,
                description:
                  "Base64url-encoded raw 64-byte low-S ES256 (`r||s`) signature over the RFC 8785 canonical bytes of the sub-claim body (excluding `alg`, `keyId`, `pubJwk` and `signature`).",
              },
            },
          },
          reportingGrant: {
            type: "string",
            minLength: 1,
            description: "Valid, unexpired HMAC reporting grant bound to `subClaim.keyId`.",
          },
        },
      },
    },
    responses: {
      "200": {
        description:
          "Recorded vote (`{ record, evidenceState, routingEligible?, action }` for `confirm`/`negate`, or `{ flagged: true }` for `flag`)",
        mediaTypes: JSON_MEDIA,
      },
      "400": {
        description:
          "Missing fields, unsupported `subClaim.v`, failed signature verification, `claimType` mismatch with route `action`, or `subClaim.subject` mismatch with route path/component",
        mediaTypes: JSON_MEDIA,
      },
      "401": {
        description:
          "Invalid or expired `reportingGrant`, or grant key does not match `subClaim.keyId`",
        mediaTypes: JSON_MEDIA,
      },
      "403": {
        description: "Reporter is not enrolled or is blocked",
        mediaTypes: JSON_MEDIA,
      },
      "404": {
        description: "Unknown record class, unknown sub-claim action, or target record not found",
        mediaTypes: JSON_MEDIA,
      },
      "409": {
        description: "Target record has ended/expired or is already resolved",
        mediaTypes: JSON_MEDIA,
      },
      "422": {
        description:
          'Implausible or invalid optional Point geometry, or unsupported action for the record class (`reason: "unsupported_record_class"`)',
        mediaTypes: JSON_MEDIA,
      },
    },
  },
  {
    method: "GET",
    path: "/contrib/reporter/me",
    operationId: "getOwnReputation",
    summary:
      `Advisory read of the authenticated reporter's own reliability lower bound (credible level ${ADVISORY_CREDIBLE_LEVEL}), account status and disclaimer note. ` +
      "Authenticated by `Authorization: Bearer <reportingGrant>` only (never a query parameter). Blocked reporters still receive their status. Read-only, non-gating.",
    security: REPORTER_BEARER_SECURITY,
    responses: {
      "200": {
        description:
          "Caller's advisory standing (`{ keyId, reliabilityLowerBound, status, note }`)",
        mediaTypes: JSON_MEDIA,
      },
      "401": {
        description: "Missing, invalid or expired reporting grant bearer token",
        mediaTypes: JSON_MEDIA,
      },
      "404": {
        description: "Reporter is not enrolled",
        mediaTypes: JSON_MEDIA,
      },
      "429": {
        description: `More than ${ATTESTER_POLICY.reporterReadLimitPerMinute} reputation requests per minute from this client address. Retry after the interval in Retry-After.`,
        mediaTypes: JSON_MEDIA,
      },
    },
  },
  {
    method: "GET",
    path: "/contrib/reviewer/flagged",
    operationId: "listFlaggedSituations",
    summary:
      "Lists live, non-tombstoned situations carrying an open flag (`flagged_at IS NOT NULL`), newest flag first, paged by a composite `(before, beforeId)` keyset cursor. " +
      "Each item includes read-only, non-gating advisory `reporter` triage signals when originated by a local reporter key.",
    security: REVIEWER_SECURITY,
    parameters: [
      {
        name: "limit",
        in: "query",
        required: false,
        description: "Maximum items to return, clamped to [1, 200] (default 50).",
        schema: { type: "integer", minimum: 1, maximum: 200, default: 50 },
      },
      {
        name: "before",
        in: "query",
        required: false,
        description:
          "Composite keyset cursor: previous page's `nextBefore` ISO 8601 timestamp. Must be supplied together with `beforeId`.",
        schema: { type: "string", format: "date-time" },
      },
      {
        name: "beforeId",
        in: "query",
        required: false,
        description:
          "Composite keyset cursor: previous page's `nextBeforeId` situation id tie-breaker. Must be supplied together with `before`.",
        schema: { type: "string", minLength: 1 },
      },
    ],
    responses: {
      "200": {
        description: "Flagged situations page (`{ items, nextBefore, nextBeforeId }`)",
        mediaTypes: JSON_MEDIA,
      },
      "400": {
        description:
          "Only one of `before`/`beforeId` was supplied, or `before` is not a valid ISO 8601 timestamp",
        mediaTypes: JSON_MEDIA,
      },
      "401": {
        description: "Missing or invalid operator reviewer bearer token",
        mediaTypes: JSON_MEDIA,
      },
    },
  },
  {
    method: "POST",
    path: "/contrib/reviewer/{class}/{id}/{decision}",
    operationId: "decideFlaggedRecord",
    summary:
      "Post-hoc reviewer resolution (`accept` or `reject`) for a flagged situation. " +
      "`accept` clears the flag and externally confirms a crowd report (making it routing-eligible and training pre-settlement confirmers); " +
      "`reject` externally rejects and tombstones a crowd report while retaining the evidence ledger for audit (feed records cannot be rejected here).",
    security: REVIEWER_SECURITY,
    parameters: [
      {
        name: "class",
        in: "path",
        required: true,
        description:
          'Record class; reviewers decide on `"situation"` only (other classes answer 422).',
        schema: { type: "string", enum: ["situation"] },
      },
      {
        name: "id",
        in: "path",
        required: true,
        description: `URL-encoded situation ID (at most ${RECORD_ID_MAX_BYTES} UTF-8 bytes before URL encoding).`,
        schema: { type: "string", minLength: 1 },
      },
      {
        name: "decision",
        in: "path",
        required: true,
        description: "Reviewer decision (`accept` or `reject`; unknown values answer 404).",
        schema: { type: "string", enum: ["accept", "reject"] },
      },
    ],
    responses: {
      "200": {
        description:
          "Resolution outcome (`{ record, evidenceState, routingEligible, tombstoned }`)",
        mediaTypes: JSON_MEDIA,
      },
      "401": {
        description: "Missing or invalid operator reviewer bearer token",
        mediaTypes: JSON_MEDIA,
      },
      "404": {
        description: "Unknown decision or situation not found",
        mediaTypes: JSON_MEDIA,
      },
      "409": {
        description:
          "Situation is already resolved/ended, or attempting to reject a non-crowd (feed) situation",
        mediaTypes: JSON_MEDIA,
      },
      "422": {
        description:
          'Unsupported record class (`reason: "unsupported_record_class"`; reviewers decide on situations only)',
        mediaTypes: JSON_MEDIA,
      },
    },
  },
  {
    method: "GET",
    path: "/contrib/reviewer/blocklist",
    operationId: "listBlockedReporters",
    summary:
      "Lists every operator-blocked reporter key on this instance (`{ items }`), newest block first. Block lists are local to the instance and never auto-synced across federation.",
    security: REVIEWER_SECURITY,
    responses: {
      "200": {
        description:
          "Blocked reporter keys (`{ items: [{ keyId, reason, createdAt, createdBy }] }`)",
        mediaTypes: JSON_MEDIA,
      },
      "401": {
        description: "Missing or invalid operator reviewer bearer token",
        mediaTypes: JSON_MEDIA,
      },
    },
  },
  {
    method: "POST",
    path: "/contrib/reviewer/blocklist",
    operationId: "blockReporterKey",
    summary:
      "Adds or updates a reporter key on this instance's block list and sets its reporter status to `blocked`, stopping future grants, token issuance, reports and votes.",
    security: REVIEWER_SECURITY,
    requestBody: {
      description: "Reporter key thumbprint to block and optional reason.",
      required: true,
      schema: {
        type: "object",
        required: ["keyId"],
        properties: {
          keyId: {
            type: "string",
            minLength: 1,
            description: "Reporter key thumbprint to block.",
          },
          reason: {
            type: "string",
            description: "Optional operator reason recorded with the block entry.",
          },
        },
      },
    },
    responses: {
      "200": {
        description: "Reporter key blocked (`{ keyId, blocked: true }`)",
        mediaTypes: JSON_MEDIA,
      },
      "400": {
        description: "`keyId` is missing or empty",
        mediaTypes: JSON_MEDIA,
      },
      "401": {
        description: "Missing or invalid operator reviewer bearer token",
        mediaTypes: JSON_MEDIA,
      },
    },
  },
  {
    method: "DELETE",
    path: "/contrib/reviewer/blocklist/{keyId}",
    operationId: "unblockReporterKey",
    summary:
      "Removes a reporter key from this instance's block list and restores its reporter row (if present) to `active`.",
    security: REVIEWER_SECURITY,
    parameters: [
      {
        name: "keyId",
        in: "path",
        required: true,
        description: "Reporter key thumbprint to unblock.",
        schema: { type: "string", minLength: 1 },
      },
    ],
    responses: {
      "200": {
        description: "Reporter key unblocked (`{ keyId, blocked: false }`)",
        mediaTypes: JSON_MEDIA,
      },
      "401": {
        description: "Missing or invalid operator reviewer bearer token",
        mediaTypes: JSON_MEDIA,
      },
    },
  },
  {
    method: "GET",
    path: "/contrib/issuer-keys",
    operationId: "listIssuerKeys",
    summary:
      "Publishes the issuer name and currently valid Blind-RSA (RFC 9578) public keys (`{ issuer, keys: [{ keyId, publicKey, notBefore, notAfter }] }`, newest first) that clients blind token requests against. Never serves private key material.",
    security: PUBLIC_SECURITY,
    responses: {
      "200": {
        description: "Active Blind-RSA issuer public keys",
        mediaTypes: JSON_MEDIA,
      },
    },
  },
];

function serializeResponses(
  responses: Readonly<Record<string, ResponseSpec>>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [status, spec] of Object.entries(responses)) {
    out[status] = {
      description: spec.description,
      ...(spec.mediaTypes && spec.mediaTypes.length > 0
        ? { content: Object.fromEntries(spec.mediaTypes.map((type) => [type, {}])) }
        : {}),
    };
  }
  return out;
}

/**
 * The OpenAPI 3.1 document of the OpenConditions contributions service
 * (reporter enrollment, Privacy Pass issuer, crowd report/vote intake and
 * post-hoc reviewer moderation).
 */
export function openApiDocument() {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const route of CONTRIB_ROUTES) {
    let pathItem = paths[route.path];
    if (pathItem === undefined) {
      pathItem = {};
      paths[route.path] = pathItem;
    }
    pathItem[route.method.toLowerCase()] = {
      operationId: route.operationId,
      summary: route.summary,
      ...(route.parameters && route.parameters.length > 0 ? { parameters: route.parameters } : {}),
      ...(route.requestBody
        ? {
            requestBody: {
              description: route.requestBody.description,
              required: route.requestBody.required,
              content: {
                [route.requestBody.mediaType ?? "application/json"]: {
                  schema: route.requestBody.schema,
                },
              },
            },
          }
        : {}),
      security: route.security,
      responses: serializeResponses(route.responses),
    };
  }

  return {
    openapi: "3.1.0",
    info: {
      title: "OpenConditions Contributions API",
      version: API_VERSION,
      description:
        "Crowd report enrollment, Privacy Pass (RFC 9578 Blind-RSA) token issuance, signed report and sub-claim intake, advisory own-reputation read and post-hoc operator reviewer moderation. " +
        "Enrollment (`POST /contrib/enroll`) mints an HMAC `reportingGrant` used in the JSON body on write routes and as `Authorization: Bearer <grant>` on `GET /contrib/reporter/me`. " +
        "Reviewer routes under `/contrib/reviewer/*` require the operator bearer token (`OPENCONDITIONS_REVIEWER_TOKEN`). " +
        "Public routes (`GET /status`, `GET /contrib/issuer-keys`) require no credentials.",
    },
    components: {
      securitySchemes: {
        reportingGrant: {
          type: "http",
          scheme: "bearer",
          description:
            "HMAC reporting grant minted by `POST /contrib/enroll`, carried in `Authorization: Bearer <grant>` for `GET /contrib/reporter/me`. Write routes (`POST /contrib/tokens`, `POST /contrib/reports`, `POST /contrib/reports/{class}/{id}/{action}`) instead carry the grant in the JSON request body's `reportingGrant` field.",
        },
        reviewerToken: {
          type: "http",
          scheme: "bearer",
          description:
            "Operator reviewer bearer token (`OPENCONDITIONS_REVIEWER_TOKEN` or `OPENCONDITIONS_REVIEWER_TOKEN_FILE`) gating the post-hoc moderation and block-list routes under `/contrib/reviewer/*`.",
        },
        relayToken: {
          type: "http",
          scheme: "bearer",
          description:
            "Optional fronting-application relay bearer token (`OPENCONDITIONS_RELAY_TOKEN` or `OPENCONDITIONS_RELAY_TOKEN_FILE`) on `POST /contrib/enroll`; moves the request from the per-IP rate limit bucket into the relay's shared enrollment bucket.",
        },
      },
    },
    paths,
  };
}
