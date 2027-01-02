import { existsSync, readdirSync, readFileSync } from "node:fs";
import { MIGRATION_POOL_MAX } from "@openconditions/core/server";
import { describe, expect, test } from "vitest";
import {
  federationLockPoolOptions,
  federationPoolOptions,
  pullPools,
} from "../../services/federation/src/db.js";
import { resolveIngestPoolLimits } from "../../services/ingest/src/db-pools.js";

interface Property {
  default?: unknown;
  description?: string;
  "x-openmapx-secret"?: boolean;
}

interface DatabaseRoleRequest {
  name: string;
  privileges: string[];
  connectionKey?: string;
}

interface ServiceRequests {
  hostPaths?: string[];
  platformServices?: string[];
  reachableByPlatform?: boolean;
  peerServices?: string[];
  database?: { roles: DatabaseRoleRequest[] };
}

interface Manifest {
  id: string;
  container: {
    image: string;
    environment?: Record<string, string>;
    memory?: string;
    dependsOn?: { service: string; condition?: string }[];
  };
  provides?: (string | { capability: string })[];
  requests?: ServiceRequests;
  configSchema?: { type?: string; required?: string[]; properties?: Record<string, Property> };
  volumes?: { name: string; mountAt: string }[];
  exposure?: { proxy?: { enabled?: boolean } };
}

interface ExtensionConfigTarget {
  component?: string;
  key?: string;
  capability?: string;
}

interface ExtensionConfigEntry {
  key: string;
  secret?: boolean;
  generated?: boolean;
  default?: string;
  targets: ExtensionConfigTarget[];
}

interface ExtensionManifest extends Record<string, unknown> {
  services: { repo: string; ref: string; service: string; optional?: boolean; default?: "on" }[];
  integrations?: { id: string; artifact: string; sha256: string }[];
  config?: ExtensionConfigEntry[];
}

const servicesDir = new URL("../../services/", import.meta.url);

/** Every OpenConditions service manifest, by its service directory. */
const manifests: [string, Manifest][] = readdirSync(servicesDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .flatMap((entry) => {
    try {
      const raw = readFileSync(new URL(`${entry.name}/service.json`, servicesDir), "utf8");
      return [[entry.name, JSON.parse(raw) as Manifest] as [string, Manifest]];
    } catch {
      return [];
    }
  });

function properties(manifest: Manifest): Record<string, Property> {
  return manifest.configSchema?.properties ?? {};
}

function secrets(manifest: Manifest): string[] {
  return Object.entries(properties(manifest))
    .filter(([, p]) => p["x-openmapx-secret"] === true)
    .map(([key]) => key);
}

function defaults(manifest: Manifest, keys: string[]): Record<string, unknown> {
  return Object.fromEntries(keys.map((key) => [key, properties(manifest)[key]?.default]));
}

const repo = new URL("../../", import.meta.url);

/** Each workspace service's directory, by its package name. */
const serviceDirs = new Map(
  readdirSync(servicesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) => {
      const file = new URL(`${entry.name}/package.json`, servicesDir);
      if (!existsSync(file)) return [];
      const { name } = JSON.parse(readFileSync(file, "utf8")) as { name: string };
      return [[name, `services/${entry.name}`] as const];
    }),
);

/**
 * A service's directory and those of the workspace packages it depends on;
 * a service it bundles (the federation service's contributions API) is read
 * from its own directory.
 */
function sourceRoots(dir: string): string[] {
  const { dependencies } = JSON.parse(
    readFileSync(new URL(`services/${dir}/package.json`, repo), "utf8"),
  ) as { dependencies: Record<string, string> };
  return [
    `services/${dir}`,
    ...Object.keys(dependencies)
      .filter((name) => name.startsWith("@openconditions/"))
      .map((name) => serviceDirs.get(name) ?? `packages/${name.slice("@openconditions/".length)}`),
  ];
}

/**
 * The environment variables the code under `roots` (its `src`, tests left
 * out) reads: `env["X"]` and `process.env.X`, a name handed to a reader
 * with the environment (`envInt(env, "X")`), and the `OPENCONDITIONS_*` and
 * `*_CRON` names it hands a reader otherwise. A secret's `<KEY>_FILE` counts
 * as `<KEY>`; `NODE_ENV` is the image's.
 */
