import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { inject } from "vitest";
import type { PostgisProfile } from "./profile.js";

/**
 * Disposable databases for the integration suites. One PostGIS server per run
 * holds a migrated template (the root Vitest global setup starts it); each
 * suite clones its own database from that template and drops it on close.
 * Test-only: no runtime module imports this package.
 */

export {
  assertPostgisProfile,
  POSTGIS_IMAGES,
  type PostgisProfile,
  postgisProfile,
  runsProfile,
} from "./profile.js";

export {
  type GuardedChange,
  type GuardedTable,
  guardPublications,
  type Omission,
  type PublicationGuard,
} from "./publication-guard.js";

export { type StoredPermissions, setPermissions, storedPolicy } from "./source-policy.js";
export { trustedClock } from "./trusted-clock.js";

/** The shared server, as the global setup provides it to every suite. */
export interface SharedPostgis {
  profile: PostgisProfile;
  /** A superuser connection to the server's maintenance database. */
  adminUrl: string;
  /** The migrated database every suite clones. */
  template: string;
}

declare module "vitest" {
  export interface ProvidedContext {
    postgis: SharedPostgis;
  }
}

export interface TestDatabase {
  sql: postgres.Sql;
  url: string;
  close(): Promise<void>;
}

export interface TestDatabaseOptions {
  /** Pool options of the returned client. */
  pool?: postgres.Options<Record<string, postgres.PostgresType>>;
  /** Start from an empty database rather than the migrated template. */
  empty?: boolean;
  /**
   * Start from what this one holds now, as a backup of it restored into a new
   * database does. Every session in it is ended for that.
   */
  copyOf?: TestDatabase;
}

/** A login role on the shared server, as a service's own database role. */
export interface TestRole {
  name: string;
  /** The test database's URL, logging in as this role. */
  url: string;
  /** Drops the role; close every database it holds objects or grants in first. */
  drop(): Promise<void>;
}

/**
 * A login role with no privileges beyond PUBLIC's, for testing what a
 * service's own role may do in `database`. Roles belong to the whole server,
 * so each gets a unique name.
 */
export async function createTestRole(database: TestDatabase): Promise<TestRole> {
  const shared = inject("postgis");
  if (!shared) throw new Error("No shared PostGIS server: run the integration Vitest project");
  const name = `r_${randomUUID().replaceAll("-", "")}`;
  const password = randomUUID().replaceAll("-", "");
  await administer(shared.adminUrl, (admin) =>
    admin.unsafe(`CREATE ROLE "${name}" LOGIN PASSWORD '${password}'`),
  );
  return {
    name,
    url: roleUrl(database, name, password),
    async drop() {
      await administer(shared.adminUrl, (admin) => admin.unsafe(`DROP ROLE IF EXISTS "${name}"`));
    },
  };
}

/**
 * A secrets key (`OPENCONDITIONS_SECRETS_KEY`) for the services' test
 * environments: 64 hexadecimal characters, as an operator generates with
 * `openssl rand -hex 32`. It seals only throwaway test data.
 */
export const TEST_SECRETS_KEY = "5ec7e75ec7e75ec7e75ec7e75ec7e75ec7e75ec7e75ec7e75ec7e75ec7e75ec7";

/**
 * The rows of `conditions.<table>` as `pg_dump` writes them: the text output
 * of `COPY … TO STDOUT`, bytea columns in hex. A test searches it for a
 * secret, in clear and as hex, to show a backup does not hold it.
 */
export async function dumpTable(sql: postgres.Sql, table: string): Promise<string> {
  const chunks: Buffer[] = [];
  const stream = await sql.unsafe(`COPY "conditions"."${table}" TO STDOUT`).readable();
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks).toString("utf8");
}

/** Whether `dump` holds `secret`, in clear or as the hex `pg_dump` writes bytea in. */
export function dumpHolds(dump: string, secret: Uint8Array | string): boolean {
  const bytes = typeof secret === "string" ? Buffer.from(secret, "utf8") : Buffer.from(secret);
  return dump.includes(bytes.toString("utf8")) || dump.includes(bytes.toString("hex"));
}

