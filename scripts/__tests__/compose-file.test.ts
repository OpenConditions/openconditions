import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { POSTGIS_IMAGES } from "../../packages/test-database/src/profile.js";
import {
  BUNDLED_FILE,
  COMPOSE_FILE,
  COMPOSE_SERVICES,
  renderComposeFiles,
} from "../lib/compose-file.mjs";
import { testDirectory } from "./test-directory.js";

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const manifests = () =>
  Object.fromEntries(
    COMPOSE_SERVICES.map((name) => [name, JSON.parse(read(`services/${name}/service.json`))]),
  );

const release = JSON.parse(read(`docs/release-notes/${manifests().ingest.version}.json`));
const render = (values = manifests()) => renderComposeFiles(values, release);

describe("the standalone Compose files", () => {
  it("matches the committed deployment byte for byte", () => {
    for (const [path, bytes] of Object.entries(render())) expect(read(path)).toBe(bytes);
  });

  it("starts neither ingest process with an image that decides no feed in the database", () => {
    const { services } = parse(read(COMPOSE_FILE));
    for (const name of ["ingest", "ingest-heavy"]) {
      const cwd = testDirectory("oc-compose-command-");
      mkdirSync(join(cwd, "dist"));
      writeFileSync(join(cwd, "dist/index.js"), 'console.log("started")');
      const [program, ...args] = services[name].command;
      const run = () => spawnSync(program, args, { cwd, encoding: "utf8" });
      const refused = run();
      expect(refused.status).toBe(1);
      expect(refused.stdout).toBe("");
      expect(refused.stderr).toMatch(/with the instance command/);
      writeFileSync(join(cwd, "dist/instance.js"), "");
      expect(run()).toMatchObject({ status: 0, stdout: "started\n" });
    }
  });

  it("follows a manifest's image, limits, ports, volumes, health check and environment", () => {
    const changed = manifests();
    const { container, volumes } = changed["ingest"];
    const digest = `sha256:${"f".repeat(64)}`;
    Object.assign(container, { digest, memory: "3g" });
    Object.assign(container.healthcheck, { path: "/ready", port: 4999, retries: 9 });
    container.expose[0] = 4999;
    container.environment.PORT = "4999";
    container.environment["OPENCONDITIONS_ADDED"] = "yes";
    volumes[0].mountAt = "/elsewhere";
    const rendered = render(changed);
    const { ingest } = parse(rendered[COMPOSE_FILE]).services;
    const { bootstrap } = parse(rendered[BUNDLED_FILE]).services;
    expect(bootstrap.image).toBe(`ghcr.io/openconditions/ingest:${release.version}@${digest}`);
    expect(ingest).toMatchObject({
      image: bootstrap.image,
      mem_limit: "${OPENCONDITIONS_INGEST_MEMORY:-3g}",
      ports: ["${OPENCONDITIONS_INGEST_LISTEN:-127.0.0.1:4100}:4999"],
      volumes: ["ingest-data:/elsewhere"],
      environment: { OPENCONDITIONS_ADDED: "yes" },
      healthcheck: { retries: 9 },
    });
    expect(ingest.healthcheck.test).toContain("http://localhost:4999/ready");
  });

  it("leaves no container a capability, a way to gain one or processes without end", () => {
    const { postgis, ...own } = {
      ...parse(read(COMPOSE_FILE)).services,
      bootstrap: parse(read(BUNDLED_FILE)).services.bootstrap,
      postgis: parse(read(BUNDLED_FILE)).services.postgis,
    };
    expect(Object.keys(own)).toHaveLength(COMPOSE_SERVICES.length + 2);
    for (const [name, service] of Object.entries(own)) {
      expect(service, name).toMatchObject({
        cap_drop: ["ALL"],
        security_opt: ["no-new-privileges:true"],
        pids_limit: 512,
      });
      expect(service, name).not.toHaveProperty("cap_add");
      // Compose puts no secret of the environment into a service whose root is read-only.
      expect(service, name).not.toHaveProperty("read_only");
    }
    // It starts as root to hand its volume over, and keeps nothing that reaches beyond that.
    expect(postgis.cap_drop).toEqual(["ALL"]);
    expect(postgis.cap_add).toEqual(["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETGID", "SETUID"]);
    expect(postgis.security_opt).toEqual(["no-new-privileges:true"]);
    const changed = manifests();
    delete changed["ingest"].container.capDrop;
    expect(() => render(changed)).toThrow("ingest: drop every capability");
  });

  it("refuses a newly required setting it does not know", () => {
    const changed = manifests();
    changed["federation"].configSchema.required.push("OPENCONDITIONS_NEW");
    expect(() => render(changed)[COMPOSE_FILE]).toThrow(
      "federation requires OPENCONDITIONS_NEW, which the Compose file does not set",
    );
  });

  it("starts only ingest and its database without another profile", () => {
    const { services } = parse(read(COMPOSE_FILE));
    const profiles = Object.entries<{ profiles?: string[] }>(services).map(([name, service]) => [
      name,
      service.profiles?.[0],
    ]);
    expect(profiles).toEqual([
      ["ingest", undefined],
      ["ingest-heavy", "heavy"],
      ["contributions-api", "contributions"],
      ["federation", "federation"],
      ["openlr-resolver", "openlr"],
    ]);
    expect(services.ingest.depends_on).toBeUndefined();
    const bundled = parse(read(BUNDLED_FILE)).services;
    expect(bundled.postgis.image).toBe(POSTGIS_IMAGES.pg19);
    expect(bundled.bootstrap.depends_on).toEqual({ postgis: { condition: "service_healthy" } });
    expect(Object.keys(bundled.postgis.environment).sort()).toEqual([
      "POSTGRES_DB",
      "POSTGRES_PASSWORD_FILE",
    ]);
    expect(read(COMPOSE_FILE)).not.toMatch(/OPENCONDITIONS_ADMIN_DATABASE_URL|POSTGRES_PASSWORD/);
  });

  it("has every secret in the example settings, none with a value", () => {
    const example = read("deploy/compose/.env.example");
    const secrets = { ...parse(read(COMPOSE_FILE)).secrets, ...parse(read(BUNDLED_FILE)).secrets };
    for (const { environment } of Object.values<{ environment: string }>(secrets)) {
      expect(example).toMatch(new RegExp(`^#?${environment}=(postgres://.*:\\$\\{.*)?$`, "m"));
    }
  });
});

