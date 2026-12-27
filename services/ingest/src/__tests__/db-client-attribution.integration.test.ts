import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The federation service's pool options, from its source. A path built at run
 * time keeps that service's files out of this package's compilation.
 */
async function federationPools(): Promise<{
  federationPoolOptions(env: NodeJS.ProcessEnv): Record<string, unknown>;
  federationLockPoolOptions(): Record<string, unknown>;
}> {
  return import(resolve(import.meta.dirname, "../../../federation/src/db.ts"));
}

const { postgres } = vi.hoisted(() => ({
  postgres: vi.fn((_url: string, _options: unknown) => ({})),
}));
vi.mock("postgres", () => ({ default: postgres }));
vi.mock("@openconditions/ingest-framework", () => ({
  requireCredential: () => "postgres://fixture:fixture@unused.invalid/fixture",
}));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  postgres.mockClear();
});

function literal(node: ts.Node): unknown {
  if (ts.isStringLiteral(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (ts.isObjectLiteralExpression(node))
    return Object.fromEntries(
      node.properties.map((property) => {
        if (
          !ts.isPropertyAssignment(property) ||
          !(ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))
        )
          throw new Error("Only static constructor properties are allowed");
        return [property.name.text, literal(property.initializer)];
      }),
    );
  throw new Error("Client labels and pool settings must remain static literals");
}
function mainOptions(service: string) {
  const file = resolve(import.meta.dirname, `../../../${service}/src/main.ts`);
  const source = ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const options: unknown[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "postgres"
    )
      options.push(literal(node.arguments[1]!));
    ts.forEachChild(node, visit);
  };
  visit(source);
  return options;
}
const pool = { idle_timeout: 30, connect_timeout: 10 };
const serviceTimeouts = {
  statement_timeout: 30_000,
  lock_timeout: 10_000,
  idle_in_transaction_session_timeout: 60_000,
};
describe("database client attribution", () => {
  it("keeps separate writer, HTTP, maintenance and claims pools with bounded static startup names on primary", async () => {
    const { sql, apiSql, maintenanceSql, claimsSql } = await import("../db.js");
    expect(new Set([sql, apiSql, maintenanceSql, claimsSql]).size).toBe(4);
    expect(postgres).toHaveBeenCalledTimes(4);
    expect(postgres.mock.calls.map((call) => call[1])).toEqual([
      {
        ...pool,
        max: 4,
        connection: {
          application_name: "openconditions-ingest-writer",
          statement_timeout: 300_000,
          lock_timeout: 60_000,
          idle_in_transaction_session_timeout: 600_000,
        },
      },
      {
        ...pool,
        max: 3,
        connection: {
          application_name: "openconditions-ingest-api",
          statement_timeout: 20_000,
          lock_timeout: 5_000,
          idle_in_transaction_session_timeout: 60_000,
        },
      },
      {
        ...pool,
        max: 2,
        connection: {
          application_name: "openconditions-ingest-maintenance",
          statement_timeout: 3_600_000,
          lock_timeout: 5_000,
          idle_in_transaction_session_timeout: 900_000,
        },
      },
      {
        max: 1,
        idle_timeout: 0,
        max_lifetime: 0,
        connect_timeout: 10,
        connection: { application_name: "openconditions-ingest-claims" },
      },
    ]);
  });

  it("omits the API pool and tightens writer/maintenance caps in the feeds role", async () => {
    vi.stubEnv("OPENCONDITIONS_INGEST_ROLE", "feeds");
    const { sql, apiSql, maintenanceSql, claimsSql } = await import("../db.js");
    expect(apiSql).toBeUndefined();
    expect(new Set([sql, maintenanceSql, claimsSql]).size).toBe(3);
    expect(postgres).toHaveBeenCalledTimes(3);
    expect(postgres.mock.calls.map((call) => call[1])).toEqual([
      {
        ...pool,
        max: 3,
        connection: {
          application_name: "openconditions-ingest-writer",
          statement_timeout: 300_000,
          lock_timeout: 60_000,
          idle_in_transaction_session_timeout: 600_000,
        },
      },
      {
        ...pool,
        max: 1,
        connection: {
          application_name: "openconditions-ingest-maintenance",
          statement_timeout: 3_600_000,
          lock_timeout: 5_000,
          idle_in_transaction_session_timeout: 900_000,
        },
      },
      {
        max: 1,
        idle_timeout: 0,
        max_lifetime: 0,
        connect_timeout: 10,
        connection: { application_name: "openconditions-ingest-claims" },
      },
    ]);
  });

  it("keeps contributions-api startup options static without booting the service", () => {
    expect(mainOptions("contributions-api")).toEqual([
      {
        ...pool,
        max: 5,
        connection: { application_name: "openconditions-contributions-api", ...serviceTimeouts },
      },
    ]);
  });

  it("keeps federation startup options bounded with static application names", async () => {
    const { federationPoolOptions, federationLockPoolOptions } = await federationPools();
    expect(federationPoolOptions({})).toEqual({
      ...pool,
      max: 2,
      connection: { application_name: "openconditions-federation-api", ...serviceTimeouts },
    });
    expect(federationLockPoolOptions()).toMatchObject({
      max: 1,
      idle_timeout: 0,
      connect_timeout: 10,
      connection: { application_name: "openconditions-federation-lock" },
    });
  });

  it.skipIf(process.env["OPENCONDITIONS_RUN_ATTRIBUTION_TEST"] !== "1")(
    "exposes all configured names on an owned PostgreSQL 18 instance",
    async () => {
      const { GenericContainer, Wait } = await import("testcontainers");
      const actual = await vi.importActual<typeof import("postgres")>("postgres");
      const container = await new GenericContainer(
        "ghcr.io/baosystems/postgis:18-3.7@sha256:33dc892c3ec28845dd63e562cdfaef69c8b1aaa99abbde08faab3eee2b768974",
      )
        .withEnvironment({
          POSTGRES_DB: "attribution_test",
          POSTGRES_USER: "fixture",
          POSTGRES_PASSWORD: "fixture-only",
        })
        .withExposedPorts(5432)
        .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
        .start();
      const clients: ReturnType<typeof actual.default>[] = [];
      try {
        await import("../db.js");
        const { federationPoolOptions, federationLockPoolOptions } = await federationPools();
        const options = [
          ...postgres.mock.calls.map((call) => call[1]),
          ...mainOptions("contributions-api"),
          federationPoolOptions({}),
          federationLockPoolOptions(),
        ];
        const observed: string[] = [];
        for (const option of options) {
          const client = actual.default(
            `postgres://fixture:fixture-only@${container.getHost()}:${container.getMappedPort(5432)}/attribution_test`,
            option as Parameters<typeof actual.default>[1],
          );
          clients.push(client);
          const [row] =
            await client`SELECT application_name FROM pg_stat_activity WHERE pid = pg_backend_pid()`;
          observed.push(String(row!["application_name"]));
          const { max, idle_timeout } = option as { max: number; idle_timeout: number };
          expect(client.options.max).toBe(max);
          expect(client.options.idle_timeout).toBe(idle_timeout);
          expect(client.options.connect_timeout).toBe(10);
        }
        expect(observed.sort()).toEqual(
          [
            "openconditions-ingest-writer",
            "openconditions-ingest-api",
            "openconditions-ingest-maintenance",
            "openconditions-ingest-claims",
            "openconditions-contributions-api",
            "openconditions-federation-api",
            "openconditions-federation-lock",
          ].sort(),
        );
        const [version] =
          await clients[0]!`SELECT current_setting('server_version_num')::int AS version`;
        expect(Number(version!["version"])).toBeGreaterThanOrEqual(180000);
        expect(Number(version!["version"])).toBeLessThan(190000);
      } finally {
        try {
          await Promise.all(clients.map((client) => client.end({ timeout: 2 })));
        } finally {
          await container.stop();
        }
      }
    },
    120_000,
  );
});
