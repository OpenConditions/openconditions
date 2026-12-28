import { runMigrations, waitForSchemaVersion } from "@openconditions/core/server";
import {
  assertPostgisProfile,
  POSTGIS_IMAGES,
  postgisProfile,
} from "@openconditions/test-database/profile";
import postgres from "postgres";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runBootstrap } from "../ops/bootstrap.js";

// Roles belong to the whole server and these have fixed names, so the suite
// keeps a server of its own.
const PASSWORDS = {
  openconditions_ingest: "ingest-secret-1",
  openconditions_contributions: "contributions secret/2",
  openconditions_federation: "federation'secret$3",
};
type Role = keyof typeof PASSWORDS;
const ROLES = Object.keys(PASSWORDS) as Role[];

let container: StartedTestContainer;
let server: postgres.Sql;
let database: string;
let admin: postgres.Sql;
let count = 0;

function url(user: string, password: string, db = database): string {
  const parsed = new URL(
    `postgres://${container.getHost()}:${container.getMappedPort(5432)}/${db}`,
  );
  parsed.username = encodeURIComponent(user);
  parsed.password = encodeURIComponent(password);
  return parsed.toString();
}

function env(roles: readonly Role[] = ROLES, adminUrl = url("oc", "oc")) {
  const variables: Record<Role, string> = {
    openconditions_ingest: "DATABASE_URL",
    openconditions_contributions: "OPENCONDITIONS_CONTRIBUTIONS_DATABASE_URL",
    openconditions_federation: "OPENCONDITIONS_FEDERATION_DATABASE_URL",
  };
  return {
    OPENCONDITIONS_ADMIN_DATABASE_URL: adminUrl,
    ...Object.fromEntries(roles.map((role) => [variables[role], url(role, PASSWORDS[role])])),
  } as Record<string, string | undefined>;
}

async function bootstrap(settings: Record<string, string | undefined>, ...args: string[]) {
  const lines: string[] = [];
  const code = await runBootstrap(args, { env: settings, out: (line) => lines.push(line) });
  return { code, output: lines.join("\n") };
}

/** Roles with their password hashes, settings, owners and grants. */
async function snapshot() {
  return {
    roles: await admin`SELECT rolname, rolsuper, rolcreaterole, rolcreatedb, rolpassword
      FROM pg_authid WHERE rolname LIKE 'openconditions_%' ORDER BY rolname`,
    settings: await admin`SELECT setrole::regrole::text AS role, setconfig FROM pg_db_role_setting
      WHERE setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database())
      ORDER BY 1`,
    schemas: await admin`SELECT nspname, nspowner::regrole::text AS owner, nspacl::text AS acl
      FROM pg_namespace WHERE nspname NOT LIKE 'pg_%' ORDER BY nspname`,
    relations: await admin`SELECT oid::regclass::text AS name, relowner::regrole::text AS owner,
      relacl::text AS acl FROM pg_class
      WHERE relnamespace IN (to_regnamespace('conditions'), to_regnamespace('other'))
      ORDER BY 1`,
    database: await admin`SELECT datacl::text AS acl FROM pg_database
      WHERE datname = current_database()`,
  };
}

async function as<T>(role: Role, run: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const sql = postgres(url(role, PASSWORDS[role]), { max: 1, onnotice: () => {} });
  try {
    return await run(sql);
  } finally {
    await sql.end();
  }
}

beforeAll(async () => {
  const profile = postgisProfile();
  container = await new GenericContainer(POSTGIS_IMAGES[profile])
    .withEnvironment({ POSTGRES_DB: "maintenance", POSTGRES_USER: "oc", POSTGRES_PASSWORD: "oc" })
    .withCommand(["postgres", "-c", "log_statement=all"])
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
    .start();
  server = postgres(url("oc", "oc", "maintenance"), { max: 1, onnotice: () => {} });
  await assertPostgisProfile(server, profile, {
    fixture: "bootstrap",
    containerId: container.getId(),
  });
}, 120_000);

afterAll(async () => {
  await server?.end();
  await container?.stop();
});

beforeEach(async () => {
  database = `b_${++count}`;
  await server.unsafe(`CREATE DATABASE ${database} TEMPLATE template0`);
  admin = postgres(url("oc", "oc"), { max: 1, onnotice: () => {} });
});

afterEach(async () => {
  await admin.end();
  await server.unsafe(`DROP DATABASE ${database} WITH (FORCE)`);
  for (const role of [...ROLES, "provider_admin"]) {
    await server.unsafe(`DROP ROLE IF EXISTS ${role}`);
  }
});

