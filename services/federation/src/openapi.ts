import {
  ACTOR_WELL_KNOWN_PATH,
  DEFAULT_MIN_EVIDENCE_TIER,
  DELIVERY_MODES,
  EVIDENCE_TIERS,
  FEDERATION_JSON,
  FEDERATION_REASON_HEADER,
  FEDERATION_TAG,
  OUTBOX_DEFAULT_LIMIT,
  OUTBOX_MAX_LIMIT,
  PEERS_WELL_KNOWN_PATH,
  RECORD_ID_MAX_BYTES,
  RECORD_STATE_CLASSES,
  RECORD_STATE_PAGE_LIMIT,
  RECORDS_MAX_IDS,
  SUBSCRIPTION_LEASE_SEC,
} from "@openconditions/federation";
import { RECORD_CLASSES } from "@openconditions/model";
import { RECORDS_PATH, STATE_PATH } from "./state-routes.js";

/** HTTP method of a route in the federation service. */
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

/** One HTTP operation of the federation service as the OpenAPI document describes it. */
export interface FederationRoute {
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

const JSON_MEDIA = [FEDERATION_JSON] as const;
const SSE_MEDIA = ["text/event-stream"] as const;

const PUBLIC_SECURITY: readonly Record<string, readonly string[]>[] = [{}];
const PEER_SECURITY: readonly Record<string, readonly string[]>[] = [
  { httpSignature: [] },
  { httpSignature: [], peerMtls: [] },
];
const OPTIONAL_PEER_SECURITY: readonly Record<string, readonly string[]>[] = [
  {},
  { httpSignature: [] },
  { httpSignature: [], peerMtls: [] },
];

const COMPOSITE_CURSOR_SCHEMA: Record<string, unknown> = {
  type: "string",
  pattern: "^(0|[1-9]\\d{0,19})\\.(0|[1-9]\\d{0,15})$",
};

/** Shared `RecordFilter` query parameters accepted by `/peer/outbox`, `/peer/backfill` and `/peer/state`. */
const RECORD_FILTER_QUERY_PARAMETERS: readonly ParameterSpec[] = [
  {
    name: "bbox",
    in: "query",
    required: false,
    description:
      "Bounding box as four comma-separated WGS84 numbers (`west,south,east,north`); keeps records whose geometry intersects.",
    schema: { type: "string" },
  },
  {
    name: "classes",
    in: "query",
    required: false,
    description: `Comma-separated record class allow-list (${RECORD_CLASSES.join(", ")}).`,
    schema: { type: "string" },
  },
  {
    name: "kinds",
    in: "query",
    required: false,
    description: "Comma-separated record kind allow-list.",
    schema: { type: "string" },
  },
  {
    name: "domains",
    in: "query",
    required: false,
    description: "Comma-separated domain allow-list.",
    schema: { type: "string" },
  },
  {
    name: "properties",
    in: "query",
    required: false,
    description: "Comma-separated observation property allow-list.",
    schema: { type: "string" },
  },
  {
    name: "privacyClasses",
    in: "query",
    required: false,
    description: "Comma-separated privacy class allow-list.",
    schema: { type: "string" },
  },
  {
    name: "minEvidenceTier",
    in: "query",
    required: false,
    description: `Weakest crowd evidence tier to pass (default \`${DEFAULT_MIN_EVIDENCE_TIER}\`); feed records and withdrawn crowd states are not gated by it.`,
    schema: { type: "string", enum: [...EVIDENCE_TIERS], default: DEFAULT_MIN_EVIDENCE_TIER },
  },
  {
    name: "maxAgeSec",
    in: "query",
    required: false,
    description: "Non-negative integer: drop records last stated more than this many seconds ago.",
    schema: { type: "integer", minimum: 0 },
  },
  {
    name: "sourceLiveness",
    in: "query",
    required: false,
    description:
      'Set `"true"` to include source-liveness journal entries alongside record entries (default `"false"`).',
    schema: { type: "string", enum: ["true", "false"] },
  },
];

/** Query parameters of `GET /peer/outbox` and `GET /peer/backfill` (unknown keys are rejected with 400). */
const OUTBOX_QUERY_PARAMETERS: readonly ParameterSpec[] = [
  {
    name: "after",
    in: "query",
    required: false,
    description: 'Composite `"<txid>.<seq>"` cursor to read strictly after (default `"0.0"`).',
    schema: COMPOSITE_CURSOR_SCHEMA,
  },
  {
    name: "limit",
    in: "query",
    required: false,
    description: `Maximum journal entries per page (clamped to [1, ${OUTBOX_MAX_LIMIT}], default ${OUTBOX_DEFAULT_LIMIT}).`,
    schema: {
      type: "integer",
      minimum: 1,
      maximum: OUTBOX_MAX_LIMIT,
      default: OUTBOX_DEFAULT_LIMIT,
    },
  },
  ...RECORD_FILTER_QUERY_PARAMETERS,
];

const NON_EMPTY_TRIMMED_STRING_SCHEMA: Record<string, unknown> = {
  type: "string",
  minLength: 1,
  pattern: "\\S",
};

const BOUNDED_FILTER_CONSTRAINT: Record<string, unknown> = {
  anyOf: [
    { required: ["bbox"] },
    { required: ["kinds"] },
    { required: ["domains"] },
    { required: ["properties"] },
    { required: ["privacyClasses"] },
    { required: ["maxAgeSec"] },
  ],
};

/** Encodes `condition => consequence` in JSON Schema as `anyOf: [{ not: condition }, consequence]`. */
function schemaImplies(
  condition: Record<string, unknown>,
  consequence: Record<string, unknown>,
): Record<string, unknown> {
  return {
    anyOf: [{ not: condition }, consequence],
  };
}

const SUBSCRIPTION_FILTER_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  properties: {
    bbox: {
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
      description:
        "[west, south, east, north] in WGS84 degrees; requires west < east and south < north.",
    },
    classes: {
      type: "array",
      minItems: 1,
      items: { type: "string", enum: [...RECORD_CLASSES] },
      description:
        'Non-empty record class allow-list. Including `"observation"` requires `properties` to be present.',
    },
    kinds: {
      type: "array",
      minItems: 1,
      items: NON_EMPTY_TRIMMED_STRING_SCHEMA,
    },
    domains: {
      type: "array",
      minItems: 1,
      items: NON_EMPTY_TRIMMED_STRING_SCHEMA,
    },
    properties: {
      type: "array",
      minItems: 1,
      items: NON_EMPTY_TRIMMED_STRING_SCHEMA,
    },
    privacyClasses: {
      type: "array",
      minItems: 1,
      items: NON_EMPTY_TRIMMED_STRING_SCHEMA,
    },
    minEvidenceTier: { type: "string", enum: [...EVIDENCE_TIERS] },
    maxAgeSec: {
      type: "number",
      exclusiveMinimum: 0,
      description:
        "Finite number strictly greater than 0: drop records last stated more than this many seconds ago.",
    },
    sourceLiveness: { type: "boolean" },
  },
  allOf: [
    schemaImplies(
      {
        type: "object",
        required: ["classes"],
        properties: {
          classes: {
            type: "array",
            contains: { const: "observation" },
          },
        },
      },
      {
        required: ["properties"],
      },
    ),
  ],
};

