import type postgres from "postgres";

/** Minimal no-op SQL stub sufficient to boot `build()` and inspect registered routes. */
export function stubSql(): postgres.Sql {
  const query = async () => [];
  const fn = Object.assign(query, {
    unsafe: async () => [],
    json: (value: unknown) => value,
    begin: async <T>(cb: (tx: postgres.TransactionSql) => Promise<T>) =>
      cb(fn as unknown as postgres.TransactionSql),
  });
  return fn as unknown as postgres.Sql;
}

/** Extracts every registered `METHOD /path` from Fastify's route tree (excluding auto `HEAD`). */
export function registeredRoutes(app: {
  printRoutes(options: { commonPrefix: false }): string;
}): string[] {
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

export function fastifyUrl(openApiPath: string): string {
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

export function getOperation(
  doc: { paths: Record<string, unknown> },
  method: string,
  path: string,
): OperationDoc {
  const pathItem = doc.paths[path] as Record<string, OperationDoc> | undefined;
  const op = pathItem?.[method.toLowerCase()];
  if (op === undefined) throw new Error(`missing operation ${method} ${path}`);
  return op;
}