describe("bootstrap", () => {
  it("prepares a fresh database that every service can then use", async () => {
    expect(await bootstrap(env(), "--check")).toMatchObject({ code: 1 });
    expect((await snapshot()).roles).toEqual([]);

    const first = await bootstrap(env());
    expect(first.output).toContain(`${database} is ready`);
    expect(first.code).toBe(0);
    expect(
      await admin`SELECT rolname FROM pg_roles WHERE rolname LIKE 'openconditions_%'
        AND (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)`,
    ).toEqual([]);
    expect(
      await admin`SELECT has_database_privilege('openconditions_ingest', current_database(), 'CREATE') AS may`,
    ).toEqual([{ may: false }]);

    await runMigrations(url("openconditions_ingest", PASSWORDS.openconditions_ingest));
    for (const role of ["openconditions_contributions", "openconditions_federation"] as const) {
      await as(role, (sql) => waitForSchemaVersion(sql, { timeoutMs: 1000 }));
    }
    expect(await bootstrap(env(), "--check")).toMatchObject({ code: 0 });
    const withoutAdmin = { ...env(), OPENCONDITIONS_ADMIN_DATABASE_URL: undefined };
    expect(await bootstrap(withoutAdmin, "--check")).toMatchObject({ code: 0 });
  }, 120_000);

  it("changes nothing on a populated database when run again", async () => {
    await bootstrap(env());
    await runMigrations(url("openconditions_ingest", PASSWORDS.openconditions_ingest));
    await admin`CREATE SCHEMA other`;
    await admin`CREATE TABLE other.things AS SELECT 1 AS id`;
    await admin`INSERT INTO conditions.instance_identity (instance_id) VALUES ('kept.example.org')`;
    const before = await snapshot();
    expect(before.relations.length).toBeGreaterThan(10);

    const again = await bootstrap(env());
    expect(again.code).toBe(0);
    expect(again.output).not.toContain("done:");
    expect(await snapshot()).toEqual(before);
    expect(await admin`SELECT id FROM other.things`).toEqual([{ id: 1 }]);
    expect(await admin`SELECT instance_id FROM conditions.instance_identity`).toEqual([
      { instance_id: "kept.example.org" },
    ]);
  }, 120_000);

  it("gives a role added later its grants without a restart of ingest", async () => {
    await bootstrap(env(["openconditions_ingest"]));
    await runMigrations(url("openconditions_ingest", PASSWORDS.openconditions_ingest));

    const { code, output } = await bootstrap(env());
    expect(code).toBe(0);
    expect(output).toContain("done: give the services their grants");
    await as("openconditions_federation", (sql) => waitForSchemaVersion(sql, { timeoutMs: 1000 }));
  }, 120_000);

  it("keeps an existing password that differs unless asked to replace it", async () => {
    await admin`CREATE ROLE openconditions_ingest LOGIN PASSWORD 'another'`;
    const { roles } = await snapshot();
    const settings = env(["openconditions_ingest"]);

    const refused = await bootstrap(settings);
    expect(refused.code).toBe(1);
    expect(refused.output).toContain("--reset-password openconditions_ingest");
    expect((await snapshot()).roles).toEqual(roles);

    const reset = await bootstrap(settings, "--reset-password", "openconditions_ingest");
    expect(reset).toMatchObject({ code: 0 });
    await as("openconditions_ingest", (sql) => sql`SELECT 1`);
  });

  // PostgreSQL applies the role's setting in this database, then the role's
  // own, then the database's. The login shows which one it really used.
  it.each([
    { inDatabase: "conditions, public", everywhere: "public", forAll: "public", ready: true },
    { inDatabase: "public", everywhere: "conditions, public", forAll: "public", ready: false },
    { inDatabase: undefined, everywhere: "conditions, public", forAll: "public", ready: true },
    { inDatabase: undefined, everywhere: "public", forAll: "conditions, public", ready: false },
  ])("judges the search path that applies: $inDatabase / $everywhere / $forAll", async (paths) => {
    const settings = env(["openconditions_ingest"]);
    await bootstrap(settings);
    const role = "openconditions_ingest";
    await admin.unsafe(`ALTER ROLE ${role} SET search_path = ${paths.everywhere}`);
    await admin.unsafe(`ALTER DATABASE ${database} SET search_path = ${paths.forAll}`);
    await admin.unsafe(
      paths.inDatabase
        ? `ALTER ROLE ${role} IN DATABASE ${database} SET search_path = ${paths.inDatabase}`
        : `ALTER ROLE ${role} IN DATABASE ${database} RESET search_path`,
    );

    const applied = paths.inDatabase ?? paths.everywhere;
    expect(await as(role, (sql) => sql`SHOW search_path`)).toEqual([{ search_path: applied }]);
    for (const args of [["--check"], []]) {
      const { code, output } = await bootstrap(settings, ...args);
      expect(code).toBe(paths.ready ? 0 : 1);
      if (!paths.ready) expect(output).toContain(`the search path of ${role} is "${applied}"`);
    }
  });

  it("does not take over a schema another role owns", async () => {
    await admin`CREATE SCHEMA conditions`;
    const before = await snapshot();
    const { code, output } = await bootstrap(env());
    expect(code).toBe(1);
    expect(output).toContain("the schema conditions belongs to oc");
    expect(await snapshot()).toEqual(before);
    expect(await admin`SELECT 1 FROM pg_extension WHERE extname = 'postgis'`).toEqual([]);
  });

  describe("with an administrator who is not a superuser", () => {
    beforeEach(async () => {
      await admin`CREATE ROLE provider_admin LOGIN CREATEROLE PASSWORD 'provider'`;
      await admin.unsafe(`ALTER DATABASE ${database} OWNER TO provider_admin`);
    });

    it("works with PostGIS in a schema of its own", async () => {
      await admin`CREATE SCHEMA extensions AUTHORIZATION provider_admin`;
      await admin`CREATE EXTENSION postgis WITH SCHEMA extensions`;
      const { code, output } = await bootstrap(env(ROLES, url("provider_admin", "provider")));
      expect(output).toContain("is ready");
      expect(code).toBe(0);
      expect(
        await admin`SELECT pg_has_role('provider_admin', 'openconditions_ingest', 'SET') AS may`,
      ).toEqual([{ may: false }]);
      await runMigrations(url("openconditions_ingest", PASSWORDS.openconditions_ingest));
    }, 120_000);

    it("names the missing right and leaves nothing half done", async () => {
      const before = await snapshot();
      await expect(bootstrap(env(ROLES, url("provider_admin", "provider")))).rejects.toThrow(
        /could not create the postgis extension.*this needs a superuser/,
      );
      expect(await snapshot()).toEqual(before);
    });
  });

  it("prepares an empty database for a restore of the schema", async () => {
    const source = database;
    await bootstrap(env());
    await runMigrations(url("openconditions_ingest", PASSWORDS.openconditions_ingest));
    await admin`INSERT INTO conditions.instance_identity (instance_id) VALUES ('kept.example.org')`;
    const target = `${source}_restored`;
    await server.unsafe(`CREATE DATABASE ${target} TEMPLATE template0`);
    try {
      database = target;
      expect(await bootstrap(env())).toMatchObject({ code: 0 });
      const restored = await container.exec([
        "sh",
        "-c",
        `pg_dump -U oc -Fc -n conditions -f /tmp/d ${source} &&
         pg_restore -U oc --exit-on-error --clean --if-exists -d ${target} /tmp/d`,
      ]);
      expect(restored).toMatchObject({ exitCode: 0 });
      expect(await bootstrap(env())).toMatchObject({ code: 0 });
      await as("openconditions_ingest", async (sql) => {
        expect(await sql`SELECT instance_id FROM conditions.instance_identity`).toEqual([
          { instance_id: "kept.example.org" },
        ]);
      });
      await runMigrations(url("openconditions_ingest", PASSWORDS.openconditions_ingest));
    } finally {
      database = source;
      await server.unsafe(`DROP DATABASE ${target} WITH (FORCE)`);
    }
  }, 120_000);

  it("never writes a password to its output, an error or the server's log", async () => {
    const outputs = [(await bootstrap(env())).output];
    outputs.push((await bootstrap(env(), "--reset-password", "openconditions_ingest")).output);
    await admin`ALTER ROLE openconditions_federation PASSWORD 'another'`;
    outputs.push((await bootstrap(env())).output);
    await admin`CREATE ROLE provider_admin LOGIN PASSWORD 'provider'`;
    await admin`DROP SCHEMA conditions`;
    await bootstrap(env(ROLES, url("provider_admin", "provider"))).catch((error) =>
      outputs.push(String(error)),
    );
    await bootstrap({ ...env(), DATABASE_URL: "postgres://openconditions_ingest:p@ss@:x" }).catch(
      (error) => outputs.push(String(error)),
    );
    expect(outputs).toHaveLength(5);

    const marker = "end of the bootstrap log";
    await admin.unsafe(`SELECT '${marker}'`);
    const stream = await container.logs();
    let log = "";
    for await (const chunk of stream) {
      log += String(chunk);
      if (log.includes(marker)) break;
    }
    expect(log).toContain('CREATE ROLE "openconditions_ingest"');
    for (const text of [...outputs, log]) {
      for (const password of [...Object.values(PASSWORDS), "p@ss"]) {
        expect(text).not.toContain(password);
        expect(text).not.toContain(encodeURIComponent(password));
      }
    }
  }, 60_000);
});
