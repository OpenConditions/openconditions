/** Where the generated file lives, relative to the repository root. */
export const COMPOSE_FILE = "deploy/compose/compose.yaml";

/** The services the file runs, by directory: each has a manifest it follows. */
export const COMPOSE_SERVICES = ["ingest", "ingest-heavy", "contributions-api", "federation"];

/** The database image of the integration tests (`POSTGIS_IMAGES` in packages/test-database). */
const POSTGIS_IMAGE =
  "ghcr.io/baosystems/postgis:19-3.7@sha256:3b2dd2f3245f62658591f8e8ca18fc39c3c4d0421d2b48cdcb3dc545a284e731";

/**
 * What the manifests do not say: how a standalone operator names each setting.
 * `environment` comes after the manifest's own; `secrets` maps the variable a
 * service reads from a file to the operator's variable that holds its value.
 */
const STANDALONE = {
  ingest: {
    environment: {
      OPENCONDITIONS_INGEST_FEEDS:
        "${OPENCONDITIONS_INGEST_FEEDS:?name the feeds to poll, or * for every feed}",
      OPENCONDITIONS_INGEST_FEEDS_EXCLUDE: "${OPENCONDITIONS_HEAVY_FEEDS:-}",
    },
    secrets: {
      DATABASE_URL: "OPENCONDITIONS_INGEST_DATABASE_URL",
      OPENCONDITIONS_SECRETS_KEY: "OPENCONDITIONS_SECRETS_KEY",
    },
    publish: "${OPENCONDITIONS_INGEST_LISTEN:-127.0.0.1:4100}",
  },
  "ingest-heavy": {
    profile: "heavy",
    environment: {
      // No feed has this name, so a forgotten list stops the start: an empty one means every feed.
      OPENCONDITIONS_INGEST_FEEDS: "${OPENCONDITIONS_HEAVY_FEEDS:-set-OPENCONDITIONS_HEAVY_FEEDS}",
    },
    secrets: {
      DATABASE_URL: "OPENCONDITIONS_INGEST_DATABASE_URL",
      OPENCONDITIONS_SECRETS_KEY: "OPENCONDITIONS_SECRETS_KEY",
    },
    envFile: "ingest",
  },
  "contributions-api": {
    profile: "contributions",
    environment: {},
    secrets: {
      DATABASE_URL: "OPENCONDITIONS_CONTRIBUTIONS_DATABASE_URL",
      OPENCONDITIONS_SECRETS_KEY: "OPENCONDITIONS_SECRETS_KEY",
      OPENCONDITIONS_GRANT_SECRET: "OPENCONDITIONS_GRANT_SECRET",
      OPENCONDITIONS_REVIEWER_TOKEN: "OPENCONDITIONS_REVIEWER_TOKEN",
    },
    publish: "${OPENCONDITIONS_CONTRIBUTIONS_LISTEN:-127.0.0.1:4200}",
  },
  federation: {
    profile: "federation",
    environment: {},
    secrets: {
      DATABASE_URL: "OPENCONDITIONS_FEDERATION_DATABASE_URL",
      OPENCONDITIONS_SECRETS_KEY: "OPENCONDITIONS_SECRETS_KEY",
    },
    publish: "${OPENCONDITIONS_FEDERATION_LISTEN:-127.0.0.1:4300}",
  },
};

const secretName = (variable) => variable.toLowerCase().replaceAll("_", "-");
/**
 * The path of a secret's file, or nothing while the operator's variable is
 * empty: the service then names the missing setting, and filling it in changes
 * the definition, so that the next `up` recreates the container.
 */
const secretFile = (variable) => `\${${variable}:+/run/secrets/${secretName(variable)}}`;
const image = ({ container }) => `${container.image}:${container.tag}@${container.digest}`;
const memoryVariable = (service) =>
  `OPENCONDITIONS_${service.toUpperCase().replaceAll("-", "_")}_MEMORY`;

