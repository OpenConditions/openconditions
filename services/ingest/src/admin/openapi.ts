import { z } from "zod";
import { errorSchema } from "./contract.js";
import { ADMIN_BASE, ADMIN_ROUTES, type AdminRoute } from "./routes.js";

/** The header that names the instance a request is meant for. */
export const INSTANCE_HEADER = "openconditions-instance";

/** The shapes that have a name of their own, each once for the whole document. */
type Named = Record<string, unknown>;

/** A schema as OpenAPI takes it: what a caller may send, or may receive and has to tolerate more of. */
function schemaOf(schema: z.ZodType, named: Named): Record<string, unknown> {
  const json = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" });
  const {
    $schema: _,
    $defs = {},
    ...own
  } = JSON.parse(JSON.stringify(json).replaceAll('"#/$defs/', '"#/components/schemas/')) as Record<
    string,
    unknown
  > & { $defs?: Named };
  Object.assign(named, $defs);
  return own;
}

function parameters({ params, query }: AdminRoute, named: Named) {
  const of = (schema: z.ZodType | undefined, at: "path" | "query") => {
    const { properties = {}, required = [] } = (schema ? schemaOf(schema, named) : {}) as {
      properties?: Record<string, { description?: string }>;
      required?: string[];
    };
    return Object.entries(properties).map(([name, { description, ...rest }]) => ({
      name,
      in: at,
      required: at === "path" || required.includes(name),
      ...(description ? { description } : {}),
      schema: rest,
    }));
  };
  return [
    { $ref: "#/components/parameters/instance" },
    ...of(params, "path"),
    ...of(query, "query"),
  ];
}

const refused = (description: string) => ({
  description,
  content: { "application/json": { schema: { $ref: "#/components/schemas/Refusal" } } },
});

function operation(route: AdminRoute, named: Named) {
  const json = (schema: z.ZodType) => ({
    "application/json": { schema: schemaOf(schema, named) },
  });
  return {
    operationId: route.operationId,
    summary: route.summary,
    parameters: parameters(route, named),
    ...(route.body ? { requestBody: { required: true, content: json(route.body) } } : {}),
    ...(route.file
      ? {
          requestBody: {
            required: true,
            content: {
              "application/octet-stream": { schema: { type: "string", format: "binary" } },
            },
          },
        }
      : {}),
    responses: {
      "200": { description: "OK", content: json(route.response) },
      "400": refused("The request is malformed"),
      "401": refused("No management token, or another one"),
      "403": refused("It comes from a browser"),
      ...(route.params ? { "404": refused("There is nothing by that name") } : {}),
      "409": refused(
        "The state changed (stale), work is in progress (busy), or the service cannot verify an identical retry (conflict). Look up the original attempt before proceeding.",
      ),
      ...(route.body || route.file ? { "413": refused("The body is too large") } : {}),
      "421": refused("It names another instance, or none"),
      "422": refused("It asks for something that cannot be had; the message says what would help"),
      "429": refused("Too many requests; `Retry-After` says when to come back"),
      ...(route.failure === 502 ? { "502": refused("The publisher or provider refused") } : {}),
    },
  };
}

/** The administration API as an OpenAPI 3.1 document, generated from the routes the server has. */
export function adminApiDocument() {
  const paths: Record<string, Record<string, unknown>> = {};
  const named: Named = {};
  for (const route of ADMIN_ROUTES) {
    const path = `${ADMIN_BASE}${route.path}`;
    paths[path] = { ...paths[path], [route.method.toLowerCase()]: operation(route, named) };
  }
  const refusal = schemaOf(errorSchema, named);
  const schemas = Object.fromEntries(Object.entries(named).sort(([a], [b]) => (a < b ? -1 : 1)));
  return {
    openapi: "3.1.0",
    info: {
      title: "OpenConditions administration",
      version: "1",
      description:
        "Administers one OpenConditions instance, for a server of its operator: never for a browser, an extension or anything else that is not trusted with the whole instance. It is off unless the deployment sets a port for it. Every operation is the one the `instance` command has, with the same result. Every request carries the management token and names the instance it is meant for. No answer holds a credential or a token. Answers may gain fields; a breaking change gets another path.",
    },
    security: [{ managementToken: [] }],
    components: {
      securitySchemes: {
        managementToken: {
          type: "http",
          scheme: "bearer",
          description:
            "The instance's `OPENCONDITIONS_ADMIN_TOKEN`. It reads no records, and no other token administers.",
        },
      },
      parameters: {
        instance: {
          name: INSTANCE_HEADER,
          in: "header",
          required: true,
          description: "The id of the instance the request is meant for; any other refuses it.",
          schema: { type: "string" },
        },
      },
      schemas: { ...schemas, Refusal: refusal },
    },
    paths,
  };
}