function variablesRead(roots: readonly string[]): Set<string> {
  const patterns = [
    /\benv\[\s*"([A-Z][A-Z0-9_]*)"\s*\]/g,
    /\bprocess\.env\.([A-Z][A-Z0-9_]*)/g,
    /\(\s*(?:process\.)?env\s*,\s*"([A-Z][A-Z0-9_]+)"/g,
    /"(OPENCONDITIONS_[A-Z0-9_]+|[A-Z][A-Z0-9_]*_CRON)"/g,
  ];
  const names = new Set<string>();
  for (const root of roots) {
    const src = new URL(`${root}/src/`, repo);
    const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter(
      (f) => f.endsWith(".ts") && !f.includes("__tests__") && !f.endsWith(".test.ts"),
    );
    for (const file of files) {
      const text = readFileSync(new URL(file, src), "utf8");
      for (const pattern of patterns) {
        for (const [, name] of text.matchAll(pattern)) names.add(name!.replace(/_FILE$/, ""));
      }
    }
  }
  names.delete("NODE_ENV");
  return names;
}

function manifest(dir: string): Manifest {
  const found = manifests.find(([name]) => name === dir);
  if (!found) throw new Error(`no service.json in services/${dir}`);
  return found[1];
}

function requestsOf(dir: string): ServiceRequests | undefined {
  return manifest(dir).requests;
}

const extension = JSON.parse(
  readFileSync(new URL("extension.json", repo), "utf8"),
) as ExtensionManifest;

function configTargets(serviceId: string): string[] {
  const component = `service:${serviceId}`;
  return (extension.config ?? []).flatMap((entry) =>
    entry.targets
      .filter((t) => t.component === component && typeof t.key === "string")
      .map((t) => t.key!),
  );
}

function declaresSetting(target: ExtensionConfigTarget, isSecret: boolean): boolean {
  const keys = Object.keys(target);
  if (keys.length === 1 && keys[0] === "capability") {
    return target.capability === "road-conditions-feed" && isSecret;
  }
  if (typeof target.component !== "string" || typeof target.key !== "string") return false;
  if (target.component.startsWith("service:")) {
    const serviceId = target.component.slice("service:".length);
    const found = manifests.find(([, m]) => m.id === serviceId);
    if (!found) return false;
    const prop = properties(found[1])[target.key];
    return prop !== undefined && (prop["x-openmapx-secret"] === true) === isSecret;
  }
  if (target.component.startsWith("integration:")) {
    const integrationId = target.component.slice("integration:".length);
    const manifestPath = new URL(`integrations/${integrationId}/manifest.json`, repo);
    if (!existsSync(manifestPath)) return false;
    const integration = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      configSchema?: { properties?: Record<string, Property> };
    };
    const prop = integration.configSchema?.properties?.[target.key];
    return prop !== undefined && (prop["x-openmapx-secret"] === true) === isSecret;
  }
  return false;
}