/** OpenMapX's traffic tile owner cannot log in. */
export const TILES_OWNER_ROLE = "openmapx_tiles_owner";

/** The contributions service's login on the throwaway test server. */
export const CONTRIBUTIONS_ROLE = "openconditions_contributions";
/** The contributions role's password on the throwaway test server. */
const CONTRIBUTIONS_PASSWORD = "contributions";

/** The federation service's login on the throwaway test server. */
export const FEDERATION_ROLE = "openconditions_federation";
/** The federation role's password on the throwaway test server. */
const FEDERATION_PASSWORD = "federation";

/**
 * Creates the roles the custom migration grants to, as an operator creates
 * them. The global setup calls it once, after migrating the template, so a
 * clone of the template holds no grants to them; a suite that tests the
 * grants migrates an empty database.
 */
export async function createGranteeRoles(adminUrl: string): Promise<void> {
  await administer(adminUrl, (admin) =>
    admin.unsafe(`
      CREATE ROLE ${TILES_OWNER_ROLE} NOLOGIN NOINHERIT;
      CREATE ROLE ${CONTRIBUTIONS_ROLE} LOGIN PASSWORD '${CONTRIBUTIONS_PASSWORD}';
      CREATE ROLE ${FEDERATION_ROLE} LOGIN PASSWORD '${FEDERATION_PASSWORD}';
    `),
  );
}

function roleUrl(database: TestDatabase, name: string, password: string): string {
  const url = new URL(database.url);
  url.username = name;
  url.password = password;
  return url.toString();
}

/** `database`'s URL, logging in as the contributions service's role. */
export function contributionsRoleUrl(database: TestDatabase): string {
  return roleUrl(database, CONTRIBUTIONS_ROLE, CONTRIBUTIONS_PASSWORD);
}

/** `database`'s URL, logging in as the federation service's role. */
export function federationRoleUrl(database: TestDatabase): string {
  return roleUrl(database, FEDERATION_ROLE, FEDERATION_PASSWORD);
}

/**
 * Installs the PostGIS extension on a disposable test database before
 * `runMigrations()` runs. Production deployments get PostGIS from the platform
 * or a superuser ahead of time; the migrator never runs `CREATE EXTENSION`.
 */
export async function ensurePostgis(url: string): Promise<void> {
  await administer(url, (sql) => sql`CREATE EXTENSION IF NOT EXISTS postgis`);
}

async function administer<T>(adminUrl: string, run: (admin: postgres.Sql) => Promise<T>) {
  const admin = postgres(adminUrl, { max: 1, onnotice: () => {} });
  try {
    return await run(admin);
  } finally {
    await admin.end();
  }
}

/**
 * A fresh database on the shared server: a clone of the migrated template, a
 * copy with `copyOf`, or empty with `empty`. Closing ends its pool and drops it.
 */
export async function createTestDatabase(options: TestDatabaseOptions = {}): Promise<TestDatabase> {
  const shared = inject("postgis");
  if (!shared) throw new Error("No shared PostGIS server: run the integration Vitest project");
  if (options.copyOf) return copyTestDatabase(options.copyOf, options);
  return cloneDatabase(shared.adminUrl, options.empty ? "template0" : shared.template, options);
}

/**
 * A copy of a test database as it is now, as a backup restored elsewhere
 * is one. Its sessions are ended for it; its pool opens new ones by itself.
 */
export async function copyTestDatabase(
  { url }: TestDatabase,
  options: Pick<TestDatabaseOptions, "pool"> = {},
): Promise<TestDatabase> {
  const shared = inject("postgis");
  if (!shared) throw new Error("No shared PostGIS server: run the integration Vitest project");
  const name = new URL(url).pathname.slice(1);
  await administer(
    shared.adminUrl,
    (admin) => admin`
      SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity WHERE datname = ${name}`,
  );
  return cloneDatabase(shared.adminUrl, name, options);
}

