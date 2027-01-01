import {
  ACTOR_WELL_KNOWN_PATH,
  type ContractMessage,
  contractSchemas,
  DEFAULT_MIN_EVIDENCE_TIER,
  EVIDENCE_TIERS,
  FEDERATION_JSON,
  FEDERATION_REASON_HEADER,
  FEDERATION_TAG,
  OUTBOX_DEFAULT_LIMIT,
  OUTBOX_MAX_LIMIT,
  PEERS_WELL_KNOWN_PATH,
} from "@openconditions/federation";
import { RECORD_CLASSES } from "@openconditions/model";
import { PULL_ROUTES } from "./pull-routes.js";

/** HTTP method of a route in the federation service. */
type HttpMethod = "GET" | "POST";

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
  /** The contract message the answer is. */
  message?: ContractMessage;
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

const NO_SCOPES: readonly string[] = Object.freeze([]);
const PUBLIC_SECURITY = Object.freeze([Object.freeze({})]);
const PEER_SECURITY = Object.freeze([
  Object.freeze({ httpSignature: NO_SCOPES }),
  Object.freeze({ httpSignature: NO_SCOPES, peerMtls: NO_SCOPES }),
]);
const OPTIONAL_PEER_SECURITY = Object.freeze([...PUBLIC_SECURITY, ...PEER_SECURITY]);

const COMPOSITE_CURSOR_SCHEMA: Record<string, unknown> = {
  type: "string",
  pattern: "^(0|[1-9]\\d{0,19})\\.(0|[1-9]\\d{0,15})$",
};

/** The record classes that have entries in the outbox. */
const EVENT_CLASSES = RECORD_CLASSES.filter((cls) => cls !== "observation");

/** `RecordFilter` query parameters accepted by `/peer/outbox`. */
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
    description: `Comma-separated record class allow-list (${EVENT_CLASSES.join(", ")}). A reading has no entry.`,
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
];

/** Query parameters of `GET /peer/outbox` (unknown keys are rejected with 400). */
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

const PEER_AUTH_401: ResponseSpec = {
  description: `Missing, invalid or replayed RFC 9421 HTTP signature, or unpinned key (\`${FEDERATION_REASON_HEADER}\` names the failure reason)`,
  mediaTypes: JSON_MEDIA,
};

const PEER_BLOCKED_OR_MTLS_403: ResponseSpec = {
  description: `Peer is on the operator block list (\`reason: "blocked"\`) or failed the additive per-peer mTLS check (\`${FEDERATION_REASON_HEADER}\`)`,
  mediaTypes: JSON_MEDIA,
};

const DISABLED_404: ResponseSpec = {
  description: "Federation is disabled on this instance",
  mediaTypes: JSON_MEDIA,
};

/** One pull route: a signed message of the contract, answered by another or by a refusal. */
function pullRoute(
  path: string,
  operationId: string,
  [request, answer]: readonly [ContractMessage, ContractMessage],
  summary: string,
  { grantBound }: { grantBound: boolean },
): FederationRoute {
  return {
    method: "POST",
    path,
    operationId,
    summary,
    security: PEER_SECURITY,
    requestBody: {
      description: `A \`${request}\`, covered by \`Content-Digest\` and the signature.`,
      required: true,
      mediaType: FEDERATION_JSON,
      schema: { $ref: `#/components/schemas/${request}` },
    },
    responses: {
      "200": { description: `Signed \`${answer}\``, mediaTypes: JSON_MEDIA, message: answer },
      "400": {
        description: "Not JSON, another protocol version, or not the message this route takes",
        mediaTypes: JSON_MEDIA,
      },
      "401": PEER_AUTH_401,
      "403": {
        description: `Peer is blocked, failed the per-peer mTLS check (\`${FEDERATION_REASON_HEADER}\`), or the message names two other instances`,
        mediaTypes: JSON_MEDIA,
      },
      "404": DISABLED_404,
      ...(grantBound
        ? {
            "409": {
              description: "Signed `GrantRefusal`: the grant named does not carry the request now",
              mediaTypes: JSON_MEDIA,
              message: "GrantRefusal" as const,
            },
          }
        : {}),
      "429": {
        description:
          answer === "ChecksAnswer" || answer === "ControlsPage"
            ? `Rate limit exceeded (\`Retry-After\`, \`${FEDERATION_REASON_HEADER}: rate-limited\`)`
            : `\`${FEDERATION_REASON_HEADER}\` is \`rate-limited\` or \`delivery-day-spent\` with \`Retry-After\` in seconds, or \`delivery-too-large\` if the response exceeds the full daily limit.`,
        mediaTypes: JSON_MEDIA,
      },
      ...(grantBound && answer !== "ControlsPage"
        ? {
            "503": {
              description: "Too many pages are being read (`Retry-After`)",
              mediaTypes: JSON_MEDIA,
            },
          }
        : {}),
    },
  };
}

