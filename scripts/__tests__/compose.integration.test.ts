import { execFileSync } from "node:child_process";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { testDirectory } from "./test-directory.js";

const source = new URL("../../deploy/compose/", import.meta.url);

it("uses the documented default, external mode and per-service secret override", () => {
  const cwd = testDirectory("oc-compose-settings-");
  for (const file of ["compose.yaml", "compose.bundled.yaml"]) {
    copyFileSync(new URL(file, source), join(cwd, file));
  }
  const example = readFileSync(new URL(".env.example", source), "utf8")
    .replace("OPENCONDITIONS_INSTANCE_ID=", "OPENCONDITIONS_INSTANCE_ID=fixture.example.org")
    .replace("OPENCONDITIONS_SECRETS_KEY=", "OPENCONDITIONS_SECRETS_KEY=synthetic-key")
    .replace("POSTGRES_PASSWORD=", "POSTGRES_PASSWORD=synthetic-postgres")
    .replace("OPENCONDITIONS_INGEST_PASSWORD=", "OPENCONDITIONS_INGEST_PASSWORD=synthetic-ingest");
  const config = (settings: string) => {
    writeFileSync(join(cwd, ".env"), settings);
    const output = execFileSync("docker", ["compose", "config", "--format", "json"], {
      cwd,
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
      encoding: "utf8",
    });
    expect(output).not.toContain("synthetic-");
    return JSON.parse(output);
  };
  const bundled = config(example);
  expect(Object.keys(bundled.services).sort()).toEqual(["bootstrap", "ingest", "postgis"]);
  expect(bundled.services.ingest.depends_on.bootstrap).toMatchObject({
    condition: "service_completed_successfully",
    required: true,
  });
  // The example asks no publisher for anything until its operator approves a feed.
  expect(bundled.services.ingest.environment).toMatchObject({
    OPENCONDITIONS_INGEST_FEEDS: "",
    OPENCONDITIONS_INGEST_WORKER_FEEDS: "",
  });
  // The bundled server writes less often, and durability is left to its defaults.
  const settings = (command: string[]) => {
    expect(command[0]).toBe("postgres");
    const pairs = command.slice(1).filter((_, i) => i % 2 === 1);
    expect(command.slice(1).filter((_, i) => i % 2 === 0)).toEqual(pairs.map(() => "-c"));
    return Object.fromEntries(pairs.map((pair) => pair.split("=")));
  };
  const shipped = {
    wal_compression: "zstd",
    checkpoint_timeout: "15min",
    max_wal_size: "4GB",
  };
  expect(settings(bundled.services.postgis.command)).toEqual(shipped);
  // Each is set alone, through the line the example shows for it.
  for (const [name, value] of Object.entries({
    wal_compression: "off",
    checkpoint_timeout: "5min",
    max_wal_size: "1GB",
  })) {
    const variable = `OPENCONDITIONS_POSTGRES_${name.toUpperCase()}`;
    const shown = `#${variable}=${shipped[name as keyof typeof shipped]}`;
    expect(example).toContain(shown);
    const tuned = config(example.replace(shown, `${variable}=${value}`));
    expect(settings(tuned.services.postgis.command)).toEqual({ ...shipped, [name]: value });
  }
  // A second directory still shares the fixed project name. The documented
  // restore setting must select an entirely separate set of volumes.
  const guide = readFileSync(new URL("../../docs/compose.md", import.meta.url), "utf8");
  const project = guide.match(/`COMPOSE_PROJECT_NAME=([a-z0-9-]+)`/)?.[1];
  expect(project).toBeDefined();
  const recovery = config(`${example}\nCOMPOSE_PROJECT_NAME=${project}\n`);
  expect(recovery.name).toBe(project);
  expect(recovery.volumes["postgis-data"].name).toBe(`${project}_postgis-data`);
  for (const [key, volume] of Object.entries(bundled.volumes)) {
    expect(recovery.volumes[key].name).not.toBe((volume as { name: string }).name);
  }

  const external = example
    .replace("COMPOSE_FILE=compose.yaml:compose.bundled.yaml", "COMPOSE_FILE=compose.yaml")
    .replace(/^(OPENCONDITIONS_ADMIN_DATABASE_URL|POSTGRES_PASSWORD)=.*$/gm, "");
  const runtime = config(external);
  expect(Object.keys(runtime.services)).toEqual(["ingest"]);
  expect(JSON.stringify(runtime)).not.toMatch(/postgres-password|admin-database-url/);

  const override = guide.match(/```yaml\n([\s\S]+?)\n```/)?.[1];
  expect(override).toBeDefined();
  writeFileSync(join(cwd, "compose.secrets.yaml"), override!);
  const optional = config(
    external
      .replace(/^COMPOSE_FILE=compose\.yaml$/m, "COMPOSE_FILE=compose.yaml:compose.secrets.yaml")
      .replace("COMPOSE_PROFILES=", "COMPOSE_PROFILES=heavy,federation,openlr,contributions") +
      "\nOPENCONDITIONS_OPERATOR_TOKEN=synthetic-operator\nAU_NSW_TFNSW_API_KEY=synthetic-feed\n" +
      "OPENCONDITIONS_INGEST_FEEDS=nl-ndw-flow@r1.0.0123456789abcdef0123\n" +
      "OPENCONDITIONS_INGEST_WORKER_FEEDS=nl-ndw-flow\n",
  );
  // Both ingest processes take the same approvals and the same assignment.
  for (const service of ["ingest", "ingest-heavy"]) {
    expect(optional.services[service].environment).toMatchObject({
      OPENCONDITIONS_INGEST_FEEDS: "nl-ndw-flow@r1.0.0123456789abcdef0123",
      OPENCONDITIONS_INGEST_WORKER_FEEDS: "nl-ndw-flow",
    });
  }
  expect(optional.services.ingest.environment.OPENCONDITIONS_OPERATOR_TOKEN_FILE).toBe(
    "/run/secrets/operator-token",
  );
  expect(optional.services.ingest.environment.AU_NSW_TFNSW_API_KEY_FILE).toBe(
    "/run/secrets/nsw-key",
  );
  expect(optional.services.federation.environment.OPENCONDITIONS_FEDERATION_CLIENT_KEY_FILE).toBe(
    "/run/secrets/client-key",
  );
  for (const [name, service] of Object.entries(optional.services)) {
    if (name !== "ingest") expect(JSON.stringify(service)).not.toMatch(/operator-token|nsw-key/);
    if (name !== "federation") expect(JSON.stringify(service)).not.toContain("client-key");
    if (name !== "openlr-resolver")
      expect(JSON.stringify(service)).not.toContain("openlr-database-url");
  }
});
