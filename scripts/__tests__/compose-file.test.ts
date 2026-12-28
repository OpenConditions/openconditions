import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { POSTGIS_IMAGES } from "../../packages/test-database/src/profile.js";
import { COMPOSE_FILE, COMPOSE_SERVICES, renderComposeFile } from "../lib/compose-file.mjs";

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const manifests = () =>
  Object.fromEntries(
    COMPOSE_SERVICES.map((name) => [name, JSON.parse(read(`services/${name}/service.json`))]),
  );

describe("the standalone Compose file", () => {
  it("is the one the manifests give", () => {
    expect(read(COMPOSE_FILE)).toBe(renderComposeFile(manifests()));
  });

  it("follows a manifest's image, limits, ports, volumes, health check and environment", () => {
    const changed = manifests();
    const { container, volumes } = changed["ingest"];
    Object.assign(container, { tag: "9.9.9", digest: "sha256:new", memory: "3g" });
    Object.assign(container.healthcheck, { path: "/ready", port: 4999, retries: 9 });
    container.environment["OPENCONDITIONS_ADDED"] = "yes";
    volumes[0].mountAt = "/elsewhere";
    const { bootstrap, ingest } = parse(renderComposeFile(changed)).services;
    expect(bootstrap.image).toBe("ghcr.io/openconditions/ingest:9.9.9@sha256:new");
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

  it("refuses a newly required setting it does not know", () => {
    const changed = manifests();
    changed["federation"].configSchema.required.push("OPENCONDITIONS_NEW");
    expect(() => renderComposeFile(changed)).toThrow(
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
      ["postgis", "postgis"],
      ["bootstrap", "postgis"],
      ["ingest", undefined],
      ["ingest-heavy", "heavy"],
      ["contributions-api", "contributions"],
      ["federation", "federation"],
    ]);
    expect(services.postgis.image).toBe(POSTGIS_IMAGES.pg19);
  });

  it("has every secret in the example settings, none with a value", () => {
    const example = read("deploy/compose/.env.example");
    const { secrets } = parse(read(COMPOSE_FILE));
    for (const { environment } of Object.values<{ environment: string }>(secrets)) {
      expect(example).toMatch(new RegExp(`^#?${environment}=(postgres://.*:\\$\\{.*)?$`, "m"));
    }
  });
});
