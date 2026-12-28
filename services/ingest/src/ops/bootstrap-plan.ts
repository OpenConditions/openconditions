import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";

/** The login roles the services use; the grants in the migrations name them. */
export const INGEST_ROLE = "openconditions_ingest";
export const CONTRIBUTIONS_ROLE = "openconditions_contributions";
export const FEDERATION_ROLE = "openconditions_federation";

/** The oldest PostgreSQL the integration suite runs on (`OC_TEST_POSTGIS_PROFILE`). */
const MIN_POSTGRES_MAJOR = 16;

/** Where PostGIS goes when the database does not have it yet. */
export const DEFAULT_POSTGIS_SCHEMA = "public";

/** What a role may do and finds in this database. */
interface RoleAccess {
  canConnect: boolean;
  /** Whether it may use the schema PostGIS is in, or will be created in. */
  usesPostgisSchema: boolean;
  /** The search path set for the whole database or server, if any. */
  inheritedSearchPath: string | undefined;
}

/** What the catalogs say about one role. */
export interface RoleState extends RoleAccess {
  canLogin: boolean;
  /** Attributes a service role must not have, as `CREATE ROLE` spells them. */
  excessive: string[];
  /** The search path set for the role itself, in this database or everywhere. */
  searchPath: string | undefined;
}

export interface DatabaseState {
  database: string;
  serverVersion: number;
  /** Whether the state was read as a superuser. */
  isSuperuser: boolean;
  /** The installed PostGIS version, if any. */
  postgisVersion: string | undefined;
  /** The schema PostGIS is in, or will be created in. */
  postgisSchema: string;
  /** What a role gets that has nothing of its own, as one created now. */
  defaults: RoleAccess;
  /** Every requested role that exists. */
  roles: ReadonlyMap<string, RoleState>;
  /** The owner of the `conditions` schema, when there is one. */
  schemaOwner: string | undefined;
  /** Relations in `conditions` that another role than the schema's owner owns. */
  foreignRelations: number;
  /** Whether the administrator may already assume the ingest role. */
  canSetIngest: boolean;
  /** A direct grant by this administrator must survive temporary SET access. */
  ownsMembership: boolean;
}

/** A requested role with the SCRAM verifier of its password. */
export interface RequestedRole {
  name: string;
  verifier: string;
  resetPassword: boolean;
}

interface Step {
  /** What it does, to complete "to do: …" and "done: …". */
  summary: string;
  /** The right it needs, named when PostgreSQL refuses it. */
  needs: string;
  statements: string[];
}

export interface Plan {
  /** What must be settled by hand first; nothing is changed while there is any. */
  problems: string[];
  steps: Step[];
}