describe("service manifests on OpenMapX's config model", () => {
  test.each(manifests)("%s: container.environment holds literal values only", (_dir, m) => {
    for (const [key, value] of Object.entries(m.container.environment ?? {})) {
      expect(value, key).not.toContain("$");
    }
  });

  // OpenMapX escapes every `$` in a community manifest, so a Compose variable
  // reaches Docker as literal text and invalidates the whole project.
  test.each(manifests)("%s: no value anywhere names a Compose variable", (_dir, m) => {
    expect(JSON.stringify(m)).not.toContain("${");
  });

  test.each(manifests)("%s: container.memory is a literal size of at least 6m", (_dir, m) => {
    const match = /^(\d+)([kmg])$/.exec(m.container.memory ?? "");
    expect(match, m.container.memory).not.toBeNull();
    const bytes = Number(match![1]) * 1024 ** { k: 1, m: 2, g: 3 }[match![2] as "k" | "m" | "g"];
    expect(bytes).toBeGreaterThanOrEqual(6 * 1024 ** 2);
  });

  test.each(manifests)("%s: no environment entry names a config field", (_dir, m) => {
    const fields = Object.keys(properties(m));
    for (const key of Object.keys(m.container.environment ?? {})) {
      expect(fields, key).not.toContain(key);
    }
  });

  test.each(manifests)("%s: OpenMapX accepts it as a community service", (_dir, m) => {
    expect(m.configSchema?.type).toBe("object");
    // A third-party volume is namespaced by the service id; no platform proxy route.
    for (const volume of m.volumes ?? []) {
      expect(volume.name.startsWith(`openmapx-${m.id}-`), volume.name).toBe(true);
    }
    expect(m.exposure?.proxy?.enabled).not.toBe(true);
  });

  test.each(manifests)("%s: a secret carries no default", (_dir, m) => {
    for (const key of secrets(m)) expect(properties(m)[key]?.default, key).toBeUndefined();
  });

  test("no manifest asks the operator for a database URL", () => {
    for (const [, m] of manifests) expect(properties(m)).not.toHaveProperty("DATABASE_URL");
  });

  test("only migration runners request schema ownership", () => {
    const ingestRole = { name: "openconditions_ingest", privileges: ["create-schema:conditions"] };
    for (const dir of ["ingest", "ingest-heavy"]) {
      expect(requestsOf(dir)?.database?.roles).toEqual([ingestRole]);
    }
    expect(requestsOf("federation")?.database?.roles).toEqual([
      { name: "openconditions_federation", privileges: ["use-schema:conditions"] },
    ]);
    expect(manifest("contributions-api")).not.toHaveProperty("ownsSchema");
    expect(manifest("federation")).not.toHaveProperty("ownsSchema");
    expect(requestsOf("contributions-api")?.database?.roles).toEqual([
      { name: "openconditions_contributions", privileges: ["use-schema:conditions"] },
    ]);
    expect(requestsOf("ingest")).toMatchObject({
      platformServices: ["postgis", "overpass"],
      reachableByPlatform: true,
    });
    expect(requestsOf("ingest-heavy")).toMatchObject({
      platformServices: ["postgis", "overpass"],
    });
    expect(requestsOf("ingest-heavy")?.reachableByPlatform).toBeUndefined();
    expect(requestsOf("contributions-api")).toMatchObject({
      platformServices: ["postgis"],
      reachableByPlatform: true,
    });
    expect(requestsOf("federation")).toMatchObject({ platformServices: ["postgis"] });
    expect(requestsOf("federation")?.reachableByPlatform).toBeUndefined();
  });

  test("ingest: the secrets key and the operator token are vault secrets", () => {
    expect(secrets(manifest("ingest"))).toEqual(
      expect.arrayContaining(["OPENCONDITIONS_SECRETS_KEY", "OPENCONDITIONS_OPERATOR_TOKEN"]),
    );
  });

  test.each(["ingest", "contributions-api", "federation"])(
    "%s: the secrets key that encrypts its stored secrets is a vault secret",
    (dir) => {
      expect(properties(manifest(dir))["OPENCONDITIONS_SECRETS_KEY"]).toMatchObject({
        "x-openmapx-secret": true,
      });
    },
  );

  const STANDALONE_BOOTSTRAP_CONNECTIONS = [
    "OPENCONDITIONS_ADMIN_DATABASE_URL",
    "OPENCONDITIONS_CONTRIBUTIONS_DATABASE_URL",
    "OPENCONDITIONS_FEDERATION_DATABASE_URL",
  ];

  /**
   * What a shared package reads on a path the service never takes. The
   * contributions API fetches nothing through the egress guard or the
   * downloader, writes single records rather than a feed's poll, and runs no
   * rollups. The federation service bundles the contributions API for its
   * erasure commands only: it issues no grants, serves no reviewer, trusts no relay, lands no crowd
   * report of its own and runs no sweep, and downloads no feed.
   */
  const STANDALONE_POOL_OVERRIDES = [
    "OPENCONDITIONS_DB_WRITER_MAX",
    "OPENCONDITIONS_DB_API_MAX",
    "OPENCONDITIONS_DB_MAINTENANCE_MAX",
    "OPENCONDITIONS_DB_POOL_MAX",
  ];

  test.each(["ingest", "ingest-heavy", "federation"])(
    "%s: no pool size is an operator setting under OpenMapX",
    (dir) => {
      const m = manifest(dir);
      for (const name of STANDALONE_POOL_OVERRIDES) {
        expect(properties(m), name).not.toHaveProperty(name);
        expect(m.container.environment ?? {}, name).not.toHaveProperty(name);
      }
    },
  );

  const unreached: Record<string, readonly string[]> = {
    ingest: [],
    "contributions-api": [
      "OPENCONDITIONS_STATE_DIR",
      "PUN_COORDINATION_DIR",
      "OPENCONDITIONS_DOWNLOAD_MAX_BYTES",
      "OPENCONDITIONS_DOWNLOAD_TIMEOUT_MS",
      "OPENCONDITIONS_EGRESS_ALLOWED_HOSTS",
      "OPENCONDITIONS_EVENT_CLASSES",
      "OPENCONDITIONS_FETCH_TIMEOUT_MS",
      "OPENCONDITIONS_LATEST_CACHE_MB",
      "OPENCONDITIONS_MAX_FEED_BYTES",
      "OPENCONDITIONS_MAX_OBSERVATIONS_PER_POLL",
      "OPENCONDITIONS_MAX_REDIRECTS",
      "OPENCONDITIONS_PUN_TIMEOUT_MS",
      "OPENCONDITIONS_ROLLUP_DAILY_DAYS",
      "OPENCONDITIONS_ROLLUP_HOURLY_DAYS",
    ],
    federation: [
      "OPENCONDITIONS_STATE_DIR",
      "PUN_COORDINATION_DIR",
      "OPENCONDITIONS_CROWD_LICENSE",
      "OPENCONDITIONS_CROWD_SOURCE_URI",
      "OPENCONDITIONS_DOWNLOAD_MAX_BYTES",
      "OPENCONDITIONS_DOWNLOAD_TIMEOUT_MS",
      "OPENCONDITIONS_EVENT_CLASSES",
      "OPENCONDITIONS_LATEST_CACHE_MB",
      "OPENCONDITIONS_MAX_FEED_BYTES",
      "OPENCONDITIONS_MAX_OBSERVATIONS_PER_POLL",
      "OPENCONDITIONS_PUN_TIMEOUT_MS",
      "OPENCONDITIONS_ROLLUP_DAILY_DAYS",
      "OPENCONDITIONS_ROLLUP_HOURLY_DAYS",
    ],
  };

  test.each(["ingest", "contributions-api", "federation"])(
    "%s: every variable its code reads is a config field or set in its environment",
    (dir) => {
      const m = manifest(dir);
      const set = new Set([
        ...Object.keys(properties(m)),
        ...Object.keys(m.container.environment ?? {}),
        ...(m.requests?.database?.roles.map((r) => r.connectionKey ?? "DATABASE_URL") ?? []),
      ]);
      const read = variablesRead(sourceRoots(dir));
      // A trust root of the deployment's own is a file, and OpenMapX mounts none.
      read.delete("OPENCONDITIONS_IMPORTER_TRUST_ROOT");
      // Only a command that saves or restores the setup is given it: a service that had
      // it could open its own export, and whoever reads its environment as well.
      read.delete("OPENCONDITIONS_RECOVERY_KEY");
      // The shared egress guard reads the `platform-service:overpass` grant's
      // variables. OpenMapX sets them on the ingest services only, and sets the
      // marker itself, so elsewhere they stay unset.
      read.delete("OPENMAPX_OSM_QUERY_ENGINE");
      if (dir !== "ingest") read.delete("OVERPASS_URLS");
      // The bootstrap command's connections: OpenMapX prepares the database itself.
      for (const name of STANDALONE_BOOTSTRAP_CONNECTIONS) read.delete(name);
      // Pool sizes for a standalone deployment's own role. Under OpenMapX the
      // roles have a fixed connection limit, so an operator
      // gets no setting that could push their pools past it.
      for (const name of STANDALONE_POOL_OVERRIDES) read.delete(name);
      for (const name of unreached[dir]!) {
        expect(read, name).toContain(name);
        read.delete(name);
      }
      expect([...read].filter((name) => !set.has(name)).sort()).toEqual([]);
    },
  );

  test("ingest: the container gets a literal 8g", () => {
    // The service's heap (50%) and the importers' (35%) both fit; a segment
    // region's weekly rebuild needs about 1.7 GB of the service's heap.
    expect(manifest("ingest").container.memory).toBe("8g");
  });

  test("ingest: what it writes lands on its one volume", () => {
    const m = manifest("ingest");
    expect(m.volumes?.map((v) => v.mountAt)).toEqual(["/data"]);
    expect(m.container.environment).toEqual({
      PORT: "4100",
      HOST: "0.0.0.0",
      OPENCONDITIONS_INGEST_ROLE: "primary",
      OPENCONDITIONS_INGEST_HANDOVER_MS: "0",
      OPENCONDITIONS_RAW_DIR: "/data/raw",
      OPENCONDITIONS_ARCHIVE_DIR: "/data/archive",
      OPENCONDITIONS_STATE_DIR: "/data",
    });
    // Which feeds run, and where, is decided in the instance: no setting competes with it.
    expect(Object.keys(properties(m)).filter((name) => /_FEEDS(_|$)/.test(name))).toEqual([]);
  });

  test("ingest-heavy: the same image polling only its feeds, with the ingest service's fields but for the administration API", () => {
    const ingest = manifest("ingest");
    const m = manifest("ingest-heavy");
    expect(m.id).toBe("openconditions-ingest-heavy");
    expect(m.container.image).toBe(ingest.container.image);
    expect(m.container.environment).toEqual({
      PORT: "4100",
      HOST: "0.0.0.0",
      OPENCONDITIONS_INGEST_ROLE: "heavy",
      OPENCONDITIONS_INGEST_HANDOVER_MS: "0",
      OPENCONDITIONS_RAW_DIR: "/data/raw",
      OPENCONDITIONS_STATE_DIR: "/data",
    });
    // Its raw payloads lie on its own volume, which its own eviction keeps.
    expect(m.volumes?.map((v) => v.mountAt)).toEqual(["/data"]);
    expect(m.container.memory).toBe("6g");
    // Primary ingest alone has that API, so its token is asked for nowhere else.
    const administration = Object.keys(properties(ingest)).filter((key) => /_ADMIN_/.test(key));
    expect(administration).toHaveLength(3);
    const shared = Object.entries(properties(ingest)).filter(([key]) => !/_ADMIN_/.test(key));
    expect(properties(m)).toEqual(Object.fromEntries(shared));
  });

  test("ingest: every setting is a config field with the default it had as a passthrough", () => {
    const m = manifest("ingest");
    const expected = {
      OPENLR_RESOLVER_URL: "",
      SEGMENT_REGIONS: "",
      SEGMENT_HIGHWAY_CLASSES: "",
      BIND_ENABLED: "",
      BIND_MAX_OFFSET_M: "",
      BIND_CONCURRENCY: "",
      OPENCONDITIONS_FETCH_TIMEOUT_MS: "",
      OPENCONDITIONS_EGRESS_ALLOWED_HOSTS: "",
      OPENCONDITIONS_DOWNLOAD_MAX_BYTES: "",
      OPENCONDITIONS_DOWNLOAD_TIMEOUT_MS: "",
      OPENCONDITIONS_PUN_TIMEOUT_MS: "",
      RATE_LIMIT_MAX: "120",
      RATE_LIMIT_WINDOW_MS: "60000",
      STREAM_MAX_CONNECTIONS: "100",
      OPENCONDITIONS_METRICS_PORT: "",
      OPENCONDITIONS_METRICS_HOST: "",
      TRUST_PROXY_CIDRS: "",
      TRUST_PROXY_CHAIN_CIDRS: "",
      OPENCONDITIONS_RAW_MAX_BYTES: "",
      OPENCONDITIONS_HISTORY_DAYS: "",
      OPENCONDITIONS_ON_DEMAND_DEADLINE_MS: "",
      OPENCONDITIONS_ON_DEMAND_CALLER_PER_MINUTE: "",
      OPENCONDITIONS_ON_DEMAND_PER_MINUTE: "",
      OPENCONDITIONS_INSTANCE_ID: "",
      OPENCONDITIONS_ARCHIVE_KEEP_NIGHTS: "",
      OPENCONDITIONS_SHRINK_TRIPWIRE_RATIO: "",
    };
    expect(defaults(m, Object.keys(expected))).toEqual(expected);
    for (const key of Object.keys(expected)) {
      expect(properties(m)[key]?.["x-openmapx-secret"], key).toBe(false);
    }
  });

  test("contributions-api: its secrets key, grant secret, reviewer token and relay token are vault secrets", () => {
    const m = manifest("contributions-api");
    expect(m.container.environment).toEqual({ PORT: "4200", HOST: "0.0.0.0" });
    expect(secrets(m).sort()).toEqual([
      "OPENCONDITIONS_GRANT_SECRET",
      "OPENCONDITIONS_RELAY_TOKEN",
      "OPENCONDITIONS_REVIEWER_TOKEN",
      "OPENCONDITIONS_SECRETS_KEY",
    ]);
    const expected = {
      OPENCONDITIONS_INSTANCE_ID: "",
      OPENCONDITIONS_RELAY_ENROLL_LIMIT_PER_MINUTE: "",
      OPENCONDITIONS_CONTRIBUTIONS_TRUSTED_PROXIES: "",
      OPENCONDITIONS_SCHEMA_WAIT_TIMEOUT_MS: "",
      OPENCONDITIONS_DB_WRITE_BATCH_SIZE: "",
      OPENCONDITIONS_ISSUER_NAME: "",
      OPENCONDITIONS_CROSS_VALIDATE_SWEEP: "",
      OPENCONDITIONS_CROWD_LICENSE: "",
      OPENCONDITIONS_CROWD_SOURCE_URI: "",
      OPENCONDITIONS_ALLOW_POLICE_CATEGORY: "",
    };
    expect(defaults(m, Object.keys(expected))).toEqual(expected);
  });

  test("federation: off by default, its secrets key and client certificate key the only secrets", () => {
    const m = manifest("federation");
    // Its registry cache lives on its volume.
    expect(m.container.environment).toEqual({
      PORT: "4300",
      HOST: "0.0.0.0",
      OPENCONDITIONS_FEDERATION_REGISTRY_CACHE: "/data/registry",
    });
    expect(secrets(m)).toEqual([
      "OPENCONDITIONS_SECRETS_KEY",
      "OPENCONDITIONS_FEDERATION_CLIENT_KEY",
    ]);
    expect(properties(m)["OPENCONDITIONS_FEDERATION_ENABLED"]?.default).toBe("");
    expect(properties(m)["OPENCONDITIONS_SCHEMA_WAIT_TIMEOUT_MS"]?.default).toBe("");
    expect(properties(m)["OPENCONDITIONS_DB_WRITE_BATCH_SIZE"]?.default).toBe("");
  });

  test("all services are optional and only ingest and contributions start by default", () => {
    // A remote-only install must skip both defaults because contributions requires primary ingest.
    expect(manifest("ingest").id).toBe("openconditions-ingest");
    expect(manifest("contributions-api").id).toBe("openconditions-contributions-api");
    expect(extension.services.map((s) => [s.service, s.optional, s.default])).toEqual([
      ["openconditions-ingest", true, "on"],
      ["openconditions-contributions-api", true, "on"],
      ["openconditions-ingest-heavy", true, undefined],
      ["openconditions-federation", true, undefined],
    ]);
  });

  // Primary ingest migrates, syncs the catalogue and creates the partitions ingest-heavy writes into.
  test.each(["contributions-api", "federation", "ingest-heavy"])(
    "%s requires healthy primary ingest when selected",
    (dir) => {
      expect(manifest(dir).container.dependsOn).toEqual([
        { service: "postgis", condition: "service_healthy" },
        { service: "openconditions-ingest", condition: "service_healthy" },
      ]);
    },
  );

  test("every config target names a declared setting", () => {
    const config = extension.config ?? [];
    expect(config.length).toBeGreaterThan(0);
    for (const entry of config) {
      expect(entry.targets.length, entry.key).toBeGreaterThan(0);
      for (const target of entry.targets) {
        expect(
          declaresSetting(target, entry.secret === true),
          `${entry.key}: ${JSON.stringify(target)}`,
        ).toBe(true);
      }
    }
  });

  test("every secret shared between components is generated", () => {
    const config = extension.config ?? [];
    expect(config.length).toBeGreaterThan(0);
    const shared = config.filter((e) => e.secret && e.targets.length > 1);
    expect(shared.length).toBeGreaterThan(0);
    expect(shared.every((e) => e.generated === true)).toBe(true);
  });

  test("extension settings cover the required keys for local ingest and contributions", () => {
    expect((extension.config ?? []).length).toBeGreaterThan(0);
    for (const dir of ["ingest", "contributions-api"]) {
      const requiredKeys = manifest(dir).configSchema?.required ?? [];
      expect(requiredKeys.length, dir).toBeGreaterThan(0);
      for (const key of requiredKeys) {
        expect(configTargets(manifest(dir).id), key).toContain(key);
      }
    }
  });

  test("the ingest service provides the feed data-manager reads, and the token travels with it", () => {
    expect(manifest("ingest").provides).toContain("road-conditions-feed");
    const operatorToken = (extension.config ?? []).find((e) => e.key === "operatorToken");
    expect(operatorToken).toBeDefined();
    expect(operatorToken!.targets).toContainEqual({ capability: "road-conditions-feed" });
  });
});

