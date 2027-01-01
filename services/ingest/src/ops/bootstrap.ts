import {
  appliedSchemaVersion,
  coreLog,
  expectedSchemaVersion,
  strictCredential,
} from "@openconditions/core/server";
import { requireCredential } from "@openconditions/ingest-framework";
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
import { CONTRIBUTIONS_GRANTS, FEDERATION_GRANTS, privileges } from "./consumer-grants.js";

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
  target: string;
  password: string;
}

export interface BootstrapDeps {
  env: NodeJS.ProcessEnv;
  out: (line: string) => void;
}

/** Only messages constructed here may be shown by the CLI. */
class BootstrapError extends Error {}

function connect(url: string): postgres.Sql {
  return postgres(url, { max: 1, onnotice: () => {}, connect_timeout: 30 });
}

/** A URL's user and password; an error never repeats the URL. */
function parseUrl(url: string, variable: string) {
  try {
    const parsed = new URL(url);
    // postgres.js accepts connection overrides in the query string. Validate
    // both modes against the same single, explicit destination.
    if (
      !["postgres:", "postgresql:"].includes(parsed.protocol) ||
      !parsed.hostname ||
      !parsed.username ||
      !parsed.password ||
      !parsed.pathname.slice(1) ||
      parsed.hash ||
      parsed.hostname.includes(",")
    ) {
      throw new Error();
    }
    for (const key of parsed.searchParams.keys()) {
      if (key === "sslmode" || key === "application_name") continue;
      // Do not echo arbitrary text from a credential, even a malformed key.
      const option =
        key === "channel_binding" ? "parameter channel_binding" : "this query parameter";
      throw new BootstrapError(`${variable} does not support ${option}`);
    }
    return {
      target: JSON.stringify([parsed.hostname, parsed.port || "5432", parsed.pathname]),
      database: decodeURIComponent(parsed.pathname.slice(1)),
      user: decodeURIComponent(parsed.username),
      password: decodeURIComponent(parsed.password),
    };
  } catch (error) {
    if (error instanceof BootstrapError) throw error;
    throw new BootstrapError(`${variable} is not a valid postgres:// URL`);
  }
}

function serviceLogins(env: NodeJS.ProcessEnv): ServiceLogin[] {
  const logins: ServiceLogin[] = [];
  for (const { role, variable } of ROLE_URLS) {
    const url =
      role === INGEST_ROLE ? requireCredential(env, variable) : strictCredential(env, variable);
    if (url === undefined) continue;
    const { user, password, target } = parseUrl(url, variable);
    if (user !== role) throw new BootstrapError(`${variable} must log in as ${role}`);
    if (password === "") throw new BootstrapError(`${variable} holds no password`);
    logins.push({ role, url, password, target });
  }
  return logins;
}

