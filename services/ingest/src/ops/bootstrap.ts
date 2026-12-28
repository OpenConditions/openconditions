import { coreLog, grantConsumerRoles, strictCredential } from "@openconditions/core/server";
import { type Env, requireCredential } from "@openconditions/ingest-framework";
import postgres from "postgres";
import {
  CONTRIBUTIONS_ROLE,
  type DatabaseState,
  DEFAULT_POSTGIS_SCHEMA,
  FEDERATION_ROLE,
  INGEST_ROLE,
  type Plan,
  planBootstrap,
  type RequestedRole,
  type RoleState,
  scramVerifier,
} from "./bootstrap-plan.js";

const USAGE = `usage: bootstrap [--reset-password <role>]...
       bootstrap --check`;

const ADMIN_URL = "OPENCONDITIONS_ADMIN_DATABASE_URL";

/** The variable (or `<NAME>_FILE`) that holds each role's own connection. */
const ROLE_URLS = [
  { role: INGEST_ROLE, variable: "DATABASE_URL" },
  { role: CONTRIBUTIONS_ROLE, variable: "OPENCONDITIONS_CONTRIBUTIONS_DATABASE_URL" },
  { role: FEDERATION_ROLE, variable: "OPENCONDITIONS_FEDERATION_DATABASE_URL" },
] as const;

/** One service's connection, as the service itself is given it. */
interface ServiceLogin {
  role: string;
  url: string;
  password: string;
}

export interface BootstrapDeps {
  env: Env;
  out: (line: string) => void;
}

/** Each of these connects for one short session of its own. */
function connect(url: string): postgres.Sql {
  return postgres(url, { max: 1, onnotice: () => {}, connect_timeout: 30 });
}

/** A URL's user and password; an error never repeats the URL. */
function parseUrl(url: string, variable: string) {
  try {
    const parsed = new URL(url);
    return {
      user: decodeURIComponent(parsed.username),
      password: decodeURIComponent(parsed.password),
    };
  } catch {
    throw new Error(`${variable} is not a valid postgres:// URL`);
  }
}

function serviceLogins(env: Env): ServiceLogin[] {
  const logins: ServiceLogin[] = [];
  for (const { role, variable } of ROLE_URLS) {
    const url =
      role === INGEST_ROLE ? requireCredential(env, variable) : strictCredential(env, variable);
    if (url === undefined) continue;
    const { user, password } = parseUrl(url, variable);
    if (user !== role) throw new Error(`${variable} must log in as ${role}`);
    if (password === "") throw new Error(`${variable} holds no password`);
    logins.push({ role, url, password });
  }
  return logins;
}