describe("OpenMapX's community manifest rules", () => {
  const ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;
  const SEMVER =
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
  const all = (): [string, Record<string, unknown>][] => [
    ["extension.json", extension],
    ...manifests.map(
      ([dir, m]) =>
        [`services/${dir}/service.json`, m as unknown as Record<string, unknown>] as [
          string,
          Record<string, unknown>,
        ],
    ),
  ];

  test.each(all())("%s declares platform 1.0, a semver version and a valid id", (_path, m) => {
    expect(m["platform"]).toBe("1.0");
    expect(m["version"]).toMatch(SEMVER);
    expect(m["id"]).toMatch(ID);
    expect((m["id"] as string).length).toBeLessThanOrEqual(48);
  });

  test.each(manifests)("services/%s/service.json is labelled community", (_dir, m) => {
    expect((m as unknown as { quality: string }).quality).toBe("community");
  });

  test.each(manifests)(
    "services/%s/service.json names its capabilities and data types under the openconditions vendor or well-known capabilities",
    (_dir, m) => {
      const raw = m as unknown as {
        provides?: (string | { capability: string })[];
        produces?: { type: string }[];
        consumes?: { type: string }[];
      };
      const wellKnownCapabilities = new Set(["road-conditions-feed"]);
      for (const provided of raw.provides ?? []) {
        const name = typeof provided === "string" ? provided : provided.capability;
        if (wellKnownCapabilities.has(name)) continue;
        expect(name).toMatch(/^openconditions\/[a-z0-9]+(-[a-z0-9]+)*$/);
      }
      const dataTypes = [
        ...(raw.produces ?? []).map((p) => p.type),
        ...(raw.consumes ?? []).map((c) => c.type),
      ];
      for (const name of dataTypes)
        expect(name).toMatch(/^openconditions\/[a-z0-9]+(-[a-z0-9]+)*$/);
    },
  );

  test("the extension's licence is the licence of every service it installs", () => {
    for (const { service } of extension.services) {
      const found = manifests.find(([, m]) => m.id === service);
      expect(found, service).toBeDefined();
      expect((found![1] as unknown as { license: string }).license).toBe(extension["license"]);
    }
    expect(extension["license"]).toBe("AGPL-3.0-or-later");
  });

  // OpenMapX applies a configuration only once every enabled service has a
  // value or a stored secret for each key its schema requires, and names the
  // missing ones; a service not enabled is not held to them. Each list is
  // exactly what the service refuses to start without.
  const required: Record<string, string[]> = {
    ingest: ["OPENCONDITIONS_SECRETS_KEY", "OPENCONDITIONS_INSTANCE_ID"],
    "ingest-heavy": ["OPENCONDITIONS_SECRETS_KEY", "OPENCONDITIONS_INSTANCE_ID"],
    "contributions-api": [
      "OPENCONDITIONS_SECRETS_KEY",
      "OPENCONDITIONS_GRANT_SECRET",
      "OPENCONDITIONS_REVIEWER_TOKEN",
      "OPENCONDITIONS_INSTANCE_ID",
    ],
    // The secrets key is needed only when federation is enabled.
    federation: ["OPENCONDITIONS_INSTANCE_ID"],
  };

  test.each(manifests)(
    "services/%s/service.json requires exactly the settings the service cannot start without",
    (dir, m) => {
      expect(m.configSchema?.required).toEqual(required[dir]);
      for (const key of required[dir] ?? []) expect(properties(m), key).toHaveProperty(key);
    },
  );

  test("every OpenConditions service manifest is covered", () => {
    expect(manifests.map(([dir]) => dir).sort()).toEqual(Object.keys(required).sort());
  });
});

