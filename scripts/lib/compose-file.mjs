/** Both files ship with the release. Only the override contains administrator settings. */
export const COMPOSE_FILE = "deploy/compose/compose.yaml";
export const BUNDLED_FILE = "deploy/compose/compose.bundled.yaml";

/** The services the file runs, by directory: each has a manifest it follows. */
export const COMPOSE_SERVICES = ["ingest", "ingest-heavy", "contributions-api", "federation"];

/** The database image of the integration tests (`POSTGIS_IMAGES` in packages/test-database). */
const POSTGIS_IMAGE =
  "ghcr.io/baosystems/postgis:19-3.7@sha256:3b2dd2f3245f62658591f8e8ca18fc39c3c4d0421d2b48cdcb3dc545a284e731";

/**
 * What the bundled server is started with. A poll changes rows all over its
 * tables, and the first change to a page after a checkpoint logs the page
 * whole: fewer checkpoints write fewer pages, compression shrinks those that
 * are logged. The log's size has to hold what a checkpoint interval writes, or
 * it brings the next checkpoint forward.
 */
const POSTGRES_SETTINGS = [
  {
    name: "wal_compression",
    variable: "OPENCONDITIONS_POSTGRES_WAL_COMPRESSION",
    value: "zstd",
  },
  {
    name: "checkpoint_timeout",
    variable: "OPENCONDITIONS_POSTGRES_CHECKPOINT_TIMEOUT",
    value: "15min",
  },
  { name: "max_wal_size", variable: "OPENCONDITIONS_POSTGRES_MAX_WAL_SIZE", value: "4GB" },
];

/**
 * What a service is held to beyond its image's own user, who owns none of the files it
 * runs. None of them needs a capability or gains a privilege. The importers'
 * containment asks the kernel for a filter of its own, which takes the lock on privileges
 * and no capability. The root file system stays writable: Compose puts secrets that come from the
 * environment there, and refuses them in a service where it is not.
 */
const hardening = (capDrop) => [
  "    cap_drop:",
  ...capDrop.map((capability) => `      - ${capability}`),
  "    security_opt:",
  "      - no-new-privileges:true",
  "    pids_limit: 512",
];

// An image from before the instance decided its feeds in the database polls every
// feed when nothing selects one. Check both roles even with an external database,
// where no bootstrap command runs. Keep tini's signal forwarding to Node.
const INGEST_COMMAND = `    command:
      - sh
      - -ec
      - |
        if ! test -r dist/instance.js; then
          echo 'This deployment requires an ingest image with the instance command' >&2
          exit 1
        fi
        exec node dist/index.js`;

/**
 * What the manifests do not say: how a standalone operator names each setting.
 * `environment` comes after the manifest's own; `secrets` maps the variable a
 * service reads from a file to the operator's variable that holds its value.
 */