/** Reads what the bootstrap decides on. Any login role may read all of it. */
export async function readDatabaseState(
  sql: postgres.Sql,
  roles: readonly string[],
): Promise<DatabaseState> {
  const [base] = await sql<
    {
      database: string;
      server_version: number;
      is_superuser: boolean;
      postgis_version: string | null;
      postgis_schema: string;
      schema_owner: string | null;
      foreign_relations: number;
      journal: number | null;
      public_connects: boolean;
      public_uses_postgis: boolean | null;
      default_path: string | null;
    }[]
  >`
    WITH ext AS (
      SELECT extversion, nspname FROM pg_extension e
      JOIN pg_namespace n ON n.oid = e.extnamespace WHERE extname = 'postgis'
    ), target AS (
      SELECT coalesce((SELECT nspname FROM ext), ${DEFAULT_POSTGIS_SCHEMA}) AS postgis_schema
    )
    SELECT current_database() AS database,
      current_setting('server_version_num')::int AS server_version,
      (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS is_superuser,
      (SELECT extversion FROM ext) AS postgis_version,
      target.postgis_schema,
      pg_get_userbyid(c.nspowner) AS schema_owner,
      (SELECT count(*)::int FROM pg_class r
        WHERE r.relnamespace = c.oid AND r.relowner <> c.nspowner) AS foreign_relations,
      (SELECT r.oid::int8::float8 FROM pg_class r
        WHERE r.relnamespace = c.oid AND r.relname = '__drizzle_migrations') AS journal,
      has_database_privilege('public', current_database(), 'CONNECT') AS public_connects,
      (SELECT has_schema_privilege('public', n.oid, 'USAGE') FROM pg_namespace n
        WHERE n.nspname = target.postgis_schema) AS public_uses_postgis,
      (SELECT substr(entry, length('search_path=') + 1)
        FROM pg_db_role_setting s, unnest(s.setconfig) AS entry
        WHERE s.setrole = 0 AND entry LIKE 'search_path=%'
          AND s.setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database())
      ) AS default_path
    FROM target LEFT JOIN pg_namespace c ON c.nspname = 'conditions'`;
  if (!base) throw new Error("the database answered no state");

  const defaultPath = base.default_path ?? undefined;
  const rows = await sql<
    {
      name: string;
      can_login: boolean;
      excessive: string[];
      search_path: string | null;
      can_connect: boolean;
      uses_postgis: boolean | null;
      has_grants: boolean | null;
    }[]
  >`
    SELECT r.rolname AS name, r.rolcanlogin AS can_login,
      array_remove(ARRAY[
        CASE WHEN r.rolsuper THEN 'SUPERUSER' END,
        CASE WHEN r.rolcreatedb THEN 'CREATEDB' END,
        CASE WHEN r.rolcreaterole THEN 'CREATEROLE' END,
        CASE WHEN r.rolreplication THEN 'REPLICATION' END,
        CASE WHEN r.rolbypassrls THEN 'BYPASSRLS' END], NULL) AS excessive,
      (SELECT substr(entry, length('search_path=') + 1)
        FROM pg_db_role_setting s LEFT JOIN pg_database d ON d.oid = s.setdatabase,
          unnest(s.setconfig) AS entry
        WHERE s.setrole = r.oid AND entry LIKE 'search_path=%'
          AND (s.setdatabase = 0 OR d.datname = current_database())
        ORDER BY s.setdatabase = 0 LIMIT 1) AS search_path,
      has_database_privilege(r.oid, current_database(), 'CONNECT') AS can_connect,
      (SELECT has_schema_privilege(r.oid, n.oid, 'USAGE') FROM pg_namespace n
        WHERE n.nspname = ${base.postgis_schema}) AS uses_postgis,
      (SELECT has_schema_privilege(r.oid, j.relnamespace, 'USAGE')
          AND has_table_privilege(r.oid, j.oid, 'SELECT')
        FROM pg_class j WHERE j.oid = ${base.journal}::int8::oid) AS has_grants
    FROM pg_roles r WHERE r.rolname = ANY(${[...roles]})`;
  const states = rows.map((row): [string, RoleState] => [
    row.name,
    {
      canLogin: row.can_login,
      excessive: row.excessive,
      searchPath: row.search_path ?? undefined,
      inheritedSearchPath: defaultPath,
      canConnect: row.can_connect,
      usesPostgisSchema: row.uses_postgis === true,
      hasServiceGrants: row.has_grants === true,
    },
  ]);
  return {
    database: base.database,
    serverVersion: base.server_version,
    isSuperuser: base.is_superuser,
    postgisVersion: base.postgis_version ?? undefined,
    postgisSchema: base.postgis_schema,
    defaults: {
      canConnect: base.public_connects,
      usesPostgisSchema: base.public_uses_postgis === true,
      inheritedSearchPath: defaultPath,
    },
    roles: new Map(states),
    schemaOwner: base.schema_owner ?? undefined,
    foreignRelations: base.foreign_relations,
    migrated: base.journal !== null,
  };
}

/** Applies every step in one transaction, so a refused one leaves nothing behind. */
async function applySteps(sql: postgres.Sql, plan: Plan): Promise<void> {
  await sql.begin(async (tx) => {
    for (const step of plan.steps) {
      try {
        for (const statement of step.statements) await tx.unsafe(statement);
      } catch (error) {
        throw new Error(
          `could not ${step.summary}: ${(error as Error).message} (this needs ${step.needs}); nothing was changed`,
        );
      }
    }
  });
}