const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`;

/**
 * The verifier PostgreSQL stores for a SCRAM-SHA-256 password. Sending it
 * instead of the password keeps the password out of the statement, and so out
 * of the server's log. SASLprep leaves printable ASCII unchanged, so
 * only that is accepted rather than normalised here.
 */
export function scramVerifier(password: string, salt: Buffer = randomBytes(16)): string {
  if (!/^[\x20-\x7e]+$/.test(password)) {
    throw new Error("a password must be printable ASCII characters");
  }
  const iterations = 4096;
  const salted = pbkdf2Sync(password, salt, iterations, 32, "sha256");
  const hmac = (text: string) => createHmac("sha256", salted).update(text).digest();
  const storedKey = createHash("sha256").update(hmac("Client Key")).digest("base64");
  const serverKey = hmac("Server Key").toString("base64");
  return `SCRAM-SHA-256$${iterations}:${salt.toString("base64")}$${storedKey}:${serverKey}`;
}

/** Whether a stored `search_path` finds `conditions` first, then PostGIS. */
export function findsConditions(searchPath: string, postgisSchema: string): boolean {
  // The path can name schemas that do not exist yet. Recognise only the
  // explicit pair we provision, including commas and quotes in provider names.
  const [first, ...rest] = searchPath.split(",");
  if (first?.trim() !== "conditions" && first?.trim() !== '"conditions"') return false;
  const second = rest.join(",").trim();
  return (
    second === quoteIdent(postgisSchema) ||
    (/^[a-z_][a-z0-9_$]*$/.test(postgisSchema) && second === postgisSchema)
  );
}

/** What the database still needs for `roles`, and what stands in the way. */
export function planBootstrap(state: DatabaseState, roles: readonly RequestedRole[]): Plan {
  const problems: string[] = [];
  const steps: Step[] = [];
  const major = Math.floor(state.serverVersion / 10_000);
  if (major < MIN_POSTGRES_MAJOR) {
    problems.push(`PostgreSQL ${major} is too old: use ${MIN_POSTGRES_MAJOR} or later`);
  }

  if (state.postgisVersion === undefined) {
    steps.push({
      summary: `create the postgis extension in schema ${state.postgisSchema}`,
      needs: "a superuser, or a provider that lets this role create extensions",
      statements: [`CREATE EXTENSION postgis WITH SCHEMA ${quoteIdent(state.postgisSchema)}`],
    });
  }

  if (state.postgisVersion !== undefined && !(Number.parseInt(state.postgisVersion, 10) >= 3)) {
    problems.push("PostGIS 3 or later is required");
  }

  for (const role of roles) planRole(state, role, problems, steps);

  const ingest = quoteIdent(INGEST_ROLE);
  if (state.schemaOwner === undefined) {
    // CREATE SCHEMA … AUTHORIZATION needs SET on the role, which its creator
    // only has as a superuser. The membership ends in the same transaction.
    const [before, after] =
      state.isSuperuser || state.canSetIngest
        ? [[], []]
        : state.ownsMembership
          ? [
              [`GRANT ${ingest} TO CURRENT_USER WITH SET TRUE`],
              [`GRANT ${ingest} TO CURRENT_USER WITH SET FALSE`],
            ]
          : [
              [`GRANT ${ingest} TO CURRENT_USER WITH SET TRUE, INHERIT FALSE`],
              [`REVOKE ${ingest} FROM CURRENT_USER`],
            ];
    steps.push({
      summary: `create the schema conditions, owned by ${INGEST_ROLE}`,
      needs: "CREATE on the database and administration of the role",
      statements: [...before, `CREATE SCHEMA conditions AUTHORIZATION ${ingest}`, ...after],
    });
  } else if (state.schemaOwner !== INGEST_ROLE) {
    problems.push(
      `the schema conditions belongs to ${state.schemaOwner}, not ${INGEST_ROLE}: change its owner and that of everything in it, or use another database`,
    );
  } else if (state.foreignRelations > 0) {
    problems.push(
      `${state.foreignRelations} tables, views or sequences in the schema conditions do not belong to ${INGEST_ROLE}: change their owner`,
    );
  }

  return { problems, steps };
}

function planRole(
  state: DatabaseState,
  { name, verifier, resetPassword }: RequestedRole,
  problems: string[],
  steps: Step[],
): void {
  const role = quoteIdent(name);
  const database = quoteIdent(state.database);
  const { postgisSchema } = state;
  const found = state.roles.get(name);
  if (!found) {
    steps.push({
      summary: `create the role ${name}`,
      needs: "CREATEROLE",
      statements: [`CREATE ROLE ${role} LOGIN PASSWORD '${verifier}'`],
    });
  } else {
    if (!found.canLogin) problems.push(`the role ${name} may not log in: ALTER ROLE ${name} LOGIN`);
    if (found.excessive.length > 0) {
      problems.push(
        `the role ${name} has ${found.excessive.join(", ")}, which no OpenConditions service needs: remove it`,
      );
    }
    if (resetPassword) {
      steps.push({
        summary: `replace the password of ${name}`,
        needs: "CREATEROLE and administration of the role",
        statements: [`ALTER ROLE ${role} PASSWORD '${verifier}'`],
      });
    }
  }

  const access = found ?? state.defaults;
  if (!access.canConnect) {
    steps.push({
      summary: `let ${name} connect to ${state.database}`,
      needs: "ownership of the database",
      statements: [`GRANT CONNECT ON DATABASE ${database} TO ${role}`],
    });
  }

  if (!access.usesPostgisSchema) {
    steps.push({
      summary: `let ${name} use the schema ${postgisSchema}`,
      needs: `ownership of the schema ${postgisSchema}`,
      statements: [`GRANT USAGE ON SCHEMA ${quoteIdent(postgisSchema)} TO ${role}`],
    });
  }

  const ownPath = found?.searchPath;
  if (ownPath !== undefined && !findsConditions(ownPath, postgisSchema)) {
    problems.push(
      `the search path of ${name} is "${ownPath}": it must start with conditions and include ${postgisSchema}, where PostGIS is`,
    );
  } else if (
    ownPath === undefined &&
    !findsConditions(access.inheritedSearchPath ?? "", postgisSchema)
  ) {
    steps.push({
      summary: `set the search path of ${name} to conditions, ${postgisSchema}`,
      needs: "CREATEROLE and administration of the role",
      statements: [
        `ALTER ROLE ${role} IN DATABASE ${database} SET search_path = conditions, ${quoteIdent(postgisSchema)}`,
      ],
    });
  }
}