const SUBSCRIPTION_ID_PARAM: ParameterSpec = {
  name: "id",
  in: "path",
  required: true,
  description: "Subscription id owned by the authenticated peer.",
  schema: { type: "string", minLength: 1 },
};

const PEER_AUTH_401: ResponseSpec = {
  description: `Missing, invalid or replayed RFC 9421 HTTP signature, or unpinned key (\`${FEDERATION_REASON_HEADER}\` names the failure reason)`,
  mediaTypes: JSON_MEDIA,
};

const PEER_BLOCKED_OR_MTLS_403: ResponseSpec = {
  description: `Peer is on the operator block list (\`reason: "blocked"\`) or failed the additive per-peer mTLS check (\`${FEDERATION_REASON_HEADER}\`)`,
  mediaTypes: JSON_MEDIA,
};

const PEER_OWNERSHIP_OR_GATE_403: ResponseSpec = {
  description: `Peer is blocked, failed the additive per-peer mTLS check (\`${FEDERATION_REASON_HEADER}\`), or the subscription belongs to another peer`,
  mediaTypes: JSON_MEDIA,
};

const DISABLED_404: ResponseSpec = {
  description: "Federation is disabled on this instance",
  mediaTypes: JSON_MEDIA,
};

/** The federation service API version: it changes with the HTTP contract, not with each release. */
export const API_VERSION = "1.0.0";