/** Logs in as each service will, and reports what would stop it. */
async function checkLogins(
  logins: readonly ServiceLogin[],
  database: string,
  run: { refreshGrants: boolean },
): Promise<string[]> {
  const problems: string[] = [];
  for (const { role, url } of logins) {
    const sql = connect(url);
    try {
      const [row] = await sql<{ database: string; finds_postgis: boolean }[]>`
        SELECT current_database() AS database, to_regtype('geometry') IS NOT NULL AS finds_postgis`;
      if (row?.database !== database) {
        problems.push(`the URL of ${role} opens the database ${row?.database}, not ${database}`);
      } else if (!row.finds_postgis) {
        problems.push(`${role} does not find PostGIS through its search path`);
      } else if (role === INGEST_ROLE && run.refreshGrants) {
        await grantConsumerRoles(sql);
      }
    } catch (error) {
      const { code, message } = error as { code?: string; message: string };
      problems.push(
        code === "28P01"
          ? `the password in the URL of ${role} is not the role's: correct the URL, or run again with --reset-password ${role}`
          : `${role} cannot log in: ${message}`,
      );
    } finally {
      await sql.end();
    }
  }
  return problems;
}

interface Options {
  check: boolean;
  resetPasswords: string[];
}

function parseArgs(args: readonly string[], logins: readonly ServiceLogin[]): Options | undefined {
  if (args.length === 1 && args[0] === "--check") return { check: true, resetPasswords: [] };
  const resetPasswords: string[] = [];
  for (let i = 0; i < args.length; i += 2) {
    const role = args[i + 1];
    if (args[i] !== "--reset-password" || role === undefined) return undefined;
    if (!logins.some((login) => login.role === role)) {
      throw new Error(`--reset-password ${role}: no URL is set for that role`);
    }
    resetPasswords.push(role);
  }
  return { check: false, resetPasswords };
}

/** Runs the command and returns its exit code. */
export async function runBootstrap(
  args: readonly string[],
  { env, out }: BootstrapDeps,
): Promise<number> {
  const logins = serviceLogins(env);
  const options = parseArgs(args, logins);
  if (options === undefined) {
    out(USAGE);
    return 2;
  }
  const requested = logins.map(
    ({ role, password }): RequestedRole => ({
      name: role,
      verifier: scramVerifier(password),
      resetPassword: options.resetPasswords.includes(role),
    }),
  );
  const names = requested.map(({ name }) => name);
  // The check reads public catalogs only, so the ingest role can run it too.
  const adminUrl = options.check
    ? (strictCredential(env, ADMIN_URL) ?? requireCredential(env, "DATABASE_URL"))
    : requireCredential(env, ADMIN_URL);
  if (!options.check && names.includes(parseUrl(adminUrl, ADMIN_URL).user)) {
    throw new Error(`${ADMIN_URL} must not log in as a service's own role`);
  }

  const admin = connect(adminUrl);
  try {
    if (!options.check) {
      // The lock runMigrations() holds, so neither runs while the other does.
      await admin`SELECT pg_advisory_lock(hashtext('openconditions'), hashtext('migrations'))`;
    }
    const state = await readDatabaseState(admin, names);
    const plan = planBootstrap(state, requested);
    if (state.postgisVersion) {
      out(`found: PostGIS ${state.postgisVersion} in schema ${state.postgisSchema}`);
    }
    for (const problem of plan.problems) out(`problem: ${problem}`);

    if (options.check) {
      for (const { summary } of plan.steps) out(`missing: ${summary}`);
      if (plan.refreshGrants) out("missing: the service grants, given when ingest next starts");
      const existing = logins.filter(({ role }) => state.roles.has(role));
      const refused = await checkLogins(existing, state.database, { refreshGrants: false });
      for (const problem of refused) out(`problem: ${problem}`);
      const ready =
        plan.problems.length + plan.steps.length + refused.length === 0 && !plan.refreshGrants;
      out(ready ? `${state.database} is ready` : `${state.database} is not ready`);
      return ready ? 0 : 1;
    }

    if (plan.problems.length > 0) {
      out("nothing was changed");
      return 1;
    }
    await applySteps(admin, plan);
    for (const { summary } of plan.steps) out(`done: ${summary}`);
    const refused = await checkLogins(logins, state.database, plan);
    for (const problem of refused) out(`problem: ${problem}`);
    if (refused.length > 0) return 1;
    if (plan.refreshGrants) out("done: give the services their grants");
    out(`${state.database} is ready`);
    return 0;
  } finally {
    await admin.end();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runBootstrap(process.argv.slice(2), {
    env: process.env,
    out: (line) => process.stdout.write(`${line}\n`),
  })
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      // The message only: a driver error also carries its statement.
      coreLog.error(error instanceof Error ? error.message : "bootstrap failed");
      process.exitCode = 1;
    });
}