function renderService(service, manifest) {
  const { container, volumes = [] } = manifest;
  const { profile, environment, secrets, publish, envFile = service } = STANDALONE[service];
  const { path, port, interval, timeout, retries, startPeriod } = container.healthcheck;
  const required = manifest.configSchema.required ?? [];
  for (const name of required) {
    if (name !== "OPENCONDITIONS_INSTANCE_ID" && !(name in environment) && !(name in secrets)) {
      throw new Error(`${service} requires ${name}, which the Compose file does not set`);
    }
  }
  const variables = {
    ...container.environment,
    OPENCONDITIONS_INSTANCE_ID:
      "${OPENCONDITIONS_INSTANCE_ID:?choose the permanent id of this instance}",
    ...environment,
    ...Object.fromEntries(
      Object.entries(secrets).map(([name, variable]) => [`${name}_FILE`, secretFile(variable)]),
    ),
  };
  const dependsOn = container.dependsOn.map(({ service: name, condition }) =>
    name === "postgis"
      ? { name, condition, optional: true }
      : { name: name.replace(/^openconditions-/, ""), condition },
  );
  if (service === "ingest") {
    dependsOn.push({
      name: "bootstrap",
      condition: "service_completed_successfully",
      optional: true,
    });
  }
  return [
    `  ${service}:`,
    `    image: ${image(manifest)}`,
    ...(profile ? [`    profiles: [${profile}]`] : []),
    `    restart: ${container.restart}`,
    `    mem_limit: \${${memoryVariable(service)}:-${container.memory}}`,
    "    env_file:",
    `      - path: ./${envFile}.env`,
    "        required: false",
    "    environment:",
    ...Object.entries(variables).map(([name, value]) => `      ${name}: ${JSON.stringify(value)}`),
    "    secrets:",
    ...Object.values(secrets).map((variable) => `      - ${secretName(variable)}`),
    ...(publish ? ["    ports:", `      - "${publish}:${port}"`] : []),
    ...(volumes.length > 0
      ? ["    volumes:", ...volumes.map(({ mountAt }) => `      - ${service}-data:${mountAt}`)]
      : []),
    "    depends_on:",
    ...dependsOn.flatMap(({ name, condition, optional }) => [
      `      ${name}:`,
      `        condition: ${condition}`,
      ...(optional ? ["        required: false"] : []),
    ]),
    "    healthcheck:",
    `      test: [CMD, curl, -fsS, -o, /dev/null, "http://localhost:${port}${path}"]`,
    `      interval: ${interval}`,
    `      timeout: ${timeout}`,
    `      retries: ${retries}`,
    `      start_period: ${startPeriod}`,
  ].join("\n");
}

/**
 * The Compose file for the given manifests (`service.json` contents by
 * directory). Product preparation calls it too, so a release's file pins the
 * images of that release.
 */
export function renderComposeFile(manifests) {
  const withData = COMPOSE_SERVICES.filter((service) => manifests[service].volumes?.length > 0);
  const variables = new Set([
    "POSTGRES_PASSWORD",
    "OPENCONDITIONS_ADMIN_DATABASE_URL",
    ...COMPOSE_SERVICES.flatMap((service) => Object.values(STANDALONE[service].secrets)),
  ]);
  return `# Generated from the service.json manifests by \`pnpm gen:compose\`; do not edit.
# Settings go in .env, next to this file: see README.md.
# Take this file from a release tag. Between releases, the one on main still pins the
# images of the last release, which can lack what this file needs.
name: openconditions

services:
  postgis:
    image: ${POSTGIS_IMAGE}
    profiles: [postgis]
    restart: unless-stopped
    shm_size: 256m
    environment:
      POSTGRES_DB: openconditions
      POSTGRES_PASSWORD_FILE: "${secretFile("POSTGRES_PASSWORD")}"
    secrets:
      - postgres-password
    volumes:
      - postgis-data:/var/lib/postgresql
    healthcheck:
      # Over TCP: the server that runs the init scripts listens on its socket only.
      test: [CMD, pg_isready, -h, 127.0.0.1, -U, postgres, -d, openconditions]
      interval: 5s
      timeout: 5s
      retries: 12
      start_period: 60s

  bootstrap:
    image: ${image(manifests.ingest)}
    profiles: [postgis]
    restart: "no"
    command: [node, dist/bootstrap.js]
    environment:
      OPENCONDITIONS_ADMIN_DATABASE_URL_FILE: "${secretFile("OPENCONDITIONS_ADMIN_DATABASE_URL")}"
      DATABASE_URL_FILE: "${secretFile("OPENCONDITIONS_INGEST_DATABASE_URL")}"
      # Empty without the service's URL, and its role is then not created.
      OPENCONDITIONS_CONTRIBUTIONS_DATABASE_URL_FILE: "${secretFile("OPENCONDITIONS_CONTRIBUTIONS_DATABASE_URL")}"
      OPENCONDITIONS_FEDERATION_DATABASE_URL_FILE: "${secretFile("OPENCONDITIONS_FEDERATION_DATABASE_URL")}"
    secrets:
      - openconditions-admin-database-url
      - openconditions-ingest-database-url
      - openconditions-contributions-database-url
      - openconditions-federation-database-url
    depends_on:
      postgis:
        condition: service_healthy
        required: false

${COMPOSE_SERVICES.map((service) => renderService(service, manifests[service])).join("\n\n")}

volumes:
  postgis-data:
${withData.map((service) => `  ${service}-data:`).join("\n")}

secrets:
${[...variables].map((name) => `  ${secretName(name)}:\n    environment: ${name}`).join("\n")}
`;
}