async function cloneDatabase(
  adminUrl: string,
  template: string,
  options: TestDatabaseOptions,
): Promise<TestDatabase> {
  const name = `t_${randomUUID().replaceAll("-", "")}`;
  await administer(adminUrl, (admin) =>
    admin.unsafe(`CREATE DATABASE "${name}" TEMPLATE "${template}"`),
  );
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  const sql = postgres(url.toString(), { max: 4, onnotice: () => {}, ...options.pool });
  return {
    sql,
    url: url.toString(),
    async close() {
      try {
        await sql.end();
      } finally {
        await administer(adminUrl, (admin) =>
          admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`),
        );
      }
    },
  };
}

/** When the polls of a source were accepted, and by which intervals. What is left out stays as it was. */
export interface Accepted {
  /** Of one part, where it differs from the rest: null for one that never was. */
  readings?: string | Date | null;
  offers?: string | Date | null;
  records?: string | Date | null;
  /** The interval its readings are counted by, and the one everything else is. */
  cadenceSec?: number;
  slowestSec?: number;
  /** For how long its readings are fused with others. */
  windowSec?: number;
}

/**
 * Has the polls of a source that a suite never polls accepted at `at`, as far as readers,
 * the sweep and peers can tell: an endpoint for each part (`conditions.source_endpoint`),
 * and its last success.
 */
export async function acceptSource(
  sql: postgres.Sql | postgres.TransactionSql,
  source: string,
  at: string | Date,
  given: Accepted = {},
): Promise<void> {
  await sql`
    INSERT INTO conditions.source_status (source, last_success_at, last_network_success_at)
    VALUES (${source}, ${at}, ${at})
    ON CONFLICT (source) DO UPDATE SET last_success_at = excluded.last_success_at,
      last_network_success_at = excluded.last_network_success_at`;
  // What an admission made of its own endpoints goes: the suite speaks for all of the source.
  await sql`DELETE FROM conditions.source_endpoint
             WHERE source_id = ${source} AND role NOT IN ('live', 'prices', 'register')`;
  const { cadenceSec, slowestSec = cadenceSec, windowSec } = given;
  for (const [role, part, leastSec, intervalSec] of [
    ["live", "readings", 1800, cadenceSec],
    ["prices", "offers", 3600, slowestSec],
    ["register", "records", 3600, slowestSec],
  ] as const) {
    const until = sql(`${part}_until`);
    const when = given[part] === undefined ? at : given[part];
    const [held] = await sql<{ stands: number; fresh: number | null; cadence: number }[]>`
      SELECT extract(epoch FROM ${until} - accepted_at)::float8 AS stands,
             extract(epoch FROM fresh_until - accepted_at)::float8 AS fresh, cadence_sec AS cadence
        FROM conditions.source_endpoint
       WHERE source_id = ${source} AND role = ${role} AND accepted_at IS NOT NULL`;
    const stands =
      intervalSec === undefined ? (held?.stands ?? leastSec) : Math.max(leastSec, 2 * intervalSec);
    const after = (sec: number) =>
      when === null
        ? sql`'epoch'::timestamptz`
        : sql`${when}::timestamptz + make_interval(secs => ${sec})`;
    const fresh = part === "readings" ? after(windowSec ?? held?.fresh ?? 900) : sql`NULL`;
    await sql`
      INSERT INTO conditions.source_endpoint AS e
        (source_id, role, request, confirms, ${until}, fresh_until, accepted_at, accepted_attempt, cadence_sec)
      VALUES (${source}, ${role}, 'test', ${part === "readings"}, ${after(stands)}, ${fresh}, ${when},
              ${when === null ? null : 0}, ${cadenceSec ?? held?.cadence ?? 300})
      ON CONFLICT (source_id, role) DO UPDATE SET ${until} = excluded.${until},
        fresh_until = excluded.fresh_until, accepted_at = excluded.accepted_at,
        accepted_attempt = excluded.accepted_attempt, cadence_sec = excluded.cadence_sec`;
  }
}