it("refuses a published port that disagrees with the listener and health check", () => {
  const changed = manifests();
  changed.ingest.container.expose[0] = 4998;
  expect(() => render(changed)[COMPOSE_FILE]).toThrow(/ingest.*expose/);
});

it("catches newly exposed ports even on an internal worker", () => {
  const changed = manifests();
  changed["ingest-heavy"].container.expose = [4100];
  expect(() => render(changed)[COMPOSE_FILE]).toThrow(/ingest-heavy.*expose/);
});

it("honors read-only mounts independently of the mount path", () => {
  const changed = manifests();
  changed.federation.volumes[0].readOnly = true;
  expect(parse(render(changed)[COMPOSE_FILE]).services.federation.volumes).toEqual([
    "federation-data:/data:ro",
  ]);
});

it("blocks bundled ingest until bootstrap succeeds", () => {
  expect(parse(read(BUNDLED_FILE)).services.ingest.depends_on.bootstrap).toEqual({
    condition: "service_completed_successfully",
  });
});

it("pins the opt-in graph reader to the producer's release digest and scopes its login", () => {
  const resolver = parse(read(COMPOSE_FILE)).services["openlr-resolver"];
  const { version, images } = release;
  expect(resolver).toMatchObject({
    profiles: ["openlr"],
    image: `ghcr.io/openconditions/openlr-resolver:${version}@${images["openlr-resolver"].digest}`,
    secrets: ["openconditions-openlr-database-url"],
  });
  expect(resolver.ports).toBeUndefined();
});

it("rejects moving tags, incomplete digests and renamed volumes", () => {
  const values = manifests();
  const ingest = values.ingest;
  ingest.container.tag = "latest";
  expect(() => render(values)).toThrow(/ingest.*pin/);
  ingest.container.tag = ingest.version;
  const digest = ingest.container.digest;
  ingest.container.digest = "sha256:abc";
  expect(() => render(values)).toThrow(/ingest.*pin/);
  ingest.container.digest = digest;
  ingest.volumes[0].name += "-replacement";
  expect(() => render(values)).toThrow(/ingest.*volume/);
});

it("refuses an unpinned resolver or one from a different release", () => {
  const bad = structuredClone(release);
  bad.images["openlr-resolver"].digest = "";
  expect(() => renderComposeFiles(manifests(), bad)).toThrow(/resolver pin/);
  expect(() => renderComposeFiles(manifests(), { ...release, version: "latest" })).toThrow(
    /resolver pin/,
  );
});