describe("ingest and federation database connection budgets", () => {
  // OpenMapX provisions every extension database role with `CONNECTION LIMIT 20`
  // (services/postgis/scripts/extension-roles.sh in OpenMapX).
  const OPENMAPX_ROLE_CONNECTION_LIMIT = 20;

  function postgresCallCounts(roots: readonly string[]): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const root of roots) {
      const src = new URL(`${root}/src/`, repo);
      const entries = readdirSync(src, { recursive: true, encoding: "utf8" }).filter(
        (f) =>
          f.endsWith(".ts") &&
          !f.includes("__tests__") &&
          !f.endsWith(".test.ts") &&
          !f.endsWith(".integration.ts"),
      );
      for (const file of entries) {
        const text = readFileSync(new URL(file, src), "utf8");
        const calls = text.match(/\bpostgres\s*\(/g);
        if (calls) counts[`${root}/src/${file.replaceAll("\\", "/")}`] = calls.length;
      }
    }
    return counts;
  }

  test("ingest and federation each stay within OpenMapX's 20-connection role limit", () => {
    const servicesSharingRole = manifests
      .filter(([, m]) =>
        m.requests?.database?.roles.some((r) => r.name === "openconditions_ingest"),
      )
      .map(([dir]) => dir)
      .sort();
    expect(servicesSharingRole).toEqual(["ingest", "ingest-heavy"]);

    const primaryEnv = manifest("ingest").container.environment ?? {};
    const heavyEnv = manifest("ingest-heavy").container.environment ?? {};
    const primaryLimits = resolveIngestPoolLimits(primaryEnv);
    const heavyLimits = resolveIngestPoolLimits(heavyEnv);

    const primaryMax =
      primaryLimits.writer +
      primaryLimits.api +
      primaryLimits.maintenance +
      primaryLimits.authority +
      primaryLimits.lease;
    const heavyMax =
      heavyLimits.writer +
      heavyLimits.api +
      heavyLimits.maintenance +
      heavyLimits.authority +
      heavyLimits.lease;
    const options = federationPoolOptions({});
    const { api, control } = pullPools(options);
    expect(api.max + control.max).toBe(options.max);
    const federationMax = api.max + control.max + (federationLockPoolOptions().max ?? 0);
    const migrationMax = MIGRATION_POOL_MAX;

    // Every runtime `postgres(...)` call of both roles is
    // counted here: the long-running pools take the options summed above, and
    // an ops command opens a single connection, or a second one where it asks a
    // publisher: the request is reserved while other work of it goes on.
    const federation = readFileSync(new URL("services/federation/src/main.ts", repo), "utf8");
    expect(federation).toContain("const options = federationPoolOptions(process.env)");
    expect(federation).toContain("? pullPools(options) : undefined");
    expect(federation).toContain("postgres(url, pools?.api ?? options)");
    expect(federation).toContain("pools ? postgres(url, pools.control) : sql");
    // The first connection finds out whether there is a peer to ask, and is over before the pools.
    expect(federation).toMatch(
      /const first = postgres\(url, \{ \.\.\.options, max: 1 \}\);[\s\S]*await first\.end\([\s\S]*const sql = postgres/,
    );
    const pooledCalls: Record<string, RegExp> = {
      "services/federation/src/process-lock.ts": /\bpostgres\(url, federationLockPoolOptions\(\)\)/,
    };
    for (const [file, call] of Object.entries(pooledCalls)) {
      expect(readFileSync(new URL(file, repo), "utf8"), file).toMatch(call);
    }
    const ingestDb = readFileSync(new URL("services/ingest/src/db.ts", repo), "utf8");
    expect([...ingestDb.matchAll(/\bpostgres\(DATABASE_URL, poolOptions\.\w+\)/g)]).toHaveLength(5);
    const opsCliFiles = [
      "services/federation/src/ops/admin.ts",
      "services/ingest/src/ops/bootstrap.ts",
      "services/ingest/src/ops/instance.ts",
      "services/ingest/src/ops/raw.ts",
      "services/ingest/src/ops/road-conditions-readiness.ts",
    ];
    for (const file of opsCliFiles) {
      const text = readFileSync(new URL(file, repo), "utf8");
      expect(text, file).toMatch(/\bpostgres\([\s\S]*?\bmax:\s*1\b/);
    }
    for (const file of ["services/ingest/src/ops/command-work.ts"]) {
      const text = readFileSync(new URL(file, repo), "utf8");
      expect(text, file).toMatch(/\bpostgres\([\s\S]*?\bmax:\s*2\b/);
    }
    const oneOpsCliMax = 2;

    expect(postgresCallCounts(["services/ingest", "services/federation"])).toEqual({
      "services/federation/src/main.ts": 3,
      "services/federation/src/ops/admin.ts": 1,
      "services/federation/src/process-lock.ts": 1,
      "services/ingest/src/db.ts": 5,
      "services/ingest/src/ops/bootstrap.ts": 1,
      "services/ingest/src/ops/command-work.ts": 1,
      "services/ingest/src/ops/instance.ts": 1,
      "services/ingest/src/ops/raw.ts": 1,
      "services/ingest/src/ops/road-conditions-readiness.ts": 1,
    });

    const total = primaryMax + heavyMax + migrationMax + oneOpsCliMax;
    expect(primaryMax).toBe(11);
    expect(heavyMax).toBe(6);
    expect(federationMax).toBe(5);
    expect(federationMax + oneOpsCliMax).toBeLessThanOrEqual(OPENMAPX_ROLE_CONNECTION_LIMIT);
    expect(migrationMax).toBe(1);
    expect(total).toBeLessThanOrEqual(OPENMAPX_ROLE_CONNECTION_LIMIT);
  });
});
