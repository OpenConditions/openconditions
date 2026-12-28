import { describe, expect, it } from "vitest";
import {
  type DatabaseState,
  findsConditions,
  INGEST_ROLE,
  planBootstrap,
  type RoleState,
  scramVerifier,
} from "../ops/bootstrap-plan.js";

const readyRole: RoleState = {
  canLogin: true,
  excessive: [],
  searchPath: "conditions, public",
  inheritedSearchPath: undefined,
  canConnect: true,
  usesPostgisSchema: true,
};

function state(changes: Partial<DatabaseState> = {}): DatabaseState {
  return {
    database: "openconditions",
    serverVersion: 190_001,
    isSuperuser: true,
    postgisVersion: "3.7.0",
    postgisSchema: "public",
    defaults: { canConnect: true, usesPostgisSchema: true, inheritedSearchPath: undefined },
    roles: new Map([[INGEST_ROLE, readyRole]]),
    schemaOwner: INGEST_ROLE,
    foreignRelations: 0,
    canSetIngest: false,
    ownsMembership: false,
    ...changes,
  };
}

const role = (name: string, resetPassword = false) => ({
  name,
  verifier: "VERIFIER",
  resetPassword,
});
const plan = (changes: Partial<DatabaseState> = {}, roles = [role(INGEST_ROLE)]) =>
  planBootstrap(state(changes), roles);
const statements = (changes: Partial<DatabaseState>) =>
  plan(changes).steps.flatMap((step) => step.statements);
const withRole = (changes: Partial<RoleState>) => ({
  roles: new Map([[INGEST_ROLE, { ...readyRole, ...changes }]]),
});

describe("scramVerifier", () => {
  it("computes the RFC 7677 example's keys", () => {
    // RFC 7677 section 3: password "pencil", its salt and 4096 iterations. The
    // server signature it gives is an HMAC under this ServerKey.
    expect(scramVerifier("pencil", Buffer.from("W22ZaJ0SNY7soEsUEjb6gQ==", "base64"))).toBe(
      "SCRAM-SHA-256$4096:W22ZaJ0SNY7soEsUEjb6gQ==$WG5d8oPm3OtcPnkdi4Uo7BkeZkBFzpcXkuLmtbsT4qY=:wfPLwcE6nTWhTAmQ7tl2KeoiWGPlZqQxSrmfPwDl2dU=",
    );
  });

  it("refuses a password that would need normalising, without repeating it", () => {
    expect(() => scramVerifier("pässword")).toThrow(
      "a password must be printable ASCII characters",
    );
  });
});

describe("findsConditions", () => {
  it.each([
    ["conditions, public", "public", true],
    ['"$user", conditions, extensions', "extensions", false],
    ['conditions, "Geo Ext"', "Geo Ext", true],
    ['conditions, "Geo, ""Ext"""', 'Geo, "Ext"', true],
    ["conditions", "public", false],
    ["public, conditions", "public", false],
    ["", "public", false],
  ])("%s with PostGIS in %s: %s", (path, schema, expected) => {
    expect(findsConditions(path, schema)).toBe(expected);
  });
});

describe("planBootstrap", () => {
  it("has nothing to do on a ready database", () => {
    expect(plan()).toEqual({ problems: [], steps: [] });
  });

  it("prepares an empty database", () => {
    expect(
      statements({
        postgisVersion: undefined,
        roles: new Map(),
        schemaOwner: undefined,
      }),
    ).toEqual([
      'CREATE EXTENSION postgis WITH SCHEMA "public"',
      `CREATE ROLE "openconditions_ingest" LOGIN PASSWORD 'VERIFIER'`,
      'ALTER ROLE "openconditions_ingest" IN DATABASE "openconditions" SET search_path = conditions, "public"',
      'CREATE SCHEMA conditions AUTHORIZATION "openconditions_ingest"',
    ]);
  });

  it("gives access that PUBLIC does not have", () => {
    const defaults = {
      canConnect: false,
      usesPostgisSchema: false,
      inheritedSearchPath: "conditions, extensions",
    };
    expect(statements({ postgisSchema: "extensions", defaults, roles: new Map() })).toEqual([
      `CREATE ROLE "openconditions_ingest" LOGIN PASSWORD 'VERIFIER'`,
      'GRANT CONNECT ON DATABASE "openconditions" TO "openconditions_ingest"',
      'GRANT USAGE ON SCHEMA "extensions" TO "openconditions_ingest"',
    ]);
  });

  it("borrows the role only for the statement that needs it when not a superuser", () => {
    expect(statements({ isSuperuser: false, schemaOwner: undefined })).toEqual([
      'GRANT "openconditions_ingest" TO CURRENT_USER WITH SET TRUE, INHERIT FALSE',
      'CREATE SCHEMA conditions AUTHORIZATION "openconditions_ingest"',
      'REVOKE "openconditions_ingest" FROM CURRENT_USER',
    ]);
  });

  it.each<[string, Partial<DatabaseState>, string]>([
    ["an old server", { serverVersion: 150_004 }, "PostgreSQL 15 is too old"],
    ["another owner", { schemaOwner: "postgres" }, "belongs to postgres"],
    ["foreign tables", { foreignRelations: 3 }, "3 tables, views or sequences"],
    ["a superuser role", withRole({ excessive: ["SUPERUSER"] }), "has SUPERUSER"],
    ["a role without login", withRole({ canLogin: false }), "may not log in"],
    ["another search path", withRole({ searchPath: "public" }), 'is "public"'],
  ])("stops at %s and changes nothing about it", (_name, changes, expected) => {
    const { problems, steps } = plan(changes);
    expect(problems).toEqual([expect.stringContaining(expected)]);
    expect(steps).toEqual([]);
  });

  it("replaces a password only when asked", () => {
    expect(plan().steps).toEqual([]);
    expect(plan({}, [role(INGEST_ROLE, true)]).steps).toEqual([
      expect.objectContaining({
        statements: [`ALTER ROLE "openconditions_ingest" PASSWORD 'VERIFIER'`],
      }),
    ]);
  });

  it("does not revoke existing membership", () => {
    expect(statements({ isSuperuser: false, canSetIngest: true, schemaOwner: undefined })).toEqual([
      'CREATE SCHEMA conditions AUTHORIZATION "openconditions_ingest"',
    ]);
  });
  it("restores a preexisting grant with SET disabled", () => {
    expect(
      statements({ isSuperuser: false, ownsMembership: true, schemaOwner: undefined }),
    ).toEqual([
      'GRANT "openconditions_ingest" TO CURRENT_USER WITH SET TRUE',
      'CREATE SCHEMA conditions AUTHORIZATION "openconditions_ingest"',
      'GRANT "openconditions_ingest" TO CURRENT_USER WITH SET FALSE',
    ]);
  });
  it("rejects obsolete PostGIS before provisioning", () => {
    expect(plan({ postgisVersion: "2.5.0" }).problems.join()).toContain("PostGIS");
  });
});