const STANDALONE = {
  ingest: {
    environment: {},
    command: INGEST_COMMAND,
    secrets: {
      DATABASE_URL: "OPENCONDITIONS_INGEST_DATABASE_URL",
      OPENCONDITIONS_SECRETS_KEY: "OPENCONDITIONS_SECRETS_KEY",
    },
    publish: "${OPENCONDITIONS_INGEST_LISTEN:-127.0.0.1:4100}",
  },
  "ingest-heavy": {
    profile: "heavy",
    environment: {},
    command: INGEST_COMMAND,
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
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const image = ({ container }) => `${container.image}:${container.tag}@${container.digest}`;
const memoryVariable = (service) =>
  `OPENCONDITIONS_${service.toUpperCase().replaceAll("-", "_")}_MEMORY`;

function renderService(service, manifest) {
  const { container, volumes = [] } = manifest;
  const {
    profile,
    command,
    environment,
    secrets,
    publish,
    envFile = service,
  } = STANDALONE[service];
  const { path, port, interval, timeout, retries, startPeriod } = container.healthcheck;
  if (
    !container.tag ||
    container.tag === "latest" ||
    container.tag !== manifest.version ||
    !DIGEST.test(container.digest)
  ) {
    throw new Error(`${service}: pin the release tag and image digest`);
  }
  const exposed = container.expose ?? [];
  if (
    exposed.length !== (publish ? 1 : 0) ||
    (publish && exposed[0] !== port) ||
    String(port) !== container.environment.PORT ||
    container.healthcheck.type !== "http"
  ) {
    throw new Error(`${service}: expose, PORT and the HTTP health check must agree`);
  }
  if (
    volumes.length > 1 ||
    volumes.some(
      (v) =>
        v.name !== `openmapx-openconditions-${service}-data` || typeof v.readOnly !== "boolean",
    )
  ) {
    throw new Error(`${service}: expected at most one volume with explicit permissions`);
  }
  if (container.capDrop?.join() !== "ALL") {
    throw new Error(`${service}: drop every capability`);
  }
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
  // The bundled override supplies the database dependency. External
  // deployments bring their own prepared database and no setup credentials.
  const dependsOn = container.dependsOn.filter(({ service }) => service !== "postgis");
  const database = container.dependsOn.filter(({ service }) => service === "postgis");
  if (database.length !== 1 || database[0].condition !== "service_healthy") {
    throw new Error(`${service}: expected a healthy PostGIS dependency`);
  }
  if (
    service !== "ingest" &&
    !dependsOn.some(
      (dep) => dep.service === "openconditions-ingest" && dep.condition === "service_healthy",
    )
  ) {
    throw new Error(`${service}: wait for ingest to migrate and grant access`);
  }
  return [
    `  ${service}:`,
    `    image: ${image(manifest)}`,
    ...(profile ? [`    profiles: [${profile}]`] : []),
    ...(command ? [command] : []),
    `    restart: ${container.restart}`,
    `    mem_limit: \${${memoryVariable(service)}:-${container.memory}}`,
    ...hardening(container.capDrop),
    "    env_file:",
    `      - path: ./${envFile}.env`,
    "        required: false",
    "    environment:",
    ...Object.entries(variables).map(([name, value]) => `      ${name}: ${JSON.stringify(value)}`),
    "    secrets:",
    ...Object.values(secrets).map((variable) => `      - ${secretName(variable)}`),
    ...(publish ? ["    ports:", `      - "${publish}:${exposed[0]}"`] : []),
    ...(volumes.length > 0
      ? [
          "    volumes:",
          ...volumes.map(
            ({ mountAt, readOnly }) => `      - ${service}-data:${mountAt}${readOnly ? ":ro" : ""}`,
          ),
        ]
      : []),
    ...(dependsOn.length ? ["    depends_on:"] : []),
    ...dependsOn.flatMap(({ service: name, condition }) => [
      `      ${name.replace(/^openconditions-/, "")}:`,
      `        condition: ${condition}`,
    ]),
    "    healthcheck:",
    `      test: [CMD, curl, -fsS, -o, /dev/null, "http://localhost:${port}${path}"]`,
    `      interval: ${interval}`,
    `      timeout: ${timeout}`,
    `      retries: ${retries}`,
    `      start_period: ${startPeriod}`,
  ].join("\n");
}

const header = `# Generated by \`pnpm gen:compose\`. See README.md for the settings in .env.
# Use the files from a release that includes the bootstrap command.`;

function renderSecrets(variables) {
  return [...new Set(variables)]
    .map((name) => `  ${secretName(name)}:\n    environment: ${name}`)
    .join("\n");
}

/** Release preparation and the repository check use the same inputs and renderer. */
export function renderComposeFiles(manifests, release) {
  // The Python resolver has no OpenMapX service.json. Its image is already
  // qualified and pinned in the same release as the other three images.
  const resolver = release.images["openlr-resolver"];
  if (
    release.version !== manifests.ingest.version ||
    resolver?.repository !== "ghcr.io/openconditions/openlr-resolver" ||
    !DIGEST.test(resolver.digest)
  ) {
    throw new Error("Missing or invalid OpenLR resolver pin for this release");
  }
  const withData = COMPOSE_SERVICES.filter((service) => manifests[service].volumes?.length > 0);
  const variables = [
    ...COMPOSE_SERVICES.flatMap((service) => Object.values(STANDALONE[service].secrets)),
    "OPENCONDITIONS_OPENLR_DATABASE_URL",
  ];
  return {
    [COMPOSE_FILE]: `${header}
name: openconditions

services:
${COMPOSE_SERVICES.map((service) => renderService(service, manifests[service])).join("\n\n")}

  openlr-resolver:
    image: ${resolver.repository}:${release.version}@${resolver.digest}
    profiles: [openlr]
    restart: unless-stopped
${hardening(["ALL"]).join("\n")}
    # The resolver only accepts DATABASE_URL. Read it inside the container.
    command:
      - sh
      - -ec
      - |
        DATABASE_URL="$$(cat /run/secrets/openconditions-openlr-database-url)"
        : "$\${DATABASE_URL:?set OPENCONDITIONS_OPENLR_DATABASE_URL}"
        export DATABASE_URL
        exec python -m app
    secrets:
      - openconditions-openlr-database-url
    depends_on:
      ingest:
        condition: service_healthy

volumes:
${withData.map((service) => `  ${service}-data:`).join("\n")}

secrets:
${renderSecrets(variables)}
`,
    [BUNDLED_FILE]: `${header}
# Include after compose.yaml for the bundled database.
services:
  ingest:
    depends_on:
      bootstrap:
        condition: service_completed_successfully

  postgis:
    image: ${POSTGIS_IMAGE}
    restart: unless-stopped
    shm_size: 256m
    # Its entry point starts as root, hands the volume to the database's user and becomes that.
    cap_drop:
      - ALL
    cap_add:
      - CHOWN
      - DAC_OVERRIDE
      - FOWNER
      - SETGID
      - SETUID
    security_opt:
      - no-new-privileges:true
    # How often and how large pages are logged. Commits stay as durable as by default.
    command:
      - postgres
${POSTGRES_SETTINGS.map(({ name, variable, value }) => `      - -c\n      - ${name}=\${${variable}:-${value}}`).join("\n")}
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
    restart: "no"
    command: [node, dist/bootstrap.js]
${hardening(["ALL"]).join("\n")}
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

volumes:
  postgis-data:

secrets:
${renderSecrets(["POSTGRES_PASSWORD", "OPENCONDITIONS_ADMIN_DATABASE_URL"])}
`,
  };
}