const PULL_ROUTE_SPECS: readonly FederationRoute[] = [
  pullRoute(
    PULL_ROUTES.products,
    "listProducts",
    ["ProductsRequest", "ProductsPage"],
    "Lists the sources the peer could be granted, with the classes each publishes and those whose events are journalled.",
    { grantBound: false },
  ),
  pullRoute(
    PULL_ROUTES.grants,
    "requestGrants",
    ["GrantsRequest", "GrantsAnswer"],
    "Brings what the peer holds here to the selections it names: each is granted or refused by name, and a grant none of them names again is released.",
    { grantBound: false },
  ),
  pullRoute(
    PULL_ROUTES.checks,
    "checkGrants",
    ["ChecksRequest", "ChecksAnswer"],
    "Says for each grant whether what the peer last read still answers for the present, with the polls that prove it, and whether erasures or events wait. Builds no page.",
    { grantBound: false },
  ),
  pullRoute(
    PULL_ROUTES.controls,
    "readControls",
    ["ControlsRequest", "ControlsPage"],
    "Reads the erasures that concern a grant, also one that ended. They are to be applied before anything else.",
    { grantBound: true },
  ),
  pullRoute(
    PULL_ROUTES.current,
    "readCurrent",
    ["CurrentRequest", "CurrentPage"],
    "Reads one page of what holds now under a grant: everything, or what changed since the peer's last finished walk.",
    { grantBound: true },
  ),
  pullRoute(
    PULL_ROUTES.events,
    "readEvents",
    ["EventsRequest", "EventsPage"],
    "Reads one page of a source's ordered events under a grant, naming every stretch that is missing.",
    { grantBound: true },
  ),
];

/** The federation service API version: it changes with the HTTP contract, not with each release. */
export const API_VERSION = "2.0.0";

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
      "Public metadata of this instance's declared peers (`{ peers }`), omitting the private `receive` and `offer` directives.",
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
      "Public events in source order using a composite `(txid, seq)` cursor. Handle a trailing `gap` by resetting journal state before saving the cursor. An `exit` removes a record from this filter only. " +
      "Optionally authenticated: an unsigned request reads the public Tier-0 window (per-IP rate-limited); a signed pinned peer gets its pinned tier's window; a present-but-invalid signature answers 401. " +
      "Responses (200 and 304) are RFC-9421-signed and request-bound, carrying an `ETag` derived from the frontier and the page contents. " +
      "When settled entries exist strictly after `after` prior to the served floor, the 200 page sets `beyondWindow: true` and includes `archive` (the static archive manifest with per-class file SHA-256 hashes) if a complete archive has been built.",
    security: OPTIONAL_PEER_SECURITY,
    parameters: [
      ...OUTBOX_QUERY_PARAMETERS,
      {
        name: "If-None-Match",
        in: "header",
        required: false,
        description:
          "Exact `ETag` from a previous outbox page. An unchanged page returns `304 Not Modified` signed over `ETag`.",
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
  ...PULL_ROUTE_SPECS,
];

function serializeResponses(
  responses: Readonly<Record<string, ResponseSpec>>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [status, spec] of Object.entries(responses)) {
    out[status] = {
      description: spec.description,
      ...(spec.mediaTypes && spec.mediaTypes.length > 0
        ? {
            content: Object.fromEntries(
              spec.mediaTypes.map((type) => [
                type,
                spec.message === undefined
                  ? {}
                  : { schema: { $ref: `#/components/schemas/${spec.message}` } },
              ]),
            ),
          }
        : {}),
    };
  }
  return out;
}

/**
 * The OpenAPI 3.1 document of the OpenConditions federation service:
 * instance discovery, the public outbox and what peers pull under their grants.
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
        "the public outbox, and signed pulls of what holds now, of ordered events and of erasures under a grant. " +
        "Federation is opt-in (`OPENCONDITIONS_FEDERATION_ENABLED=true`): when disabled, `GET /status` reports `federation: false` and federation endpoints answer 404. " +
        "All peer endpoints verify RFC 9421 HTTP Message Signatures tagged `" +
        FEDERATION_TAG +
        "` against pinned Ed25519 peer keys (with optional additive per-peer mTLS) and enforce public-scope egress.",
    },
    components: {
      schemas: Object.fromEntries(contractSchemas()),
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