/**
 * Every HTTP route registered by `build()` in `services/federation/src/server.ts`
 * (and its modular registrars) when federation is enabled.
 */
export const FEDERATION_ROUTES: readonly FederationRoute[] = [
  {
    method: "GET",
    path: "/status",
    operationId: "getStatus",
    summary:
      'Service liveness probe returning `{ status: "ok", service: "openconditions-federation-api", federation: boolean }`. Available whether federation is enabled or disabled.',
    security: PUBLIC_SECURITY,
    responses: {
      "200": {
        description: "Service is healthy",
        mediaTypes: JSON_MEDIA,
      },
    },
  },
  {
    method: "GET",
    path: "/status/journal",
    operationId: "getJournalStatus",
    summary:
      "Reports the federation outbox journal's epoch and transaction-fence lag (`{ epoch, heldSince, lagSec }`) without disclosing database session or application names.",
    security: PUBLIC_SECURITY,
    responses: {
      "200": {
        description: "Journal epoch and fence lag",
        mediaTypes: JSON_MEDIA,
      },
      "404": DISABLED_404,
    },
  },
  {
    method: "GET",
    path: ACTOR_WELL_KNOWN_PATH,
    operationId: "getActorDocument",
    summary:
      "Public self-describing Actor document for this instance: instance ID, W3C Multikey public keys (with rotation endorsements, never private key material), peer endpoint URLs, coverage, licence, trust tier and build-derived capabilities.",
    security: PUBLIC_SECURITY,
    responses: {
      "200": {
        description: "Instance Actor document",
        mediaTypes: JSON_MEDIA,
      },
      "404": DISABLED_404,
    },
  },
  {
    method: "GET",
    path: PEERS_WELL_KNOWN_PATH,
    operationId: "listPeers",
    summary:
      "Public metadata of this instance's declared peers (`{ peers }`), omitting private `subscribe` and `pull` directives.",
    security: PUBLIC_SECURITY,
    responses: {
      "200": {
        description: "Declared peer records",
        mediaTypes: JSON_MEDIA,
      },
      "404": DISABLED_404,
    },
  },
  {
    method: "GET",
    path: "/peer/outbox",
    operationId: "readOutbox",
    summary:
      "Pull-side peer exchange over the append-only outbox journal using a gap-free composite `(txid, seq)` cursor. " +
      "Optionally authenticated: an unsigned request reads the public Tier-0 window (per-IP rate-limited); a signed pinned peer gets its pinned tier's window; a present-but-invalid signature answers 401. " +
      "Responses (200 and 304) are RFC-9421-signed and request-bound, carrying an `ETag` derived from the snapshot frontier. " +
      "When settled entries exist strictly after `after` prior to the served floor, the 200 page sets `beyondWindow: true` and includes `archive` (the static archive manifest with per-class file SHA-256 hashes) if a complete archive has been built.",
    security: OPTIONAL_PEER_SECURITY,
    parameters: [
      ...OUTBOX_QUERY_PARAMETERS,
      {
        name: "If-None-Match",
        in: "header",
        required: false,
        description:
          "Weak/strong `ETag` from a previous outbox page; answers `304 Not Modified` (signed over `ETag`) when the snapshot frontier is unchanged.",
        schema: { type: "string" },
      },
    ],
    responses: {
      "200": {
        description:
          "RFC-9421-signed outbox `OrderedCollectionPage` (`ETag`, `Content-Digest`, `Signature`, `Signature-Input`)",
        mediaTypes: JSON_MEDIA,
      },
      "304": {
        description:
          "Not Modified — snapshot frontier matches `If-None-Match` (signed over `ETag`)",
      },
      "400": {
        description: "Malformed or unknown query parameter (fail-closed)",
        mediaTypes: JSON_MEDIA,
      },
      "401": {
        description: `Present RFC 9421 signature failed verification or named an unpinned key (\`${FEDERATION_REASON_HEADER}\`)`,
        mediaTypes: JSON_MEDIA,
      },
      "403": PEER_BLOCKED_OR_MTLS_403,
      "404": DISABLED_404,
      "429": {
        description: `Outbox rate limit exceeded (\`Retry-After\`, \`${FEDERATION_REASON_HEADER}: rate-limited\`)`,
        mediaTypes: JSON_MEDIA,
      },
    },
  },
  {
    method: "GET",
    path: "/peer/backfill",
    operationId: "readBackfill",
    summary:
      "Authenticated, trust-tier-bounded history read over the outbox journal (same composite `(txid, seq)` cursor and filters as `/peer/outbox`, with a lower time floor determined from the pinned peer record). " +
      "When settled entries exist strictly after `after` prior to the served floor, the RFC-9421-signed 200 page sets `beyondWindow: true` and includes `archive` (the static archive manifest with per-class file SHA-256 hashes) if a complete archive has been built.",
    security: PEER_SECURITY,
    parameters: OUTBOX_QUERY_PARAMETERS,
    responses: {
      "200": {
        description:
          "RFC-9421-signed backfill `OrderedCollectionPage` (`Content-Digest`, `Signature`, `Signature-Input`)",
        mediaTypes: JSON_MEDIA,
      },
      "400": {
        description: "Malformed or unknown query parameter (fail-closed)",
        mediaTypes: JSON_MEDIA,
      },
      "401": PEER_AUTH_401,
      "403": PEER_BLOCKED_OR_MTLS_403,
      "404": DISABLED_404,
      "429": {
        description: `Backfill rate limit exceeded (\`Retry-After\`, \`${FEDERATION_REASON_HEADER}: rate-limited\`)`,
        mediaTypes: JSON_MEDIA,
      },
    },
  },
  {
    method: "POST",
    path: "/peer/inbox",
    operationId: "deliverInboxPage",
    summary:
      "Signed webhook delivery target (the federation trust boundary). " +
      "Requires an RFC-9421-signed `OrderedCollectionPage` of outbox entries from a pinned peer whose capabilities have been verified. " +
      "Malformed or unauthorized individual items are skip-and-reported (never blocking valid entries in the same page) so the peer can advance its cursor on `maxCursor`.",
    security: PEER_SECURITY,
    requestBody: {
      description:
        "Signed `OrderedCollectionPage` of federation outbox entries (`orderedItems` array), covered by `Content-Digest` and RFC 9421 `Signature`.",
      required: true,
      mediaType: FEDERATION_JSON,
      schema: {
        type: "object",
        required: ["orderedItems"],
        properties: {
          type: { type: "string" },
          epoch: { type: "string" },
          highWaterMark: COMPOSITE_CURSOR_SCHEMA,
          orderedItems: {
            type: "array",
            items: { type: "object" },
            description: "Outbox entries delivered from the peer.",
          },
        },
      },
    },
    responses: {
      "200": {
        description: "Page ingestion result (accepted/skipped items and `maxCursor`)",
        mediaTypes: JSON_MEDIA,
      },
      "400": {
        description: "Invalid JSON, missing `orderedItems` array, or malformed page structure",
        mediaTypes: JSON_MEDIA,
      },
      "401": PEER_AUTH_401,
      "403": PEER_BLOCKED_OR_MTLS_403,
      "404": DISABLED_404,
      "429": {
        description: `Inbox rate limit exceeded (\`Retry-After\`, \`${FEDERATION_REASON_HEADER}: rate-limited\`)`,
        mediaTypes: JSON_MEDIA,
      },
      "503": {
        description: `Peer capabilities not yet verified against its Actor document (\`Retry-After: 60\`, \`${FEDERATION_REASON_HEADER}: capabilities-unknown\`)`,
        mediaTypes: JSON_MEDIA,
      },
    },
  },
  {
    method: "POST",
    path: "/peer/subscriptions",
    operationId: "createSubscription",
    summary:
      `Creates a peer subscription with a ${SUBSCRIPTION_LEASE_SEC}-second lease (renewed by PATCH). ` +
      "Push modes (`webhook`, `sse`) require a narrow filter (no firehose), observations require explicit `properties`, and `webhook` requires a public HTTPS `inboxUrl`.",
    security: PEER_SECURITY,
    requestBody: {
      description: "Subscription filter, delivery mode and optional webhook target.",
      required: true,
      mediaType: FEDERATION_JSON,
      schema: {
        type: "object",
        properties: {
          filter: SUBSCRIPTION_FILTER_SCHEMA,
          deliveryMode: {
            type: "string",
            enum: [...DELIVERY_MODES],
            default: "pull",
            description: "Delivery mode: `pull`, `webhook` or `sse` (default `pull`).",
          },
          inboxUrl: {
            type: "string",
            minLength: 1,
            format: "uri",
            description:
              "Public HTTPS webhook inbox URL (required for `webhook` delivery mode; plain HTTP is permitted only on the subscribing peer's own allowed private host).",
          },
          priorityOnly: {
            type: "boolean",
            default: true,
            description:
              "When true (default), the push channel delivers priority entries (closures, incidents and all deletes) only.",
          },
        },
        allOf: [
          schemaImplies(
            {
              type: "object",
              required: ["deliveryMode"],
              properties: {
                deliveryMode: { const: "webhook" },
              },
            },
            {
              required: ["filter", "inboxUrl"],
              properties: {
                filter: BOUNDED_FILTER_CONSTRAINT,
                inboxUrl: { type: "string", minLength: 1 },
              },
            },
          ),
          schemaImplies(
            {
              type: "object",
              required: ["deliveryMode"],
              properties: {
                deliveryMode: { const: "sse" },
              },
            },
            {
              required: ["filter"],
              properties: {
                filter: BOUNDED_FILTER_CONSTRAINT,
              },
            },
          ),
        ],
      },
    },
    responses: {
      "201": {
        description: "Created subscription with lease `expiresAt`",
        mediaTypes: JSON_MEDIA,
      },
      "400": {
        description: "Request body is not a valid JSON object",
        mediaTypes: JSON_MEDIA,
      },
      "401": PEER_AUTH_401,
      "403": PEER_BLOCKED_OR_MTLS_403,
      "404": DISABLED_404,
      "409": {
        description:
          "Peer already holds a subscription with this delivery target (`{ error, existingId }`)",
        mediaTypes: JSON_MEDIA,
      },
      "422": {
        description:
          "Invalid delivery mode, invalid or over-broad filter (with optional `recommended` narrower filter), or missing/non-public `inboxUrl`",
        mediaTypes: JSON_MEDIA,
      },
    },
  },
  {
    method: "GET",
    path: "/peer/subscriptions",
    operationId: "listSubscriptions",
    summary:
      "Lists all active (unexpired) subscriptions owned by the authenticated peer (`{ subscriptions }`).",
    security: PEER_SECURITY,
    responses: {
      "200": {
        description: "Peer's active subscriptions (`{ subscriptions }`)",
        mediaTypes: JSON_MEDIA,
      },
      "401": PEER_AUTH_401,
      "403": PEER_BLOCKED_OR_MTLS_403,
      "404": DISABLED_404,
    },
  },
  {
    method: "GET",
    path: "/peer/subscriptions/{id}",
    operationId: "getSubscription",
    summary: "Reads a single unexpired subscription owned by the authenticated peer.",
    security: PEER_SECURITY,
    parameters: [SUBSCRIPTION_ID_PARAM],
    responses: {
      "200": {
        description: "Subscription record",
        mediaTypes: JSON_MEDIA,
      },
      "401": PEER_AUTH_401,
      "403": PEER_OWNERSHIP_OR_GATE_403,
      "404": {
        description: "Subscription not found, lease expired, or federation disabled",
        mediaTypes: JSON_MEDIA,
      },
    },
  },
  {
    method: "PATCH",
    path: "/peer/subscriptions/{id}",
    operationId: "updateSubscription",
    summary:
      "Updates a peer-owned subscription's filter, delivery mode, `inboxUrl` or `priorityOnly` flag and renews its lease (`expiresAt`).",
    security: PEER_SECURITY,
    parameters: [SUBSCRIPTION_ID_PARAM],
    requestBody: {
      description: "Fields to update on the subscription.",
      required: true,
      mediaType: FEDERATION_JSON,
      schema: {
        type: "object",
        properties: {
          filter: SUBSCRIPTION_FILTER_SCHEMA,
          deliveryMode: { type: "string", enum: [...DELIVERY_MODES] },
          inboxUrl: { type: ["string", "null"], format: "uri" },
          priorityOnly: { type: "boolean" },
        },
        allOf: [
          schemaImplies(
            {
              type: "object",
              required: ["deliveryMode", "filter"],
              properties: {
                deliveryMode: { enum: ["webhook", "sse"] },
              },
            },
            {
              properties: {
                filter: BOUNDED_FILTER_CONSTRAINT,
              },
            },
          ),
          schemaImplies(
            {
              type: "object",
              required: ["deliveryMode", "inboxUrl"],
              properties: {
                deliveryMode: { const: "webhook" },
              },
            },
            {
              properties: {
                inboxUrl: { type: "string", minLength: 1, format: "uri" },
              },
            },
          ),
        ],
      },
    },
    responses: {
      "200": {
        description: "Updated subscription with renewed lease",
        mediaTypes: JSON_MEDIA,
      },
      "400": {
        description: "Request body is not a valid JSON object",
        mediaTypes: JSON_MEDIA,
      },
      "401": PEER_AUTH_401,
      "403": PEER_OWNERSHIP_OR_GATE_403,
      "404": {
        description: "Subscription not found, lease expired, or federation disabled",
        mediaTypes: JSON_MEDIA,
      },
      "409": {
        description:
          "Peer already holds another subscription with this delivery target (`{ error, existingId }`)",
        mediaTypes: JSON_MEDIA,
      },
      "422": {
        description:
          "Invalid delivery mode, invalid or over-broad filter, or missing/non-public `inboxUrl`",
        mediaTypes: JSON_MEDIA,
      },
    },
  },
  {
    method: "DELETE",
    path: "/peer/subscriptions/{id}",
    operationId: "deleteSubscription",
    summary: "Deletes a peer-owned subscription.",
    security: PEER_SECURITY,
    parameters: [SUBSCRIPTION_ID_PARAM],
    responses: {
      "204": {
        description: "Subscription deleted",
      },
      "401": PEER_AUTH_401,
      "403": PEER_OWNERSHIP_OR_GATE_403,
      "404": {
        description: "Subscription not found, lease expired, or federation disabled",
        mediaTypes: JSON_MEDIA,
      },
    },
  },
  {
    method: "GET",
    path: "/peer/stream",
    operationId: "streamSubscription",
    summary:
      "Authenticated Server-Sent Events (SSE) live channel scoped to an existing peer-owned subscription (inheriting its validated filter, `priorityOnly` flag and the peer's trust-tier time floor). " +
      "Emits an initial `event: journal` naming `{ epoch, cursor, cursorAhead? }`, followed by `event: record` and `event: liveness` frames (each carrying the composite `(txid, seq)` cursor as `id`) and periodic `: ping` heartbeats. " +
      "Reconnects resume after `after` (or `Last-Event-ID`).",
    security: PEER_SECURITY,
    parameters: [
      {
        name: "subscriptionId",
        in: "query",
        required: true,
        description:
          "Id of an unexpired subscription owned by the authenticated peer with a bounded push filter.",
        schema: { type: "string", minLength: 1 },
      },
      {
        name: "after",
        in: "query",
        required: false,
        description:
          'Composite `"<txid>.<seq>"` cursor to resume after (takes precedence over `Last-Event-ID` and the subscription\'s stored cursor).',
        schema: COMPOSITE_CURSOR_SCHEMA,
      },
      {
        name: "Last-Event-ID",
        in: "header",
        required: false,
        description:
          'Composite `"<txid>.<seq>"` cursor sent by EventSource reconnects when `after` is omitted.',
        schema: COMPOSITE_CURSOR_SCHEMA,
      },
    ],
    responses: {
      "200": {
        description: "SSE stream (`event: journal`, `event: record`, `event: liveness`)",
        mediaTypes: SSE_MEDIA,
      },
      "400": {
        description: "Missing `subscriptionId` or malformed `after`/`Last-Event-ID` cursor",
        mediaTypes: JSON_MEDIA,
      },
      "401": PEER_AUTH_401,
      "403": PEER_OWNERSHIP_OR_GATE_403,
      "404": {
        description: "Subscription not found, lease expired, or federation disabled",
        mediaTypes: JSON_MEDIA,
      },
      "422": {
        description: "The subscription filter is invalid or too broad for push",
        mediaTypes: JSON_MEDIA,
      },
    },
  },
  {
    method: "GET",
    path: STATE_PATH,
    operationId: "listRecordState",
    summary:
      "Lists live federation-eligible records of one class (`feature`, `situation` or `offer`) as `(id, revision, recordedAt)` in UTF-8 byte order of record id, for subscriber reconciliation after a journal epoch change or beyond-window cursor. " +
      "Not bounded by the peer's journal window; draws on the peer's journal-read rate budget and returns an RFC-9421-signed `RecordStatePage`.",
    security: PEER_SECURITY,
    parameters: [
      {
        name: "class",
        in: "query",
        required: true,
        description: `Record class to list (${RECORD_STATE_CLASSES.join(", ")}).`,
        schema: { type: "string", enum: [...RECORD_STATE_CLASSES] },
      },
      {
        name: "after",
        in: "query",
        required: false,
        description: `Record id (at most ${RECORD_ID_MAX_BYTES} UTF-8 bytes) to continue strictly after in UTF-8 byte order.`,
        schema: { type: "string", minLength: 1, maxLength: RECORD_ID_MAX_BYTES },
      },
      {
        name: "limit",
        in: "query",
        required: false,
        description: `Maximum rows to scan per page (clamped to [1, ${RECORD_STATE_PAGE_LIMIT}], default ${RECORD_STATE_PAGE_LIMIT}).`,
        schema: {
          type: "integer",
          minimum: 1,
          maximum: RECORD_STATE_PAGE_LIMIT,
          default: RECORD_STATE_PAGE_LIMIT,
        },
      },
      ...RECORD_FILTER_QUERY_PARAMETERS,
    ],
    responses: {
      "200": {
        description:
          "RFC-9421-signed `RecordStatePage` (`{ type, epoch, class, items, through?, next? }`)",
        mediaTypes: JSON_MEDIA,
      },
      "400": {
        description: "Invalid `class`, `after`, `limit` or filter parameter",
        mediaTypes: JSON_MEDIA,
      },
      "401": PEER_AUTH_401,
      "403": PEER_BLOCKED_OR_MTLS_403,
      "404": DISABLED_404,
      "429": {
        description: `Journal read rate limit exceeded (\`Retry-After\`, \`${FEDERATION_REASON_HEADER}: rate-limited\`)`,
        mediaTypes: JSON_MEDIA,
      },
    },
  },
  {
    method: "POST",
    path: RECORDS_PATH,
    operationId: "fetchRecords",
    summary:
      "Fetches the publisher's current outbox entry (`create` or `delete`) for up to " +
      `${RECORDS_MAX_IDS} named record ids of one class (\`feature\`, \`situation\` or \`offer\`), alongside \`unknown\`, \`unanswered\` (byte-budget overflow) and \`withheld\` id lists. ` +
      "Draws on the peer's journal-read rate budget and returns an RFC-9421-signed `RecordsPage`.",
    security: PEER_SECURITY,
    requestBody: {
      description: "Target record class and distinct record ids to fetch (no additional keys).",
      required: true,
      mediaType: FEDERATION_JSON,
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["class", "ids"],
        properties: {
          class: {
            type: "string",
            enum: [...RECORD_STATE_CLASSES],
            description: `Record class (${RECORD_STATE_CLASSES.join(", ")}).`,
          },
          ids: {
            type: "array",
            minItems: 1,
            maxItems: RECORDS_MAX_IDS,
            uniqueItems: true,
            items: {
              type: "string",
              minLength: 1,
              maxLength: RECORD_ID_MAX_BYTES,
            },
            description: `1 to ${RECORDS_MAX_IDS} distinct non-empty record ids (each at most ${RECORD_ID_MAX_BYTES} UTF-8 bytes).`,
          },
        },
      },
    },
    responses: {
      "200": {
        description:
          "RFC-9421-signed `RecordsPage` (`{ type, epoch, class, orderedItems, unknown, unanswered, withheld }`)",
        mediaTypes: JSON_MEDIA,
      },
      "400": {
        description: "Invalid JSON, unknown body field, invalid `class` or invalid/duplicate `ids`",
        mediaTypes: JSON_MEDIA,
      },
      "401": PEER_AUTH_401,
      "403": PEER_BLOCKED_OR_MTLS_403,
      "404": DISABLED_404,
      "429": {
        description: `Journal read rate limit exceeded (\`Retry-After\`, \`${FEDERATION_REASON_HEADER}: rate-limited\`)`,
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
 * The OpenAPI 3.1 document of the OpenConditions federation service:
 * instance discovery, pull outbox, backfill, signed webhook inbox,
 * subscriptions, SSE live stream and record-state reconciliation.
 */
export function openApiDocument() {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const route of FEDERATION_ROUTES) {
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
                [route.requestBody.mediaType ?? FEDERATION_JSON]: {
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
      title: "OpenConditions Federation API",
      version: API_VERSION,
      description:
        "Instance-to-instance federation over OpenConditions model records: public identity discovery (`/.well-known/openconditions/*`), " +
        "RFC-9421-signed outbox pull and tier-bounded backfill, signed webhook inbox delivery, peer subscriptions, SSE streaming and state reconciliation. " +
        "Federation is opt-in (`OPENCONDITIONS_FEDERATION_ENABLED=true`): when disabled, `GET /status` reports `federation: false` and federation endpoints answer 404. " +
        "All peer endpoints verify RFC 9421 HTTP Message Signatures tagged `" +
        FEDERATION_TAG +
        "` against pinned Ed25519 peer keys (with optional additive per-peer mTLS) and enforce public-scope egress.",
    },
    components: {
      securitySchemes: {
        httpSignature: {
          type: "apiKey",
          in: "header",
          name: "Signature",
          description:
            `RFC 9421 HTTP Message Signature (accompanied by \`Signature-Input\` and, for requests with bodies, RFC 9530 \`Content-Digest\`) ` +
            `tagged \`${FEDERATION_TAG}\` and signed with a pinned Ed25519 peer key over the configured logical \`@target-uri\`.`,
        },
        peerMtls: {
          type: "mutualTLS",
          description:
            "Optional per-peer mutual TLS client certificate verified on the TLS socket or forwarded via `OPENCONDITIONS_FEDERATION_CLIENT_CERT_HEADER` from a trusted proxy. Enforced additively alongside `httpSignature` for peers pinned with `mtlsRequired: true`; never substitutes for signing.",
        },
      },
    },
    paths,
  };
}