/** Reads what the bootstrap decides on. Any login role may read all of it. */
async function readDatabaseState(
  sql: postgres.Sql | postgres.TransactionSql,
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
      can_set: boolean;
      owns_membership: boolean;
      self_grant: string | null;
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
      current_setting('createrole_self_grant', true) AS self_grant,
      (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS is_superuser,
      (SELECT extversion FROM ext) AS postgis_version,
      target.postgis_schema,
      pg_get_userbyid(c.nspowner) AS schema_owner,
      (SELECT count(*)::int FROM pg_class r
        WHERE r.relnamespace = c.oid AND r.relowner <> c.nspowner) AS foreign_relations,
      EXISTS (SELECT FROM pg_roles WHERE rolname = ${INGEST_ROLE}
        AND pg_has_role(current_user, oid, 'SET')) AS can_set,
      EXISTS (SELECT FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid
        WHERE r.rolname = ${INGEST_ROLE} AND m.member = current_user::regrole
        AND m.grantor = m.member) AS owns_membership,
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
    }[]
  >`
    SELECT r.rolname AS name, r.rolcanlogin AS can_login,
      array_remove(ARRAY[
        CASE WHEN r.rolsuper THEN 'SUPERUSER' END,
        CASE WHEN r.rolcreatedb THEN 'CREATEDB' END,
        CASE WHEN r.rolcreaterole THEN 'CREATEROLE' END,
        CASE WHEN r.rolreplication THEN 'REPLICATION' END,
        CASE WHEN r.rolbypassrls THEN 'BYPASSRLS' END], NULL)
      || ARRAY(
        SELECT 'membership in ' || quote_ident(g.rolname) FROM pg_roles g
        WHERE g.oid <> r.oid AND NOT r.rolsuper
          -- PostgreSQL infers this from database ownership. There is no grant to revoke.
          AND g.rolname <> 'pg_database_owner'
          AND (g.rolsuper OR g.rolcreatedb OR g.rolcreaterole OR g.rolreplication
            OR g.rolbypassrls OR starts_with(g.rolname, 'pg_')
            OR g.rolname = ANY(${ROLE_URLS.map(({ role }) => role)}))
          AND pg_has_role(r.oid, g.oid, 'MEMBER')
        ORDER BY g.rolname
      ) AS excessive,
      (SELECT substr(entry, length('search_path=') + 1)
        FROM pg_db_role_setting s LEFT JOIN pg_database d ON d.oid = s.setdatabase,
          unnest(s.setconfig) AS entry
        WHERE s.setrole = r.oid AND entry LIKE 'search_path=%'
          AND (s.setdatabase = 0 OR d.datname = current_database())
        ORDER BY s.setdatabase = 0 LIMIT 1) AS search_path,
      has_database_privilege(r.oid, current_database(), 'CONNECT') AS can_connect,
      (SELECT has_schema_privilege(r.oid, n.oid, 'USAGE') FROM pg_namespace n
        WHERE n.nspname = ${base.postgis_schema}) AS uses_postgis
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
    },
  ]);
  // A non-superuser may receive a direct grant as soon as CREATE ROLE runs.
  // Borrow only the SET option the provider will not already have.
  const existing = new Map(states);
  const automatic = existing.has(INGEST_ROLE)
    ? []
    : (base.self_grant ?? "")
        .toLowerCase()
        .split(",")
        .map((option) => option.trim());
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
    roles: existing,
    schemaOwner: base.schema_owner ?? undefined,
    foreignRelations: base.foreign_relations,
    canSetIngest: base.can_set || automatic.includes("set"),
    ownsMembership: base.owns_membership || automatic.includes("inherit"),
  };
}

/** Check grants before commit as PostgreSQL can warn without granting a right. */
async function applySteps(
  sql: postgres.Sql,
  plan: Plan,
  requested: RequestedRole[],
): Promise<void> {
  await sql.begin(async (tx) => {
    for (const step of plan.steps) {
      try {
        for (const statement of step.statements) await tx.unsafe(statement);
      } catch (error) {
        const code = error instanceof postgres.PostgresError ? error.code : undefined;
        const state = code && /^[0-9A-Z]{5}$/.test(code) ? ` (SQLSTATE ${code})` : "";
        const hint = code === "42501" ? ` (this needs ${step.needs})` : "";
        throw new BootstrapError(`could not ${step.summary}${state}${hint}; nothing was changed`);
      }
    }
    const after = await readDatabaseState(
      tx,
      requested.map((role) => role.name),
    );
    const remaining = planBootstrap(
      after,
      requested.map((role) => ({ ...role, resetPassword: false })),
    );
    const problem = remaining.problems[0] ?? remaining.steps[0]?.summary;
    if (problem) throw new BootstrapError(`incomplete setup: ${problem}; nothing was changed`);
  });
}

/** Check the actual session as well as the URL, including on a managed endpoint. */
async function identity(sql: postgres.Sql, role: string, database: string) {
  const [session] = await sql<{ id: string; matches: boolean }[]>`
    SELECT oid::text || '/' || extract(epoch FROM pg_catalog.pg_postmaster_start_time())::text AS id,
      datname = ${database} AND current_user = ${role} AND session_user = ${role} AS matches
    FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database()`;
  if (!session?.matches)
    throw new BootstrapError("the database or login differs from the configured URL");
  return session.id;
}

async function verifyLogin(
  login: ServiceLogin,
  state: DatabaseState,
  target: string,
  prepared: boolean,
) {
  const { role, url } = login;
  const sql = connect(url);
  try {
    if ((await identity(sql, role, state.database)) !== target)
      return `${role} reaches a different server`;
    if (!prepared && role === INGEST_ROLE && state.schemaOwner === INGEST_ROLE) {
      await checkVersion(sql);
    }
    if (prepared) {
      const [row] = await sql<{ matches: boolean; first_schema: string }[]>`
        SELECT pg_catalog.to_regtype('geometry') = pg_catalog.to_regtype(
            pg_catalog.format('%I.geometry', ${state.postgisSchema}::text)) AS matches,
          pg_catalog.current_schema() AS first_schema`;
      if (!row?.matches || (role === INGEST_ROLE && row.first_schema !== "conditions")) {
        return `${role} cannot resolve conditions and PostGIS in the expected search path`;
      }
    }
  } catch (error) {
    if (error instanceof BootstrapError) throw error;
    if ((error as { code?: string }).code === "28P01") {
      return `the password in the URL of ${role} is not the role's: correct the URL, or run again with --reset-password ${role}`;
    }
    return `${role} cannot log in to the configured database; check the role, endpoint and CONNECT privilege`;
  } finally {
    await sql.end();
  }
}

async function checkVersion(sql: postgres.Sql) {
  const current = await appliedSchemaVersion(sql);
  const expected = expectedSchemaVersion();
  if (current.state === "applied" && current.when > expected.when) {
    throw new BootstrapError("this database needs a newer ingest image");
  }
  return { current, expected };
}

/** Only ingest applies migrations and grants. An empty journal can follow a failed first migration. */
async function serviceReadiness(logins: ServiceLogin[]): Promise<string[]> {
  const ingest = logins.find((login) => login.role === INGEST_ROLE);
  if (!ingest) throw new BootstrapError("missing ingest connection");
  const sql = connect(ingest.url);
  try {
    const { current, expected } = await checkVersion(sql);
    if (current.state === "unreadable")
      throw new BootstrapError("ingest cannot read the migration journal");
    if (current.state !== "applied" || current.when < expected.when)
      return [`migrations through ${expected.tag}`];
    const problems: string[] = [];
    for (const { role } of logins) {
      if (role === INGEST_ROLE) continue;
      const required = role === CONTRIBUTIONS_ROLE ? CONTRIBUTIONS_GRANTS : FEDERATION_GRANTS;
      const held = new Set(await privileges(sql, role));
      const missing = required.filter((grant) => !held.has(grant));
      if (missing.length) problems.push(`${role} lacks ${missing.join(", ")}`);
    }
    return problems;
  } finally {
    await sql.end();
  }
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
      throw new BootstrapError("--reset-password needs a service role with a configured URL");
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
  if (logins.some(({ password }) => /[^\x20-\x7e]/.test(password))) {
    throw new BootstrapError("service passwords must be printable ASCII");
  }
  const requested = logins.map(
    ({ role, password }): RequestedRole => ({
      name: role,
      verifier: scramVerifier(password),
      resetPassword: options.resetPasswords.includes(role),
    }),
  );
  const names = requested.map(({ name }) => name);
  // The ingest role can read both the migration journal and the grant catalogs.
  const adminUrl = options.check
    ? (strictCredential(env, ADMIN_URL) ?? requireCredential(env, "DATABASE_URL"))
    : requireCredential(env, ADMIN_URL);
  const connection = parseUrl(adminUrl, ADMIN_URL);
  if (!options.check && ROLE_URLS.some(({ role }) => role === connection.user)) {
    throw new BootstrapError(`${ADMIN_URL} must not log in as a service's own role`);
  }
  if (logins.some((login) => login.target !== connection.target)) {
    throw new BootstrapError("all URLs must use the same database, host and port");
  }
  const admin = connect(adminUrl);
  try {
    await admin`SET search_path TO pg_catalog`;
    const target = await identity(admin, connection.user, connection.database);
    if (!options.check) {
      await admin`SELECT pg_advisory_lock(hashtext('openconditions'), hashtext('migrations'))`;
    }
    const state = await readDatabaseState(admin, names);
    if (state.postgisVersion) {
      out(`found PostGIS ${state.postgisVersion} in ${state.postgisSchema}`);
    }
    const plan = planBootstrap(state, requested);
    for (const problem of plan.problems) out(`problem: ${problem}`);
    if (options.check) {
      for (const { summary } of plan.steps) out(`missing: ${summary}`);
    }
    if (plan.problems.length || (options.check && plan.steps.length)) {
      out("nothing was changed");
      return 1;
    }

    // Existing passwords must work before *any* DDL, except an explicit reset.
    if (plan.steps.length) {
      if (state.schemaOwner) {
        const { current } = await checkVersion(admin);
        if (current.state === "unreadable" && options.resetPasswords.includes(INGEST_ROLE)) {
          throw new BootstrapError(
            "verify the migration journal with an administrator before resetting the ingest login",
          );
        }
      }
      for (const login of logins) {
        if (!state.roles.has(login.role) || options.resetPasswords.includes(login.role)) continue;
        const reason = await verifyLogin(login, state, target, false);
        if (reason) {
          out(`problem: ${reason}; nothing was changed`);
          return 1;
        }
      }
      await applySteps(admin, plan, requested);
      for (const { summary } of plan.steps) out(`done: ${summary}`);
    }

    for (const login of logins) {
      const reason = await verifyLogin(login, state, target, true);
      if (reason) {
        out(`problem: ${reason}`);
        return 1;
      }
    }
    const pending = await serviceReadiness(logins);
    if (pending.length) {
      for (const reason of pending) out(`pending: ${reason}`);
      out(
        `${state.database} is prepared; start ingest to apply migrations and grants, then run --check`,
      );
      return options.check ? 1 : 0;
    }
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
      coreLog.error(
        error instanceof BootstrapError
          ? error.message
          : "bootstrap failed; check the database URLs, credentials and administrator permissions",
      );
      process.exitCode = 1;
    });
}
