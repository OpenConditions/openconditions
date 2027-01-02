import {
  type Catalog,
  type CatalogFeed,
  type CredentialField,
  credentialEnvName,
  feedCredentialNames,
  isSettingsGroup,
} from "@openconditions/ingest-framework";

/**
 * What the credential artefacts are generated from: the polled feeds, the
 * disabled ones (whose access an operator may have to request before they can
 * be enabled), the shared groups, and the readers of a group of settings that
 * are no feed (the road-graph import reads `@overpass.urls`), by group.
 */
export type CredentialCatalog = Pick<Catalog, "feeds" | "credentials"> & {
  disabled?: readonly CatalogFeed[];
  settingReaders?: Readonly<Record<string, readonly string[]>>;
};

/** One credential env var and the field that documents it. */
interface CredentialVar {
  /** `<account>.<field>`, as the service calls it. */
  name: string;
  env: string;
  field: CredentialField | undefined;
  /** The shared group it belongs to; undefined for a feed's own field. */
  group?: string;
}

/** The shared group of a ref (`@group.field`) and its field name; undefined for a feed field. */
function sharedRef(ref: string): { group: string; field: string } | undefined {
  if (!ref.startsWith("@")) return undefined;
  const [group = "", field = ""] = ref.slice(1).split(".");
  return { group, field };
}

/** Every credential a feed reads, in declaration order, with the field that documents it. */
function feedVars(feed: CatalogFeed, catalog: CredentialCatalog): CredentialVar[] {
  return feedCredentialNames(feed).map(({ ref, name }) => {
    const env = credentialEnvName(ownerId(feed), ref);
    const shared = sharedRef(ref);
    if (shared) {
      return {
        name,
        env,
        field: catalog.credentials.groups[shared.group]?.[shared.field],
        group: shared.group,
      };
    }
    return { name, env, field: feed.credentials?.[ref] };
  });
}

/** The feed a credential belongs to: a catalogue child's parent. */
function ownerId(feed: CatalogFeed): string {
  return feed.parentSourceId ?? feed.id;
}

/** The keyed feeds with their credentials; the children of one parent, which share its names, once. */
function keyedFeeds(catalog: CredentialCatalog): { feed: CatalogFeed; vars: CredentialVar[] }[] {
  const out: { feed: CatalogFeed; vars: CredentialVar[] }[] = [];
  const seen = new Set<string>();
  for (const feed of [...catalog.feeds, ...(catalog.disabled ?? [])]) {
    const vars = feedVars(feed, catalog);
    if (vars.length === 0 || seen.has(ownerId(feed))) continue;
    seen.add(ownerId(feed));
    out.push({ feed, vars });
  }
  return out;
}

/** A var's own lines: its default, when it has one, then `VAR=`. */
function varLines(v: CredentialVar): string[] {
  return [...(v.field?.default ? [`# Default: ${v.field.default}`] : []), `${v.env}=`];
}

/**
 * Whether a var is a setting, a field of a group of settings (see
 * `isSettingsGroup`): plain configuration with a default, not a secret.
 */
function isSetting(catalog: CredentialCatalog, v: CredentialVar): boolean {
  return v.group !== undefined && isSettingsGroup(catalog.credentials.groups[v.group] ?? {});
}

/** The comment lines of a field's setup guide. */
function guideLines(field: CredentialField | undefined): string[] {
  const setup = field?.setup;
  const lines: string[] = [];
  if (setup?.url) lines.push(`# ${setup.urlLabel ?? "Get credentials"}: ${setup.url}`);
  if (setup?.notes) lines.push(`# ${setup.notes}`);
  return lines;
}

/**
 * The `.env.example` credential section: one commented block per shared group
 * the feeds use, then one per keyed feed with the vars it adds.
 *
 * Each var is emitted once. `.env` parsers are last-occurrence-wins, so a
 * second blank `VAR=` line would silently null out a value an operator filled
 * in under an earlier block.
 */
export function envExampleFor(catalog: CredentialCatalog): string {
  const seen = new Set<string>();
  const blocks: string[] = [];
  const keyed = keyedFeeds(catalog);

  const groups = new Map<string, { users: string[]; vars: CredentialVar[] }>();
  for (const { feed, vars } of keyed) {
    for (const v of vars) {
      if (v.group === undefined) continue;
      const entry = groups.get(v.group) ?? { users: [], vars: [] };
      if (!entry.users.includes(ownerId(feed))) entry.users.push(ownerId(feed));
      if (!entry.vars.some((known) => known.env === v.env)) entry.vars.push(v);
      groups.set(v.group, entry);
    }
  }
  for (const [group, { users, vars }] of groups) {
    const readers = [...users, ...(catalog.settingReaders?.[group] ?? [])];
    const lines = [
      `# Shared: ${group} (${readers.join(", ")})`,
      ...guideLines(vars.find((v) => v.field?.setup)?.field),
    ];
    for (const v of vars) {
      seen.add(v.env);
      lines.push(...varLines(v));
    }
    blocks.push(lines.join("\n"));
  }

  for (const { feed, vars } of keyed) {
    const own = vars.filter((v) => !seen.has(v.env));
    if (own.length === 0) continue;
    const lines = [
      `# ${feed.name} (${ownerId(feed)})${feed.disabled ? `, disabled: ${feed.disabled.reason}` : ""}`,
      ...guideLines(own.find((v) => v.field?.setup)?.field),
    ];
    for (const v of own) {
      seen.add(v.env);
      lines.push(...varLines(v));
    }
    blocks.push(lines.join("\n"));
  }
  return `${blocks.join("\n\n")}\n`;
}

/**
 * `services/ingest/src/credentials/provisioned.ts`: which variable a deployment
 * provisions each credential by, for the feeds the image itself carries. The
 * running service reads this table and derives no name, so nothing a later
 * release or an operator's own definition says can have it read a variable.
 */
export function provisionedFor(catalog: CredentialCatalog): string {
  const secrets = new Map<string, string>();
  const settings = new Map<string, string>();
  for (const { vars } of keyedFeeds(catalog)) {
    for (const v of vars) (isSetting(catalog, v) ? settings : secrets).set(v.name, v.env);
  }
  const table = (name: string, doc: string, entries: ReadonlyMap<string, string>) =>
    [
      `/** ${doc} */`,
      `export const ${name}: Readonly<Record<string, string>> = {`,
      ...[...entries]
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([credential, variable]) => `  "${credential}": "${variable}",`),
      "};",
    ].join("\n");
  return [
    "// Generated by `pnpm gen:credentials` from the feed catalogue. Do not edit by hand.",
    "",
    table(
      "SECRET_VARIABLES",
      "The variable, or with `_FILE` the file, a deployment may provision a credential by.",
      secrets,
    ),
    "",
    table("SETTING_VARIABLES", "The same for instance settings, which are no secrets.", settings),
    "",
  ].join("\n");
}

/** A field the ingest service itself reads, not one a feed declares. */
interface ServiceField {
  title: string;
  description: string;
  /** A vault secret: mounted as a file, read through `<KEY>_FILE`, never defaulted. */
  secret?: true;
  /** The value OpenMapX renders when the operator sets nothing; absent = unset. */
  default?: string;
  /** Read by primary ingest alone, so the heavy process's manifest leaves it out. */
  primaryOnly?: true;
}

/**
 * The fields the ingest service refuses to start without, which its
 * manifest lists as `configSchema.required`: OpenMapX then applies a
 * configuration only once an enabled service has a value or a stored secret
 * for each, and names the ones it lacks.
 */
export const REQUIRED_SERVICE_FIELDS: readonly string[] = [
  "OPENCONDITIONS_SECRETS_KEY",
  "OPENCONDITIONS_INSTANCE_ID",
];

/**
 * The ingest service's own configuration, hand-written here and written into
 * `service.json` beside the fields generated from the catalogue. Under
 * OpenMapX a community service's `container.environment` reaches the
 * container verbatim (a `${VAR}` stays literal), so everything an operator
 * sets is one of these: a setting with its default, or a vault secret.
 * An empty default renders the variable empty, which every reader takes as
 * its built-in default.
 */
const SERVICE_FIELDS: Readonly<Record<string, ServiceField>> = {
  PUN_COORDINATION_DIR: {
    title: "PUN persistent client coordination directory",
    description:
      "Shared persistent writable directory for all acquiring Cruscotto Italia clients under this operator. Empty uses cruscotto-italia-client beneath OPENCONDITIONS_STATE_DIR, or ~/.cache/openconditions for local CLI use. Preserve budget.json across restarts and container replacement.",
    default: "",
  },
  OPENCONDITIONS_SECRETS_KEY: {
    title: "Secrets key",
    description:
      "Required. The key that provider credentials entered here, OAuth logins and the instance's private keys are encrypted with in the OpenConditions tables: 64 hexadecimal characters. Under OpenMapX the extension generates and sets this same value on every OpenConditions service; standalone, generate it once with openssl rand -hex 32 and set the same value on every OpenConditions service of this instance (the heavy-feeds ingest, contributions API and federation); each refuses to start with another key. It is not recoverable from the OpenConditions tables: keep a copy in your recovery set. Under OpenMapX this vault stores it encrypted with OpenMapX's own secrets key, so a database backup protects it only while that key stays out of the backup, and both keys belong in the recovery set. Losing it means entering every provider credential and logging in to every account again, and making new issuer and federation keys, which changes the federation identity. The service refuses to start without it, or with a key that cannot decrypt what is stored.",
    secret: true,
  },
  OPENCONDITIONS_OPERATOR_TOKEN: {
    title: "Operator token",
    description:
      "Operator token for restricted reads and explicit interactive searches of approved feeds. It bypasses the public HTTP allowance. Publisher request limits still apply. The service refuses a token shorter than 32 characters. Under OpenMapX the extension generates and shares this value with the OpenConditions integration and data-manager's road-conditions-feed capability; standalone, set the same token on every operator client. Unset, callers read in the public scope and receive none of the restricted sources, those whose licence or terms keep their records from public redistribution: Tankerkönig (DE), E-Control (AT) and OpenStreetMap fuel stations, OpenStreetMap, BNLS (FR) and Mobidrom Park+Ride (DE) car parks, and OpenStreetMap, Open Charge Map and NAP Slovenija charge points.",
    secret: true,
  },
  SEGMENT_REGIONS: {
    title: "Road graph regions",
    description:
      "Complete JSON array of {id,bbox,tz,pbfUrls?,highwayClasses?}. Used by import, binding coverage and speed profiles. Unset or [] means no configured graph coverage. See graph-binding documentation.",
    default: "",
  },
  SEGMENT_HIGHWAY_CLASSES: {
    title: "Road graph highway classes",
    description:
      "Comma-separated OSM highway values the road-graph import keeps. Empty: the built-in set.",
    default: "",
  },
  BIND_ENABLED: {
    title: "Bind records to the road graph",
    description: '"false" turns binding records to road-graph segments off. Empty: on.',
    default: "",
  },
  BIND_MAX_OFFSET_M: {
    title: "Binding max offset (m)",
    description:
      "How far a record's geometry may lie from a segment and still bind to it. Empty: the built-in default.",
    default: "",
  },
  BIND_CONCURRENCY: {
    title: "Binding concurrency",
    description: "Records bound in parallel. Empty: the built-in default.",
    default: "",
  },
  TRAVEL_TIME_ROUTING: {
    title: "Route on travel times (experimental)",
    description:
      '"true" adds speeds derived from published travel times to the routing speed feed, on short, unambiguous motorway and trunk routes without a measured link. Their effect on journey estimates is unproven. Empty: off.',
    default: "",
  },
  OPENLR_RESOLVER_URL: {
    title: "OpenLR resolver URL",
    description:
      "URL of the OpenLR map-match resolver service. Empty: observations that carry only OpenLR (no coordinates) are dropped rather than resolved.",
    default: "",
  },
  OPENCONDITIONS_JMA_WARNING_COVERAGE: {
    title: "JMA warning coverage contract",
    description:
      "Set to incomplete only after accepting observed-report-only warning coverage. Empty: warning ingestion refuses execution. This never qualifies authoritative bootstrap or all-clear coverage.",
    default: "",
  },
  OPENCONDITIONS_JMA_EGRESS_ID: {
    title: "JMA shared egress identity",
    description:
      "Use one explicit identity and one database for all JMA workers sharing the provider-visible IP. Empty: JMA ingestion refuses execution.",
    default: "",
  },
  OPENCONDITIONS_FETCH_TIMEOUT_MS: {
    title: "Feed fetch timeout (ms)",
    description: "Timeout of every feed fetch. Empty: 60000.",
    default: "",
  },
  OPENCONDITIONS_EGRESS_ALLOWED_HOSTS: {
    title: "Egress allowed private hosts",
    description:
      "Comma-separated private hostnames trusted for all feeds. Leave empty unless required. Local OSM interpreters granted by OpenMapX need no entry.",
    default: "",
  },
  OPENCONDITIONS_DOWNLOAD_MAX_BYTES: {
    title: "Artifact download cap (bytes)",
    description: "Largest artifact (PBF extract) a download streams. Empty: 8 GiB.",
    default: "",
  },
  OPENCONDITIONS_DOWNLOAD_TIMEOUT_MS: {
    title: "Artifact download timeout (ms)",
    description: "Overall timeout of an artifact download. Empty: 30 minutes.",
    default: "",
  },
  OPENCONDITIONS_PUN_TIMEOUT_MS: {
    title: "PUN acquisition timeout (ms)",
    description:
      "How long one pass over the Italian PUN mirror's shards may take, at most 24 hours. A pass that reaches it fails, and the next one continues from the shards it verified. Empty: 4 hours.",
    default: "",
  },
  RATE_LIMIT_MAX: {
    title: "Rate limit: requests per window",
    description: "Requests one client may make per rate-limit window.",
    default: "120",
  },
  RATE_LIMIT_WINDOW_MS: {
    title: "Rate limit window (ms)",
    description: "Length of the rate-limit window.",
    default: "60000",
  },
  STREAM_MAX_CONNECTIONS: {
    title: "Live streams open at once",
    description: "Server-sent-event streams the service holds open at once.",
    default: "100",
  },
  OPENCONDITIONS_METRICS_PORT: {
    title: "Metrics port",
    description:
      "Port that serves Prometheus metrics of the feeds this process polls at /metrics. Must differ from the API's port. Empty: metrics are off.",
    default: "",
  },
  OPENCONDITIONS_METRICS_HOST: {
    title: "Metrics address",
    description:
      "Address the metrics port listens on. Any but a loopback address needs the metrics token, or the service fails boot. Empty: 127.0.0.1, which only the container itself reaches; set 0.0.0.0 for a Prometheus in another container.",
    default: "",
  },
  OPENCONDITIONS_METRICS_TOKEN: {
    title: "Metrics token",
    description:
      "Bearer token Prometheus presents to read /metrics, and nothing else; at least 32 characters, or the service fails boot. Required unless the metrics listen on a loopback address.",
    secret: true,
  },
  OPENCONDITIONS_ADMIN_PORT: {
    title: "Administration port",
    description:
      "Port of the administration API on primary ingest, which installs importers, approves feeds and enters credentials. Must differ from the API's and the metrics port. Never publish it. Empty: the administration API is off, and the instance command does the same.",
    default: "",
    primaryOnly: true,
  },
  OPENCONDITIONS_ADMIN_HOST: {
    title: "Administration address",
    description:
      "Address the administration port listens on. Empty: 127.0.0.1, which only the container itself reaches; set 0.0.0.0 for a server in another container of a private network.",
    default: "",
    primaryOnly: true,
  },
  OPENCONDITIONS_ADMIN_TOKEN: {
    title: "Administration token",
    description:
      "Bearer token of the administration API, and of nothing else: at least 32 characters, and another value than the operator token, the metrics token and the secrets key, or the service fails boot. Required with an administration port. Give it only to the server that administers this instance, never to a browser, an integration or a reader of its data.",
    secret: true,
    primaryOnly: true,
  },
  TRUST_PROXY_CIDRS: {
    title: "Trusted proxy ranges",
    description:
      "Addresses or subnets of the reverse proxies that connect to primary ingest and whose X-Forwarded-For names the client its limits go by. Empty: nobody is believed, and all clients behind a proxy share one limit. Name only proxies, never a network clients are on.",
    default: "",
  },
  TRUST_PROXY_CHAIN_CIDRS: {
    title: "Trusted proxies beyond the first",
    description:
      "Comma-separated addresses or subnets of proxies before the immediate proxy, such as a CDN. Leave empty to trust only one hop. Both ingest roles reject invalid entries and lists covering all IPv4 or all IPv6 addresses at startup.",
    default: "",
  },
  OPENCONDITIONS_RAW_MAX_BYTES: {
    title: "Raw archive cap (bytes)",
    description: "Cap on the raw payload archive's stored bytes; 0 = no cap. Empty: 10 GiB.",
    default: "",
  },
  OPENCONDITIONS_IMPORTER_MEMORY_MB: {
    title: "Importer memory (MB)",
    description:
      "Heap shared out among the importers, the child processes that read what feeds answer. Empty: 35% of the container's memory.",
    default: "",
  },
  OPENCONDITIONS_HISTORY_DAYS: {
    title: "Record history (days)",
    description: "Days to keep old revisions and tombstoned records. Leave empty for 7 days.",
    default: "",
  },
  OPENCONDITIONS_EVENT_CLASSES: {
    title: "Record classes with events",
    description:
      "Comma-separated record classes whose every change is kept as an ordered event for federation: situation, feature, offer. Add a source ID, as in feature:de-parking, to keep the events of that source only. None for no class at all: none. An unknown class fails boot. Empty: situation.",
    default: "",
  },
  OPENCONDITIONS_ON_DEMAND_DEADLINE_MS: {
    title: "On-demand read deadline (ms)",
    description:
      "How long an interactive search waits for on-demand sources before answering from storage. Defaults to 3000.",
    default: "",
  },
  OPENCONDITIONS_ON_DEMAND_CALLER_PER_MINUTE: {
    title: "On-demand requests per caller",
    description:
      "Publisher requests per minute for interactive searches from one client address. Defaults to 256.",
    default: "",
  },
  OPENCONDITIONS_ON_DEMAND_PER_MINUTE: {
    title: "On-demand requests of the instance",
    description:
      "Publisher requests per minute across all interactive searches on this ingest process. Defaults to 1024.",
    default: "",
  },
  OPENCONDITIONS_IMPORTER_ORIGIN: {
    title: "Importer release address",
    description:
      "HTTPS address of the importer bundle that instance check downloads, for a mirror of your own. Only that command contacts it, and every release is verified against the trust root of the image wherever it came from. Empty: the project's own releases.",
    default: "",
  },
  OPENCONDITIONS_INSTANCE_ID: {
    title: "Instance id",
    description:
      "Required. This instance's stable id, the namespace of every record it originates and its name to federation peers: a lower-case DNS name, e.g. maps.example.org. Set it before the first start; it can never change afterwards. Under OpenMapX the extension sets this same value on every OpenConditions service; standalone, set the same value on every OpenConditions service of this instance (the heavy-feeds ingest, contributions API and federation). The first ingest process to start seals it in the database, and every service refuses to start without it, with a value that is not a DNS name, or with another id than the sealed one.",
    default: "",
  },
  OPENCONDITIONS_CROWD_LICENSE: {
    title: "Crowd licence",
    description:
      "The licence /sources states for this instance's crowd reports: an SPDX id or LicenseRef-<name> of the licence registry, case exact. Under OpenMapX the extension sets this value on every OpenConditions service; standalone, set it to the same value as the contributions API's. An unknown id fails boot. Empty: ODbL-1.0.",
    default: "",
  },
  OPENCONDITIONS_CROWD_SOURCE_URI: {
    title: "Crowd credit URL",
    description:
      "The link /sources states for this instance's crowd reports, an http(s) URL. Under OpenMapX the extension sets this value on every OpenConditions service; standalone, set it to the same value as the contributions API's. Empty: none.",
    default: "",
  },
  OPENCONDITIONS_ARCHIVE_KEEP_NIGHTS: {
    title: "Archive nights kept",
    description: "Nights of dated files the nightly archive keeps; 0 keeps every night. Empty: 30.",
    default: "",
  },
  ARCHIVE_CRON: {
    title: "Archive schedule",
    description: 'Cron of the nightly archive build (UTC); "off" disables it. Empty: 30 3 * * *.',
    default: "",
  },
  SEGMENT_PROFILE_CRON: {
    title: "Segment profile schedule",
    description:
      'Leave empty to derive speed profiles after the scheduled road rebuild, or at 03:30 UTC on Monday if rebuilds are off. Set a separate UTC cron schedule or "off" to disable profiles.',
    default: "",
  },
  SEGMENT_REBUILD_CRON: {
    title: "Segment rebuild schedule",
    description:
      'Cron of the weekly road-graph segment rebuild (UTC); "off" disables it. Empty: 0 4 * * 1.',
    default: "",
  },
  OPENCONDITIONS_SHRINK_TRIPWIRE_RATIO: {
    title: "Shrink tripwire ratio",
    description:
      "An event feed's complete snapshot whose count does not exceed this share of its last published count is skipped as a likely partial parse, e.g. 0.1. Empty or 0: only a drop to zero is skipped.",
    default: "",
  },
  OPENCONDITIONS_MAX_FEED_BYTES: {
    title: "Feed response cap (bytes)",
    description: "Maximum response size before and after decompression. Leave empty for 512 MiB.",
    default: "",
  },
  OPENCONDITIONS_MAX_REDIRECTS: {
    title: "Feed redirects",
    description: "Redirects a feed fetch follows. Empty: 5.",
    default: "",
  },
  OPENCONDITIONS_MAX_OBSERVATIONS_PER_POLL: {
    title: "Readings per poll",
    description: "Cap on the readings one poll may hold; a poll above it fails. Empty: 1000000.",
    default: "",
  },
  OPENCONDITIONS_DB_WRITE_BATCH_SIZE: {
    title: "Database write batch",
    description:
      "Rows one bulk statement storing records, canonical features or readings sends at most, from 1 to 1000. A smaller batch lowers the memory PostgreSQL needs for one statement and can lengthen a large feed's writes. Any other value stops the start. Empty: 1000.",
    default: "",
  },
  OPENCONDITIONS_LATEST_CACHE_MB: {
    title: "Latest-reading cache",
    description:
      "Megabytes of memory for remembering what each polled series holds, so an unchanged reading is not read back; a source is cached whole or not at all. 0 turns it off. Empty: 8% of the heap limit.",
    default: "",
  },
  OPENCONDITIONS_OSM_MAXSPEED_FALLBACK: {
    title: "OSM maxspeed fallback",
    description:
      '"true" lets the nightly job ask Overpass for the OpenStreetMap maxspeed at approved sensors without a speed baseline, sending their locations. Any other value, and empty: off.',
    default: "",
  },
  OPENCONDITIONS_RAW_ZSTD_LEVEL: {
    title: "Raw archive compression level",
    description: "zstd level of the raw payload archive. Empty: 9.",
    default: "",
  },
  OPENCONDITIONS_RAW_HOT_HOURS: {
    title: "Raw archive: hours kept whole",
    description: "Hours every distinct raw payload is kept. Empty: 48.",
    default: "",
  },
  OPENCONDITIONS_RAW_THIN_DAYS_SITUATION: {
    title: "Raw archive: days thinned (situation feeds)",
    description: "Days situation feeds then keep one raw payload an hour. Empty: 14.",
    default: "",
  },
  OPENCONDITIONS_RAW_THIN_DAYS_OBSERVATION: {
    title: "Raw archive: days thinned (flow feeds)",
    description: "Days flow feeds then keep one raw payload an hour. Empty: 7.",
    default: "",
  },
  OPENCONDITIONS_ROLLUP_HOURLY_DAYS: {
    title: "Hourly rollups kept (days)",
    description: "Days hourly reading rollups are kept. Empty: 35.",
    default: "",
  },
  OPENCONDITIONS_ROLLUP_DAILY_DAYS: {
    title: "Daily rollups kept (days)",
    description: "Days daily reading rollups are kept. Empty: 400.",
    default: "",
  },
};

/**
 * The `service.json` configSchema.properties object (admin-panel fields): the
 * service's own fields ({@link SERVICE_FIELDS}), then a feed's credentials,
 * each a secret, and the instance settings (the fields of a group of
 * settings), each plain configuration with its `default`. OpenMapX resolves
 * every non-secret field into the container's environment (its default, else
 * the admin panel, else `SERVICE_<ID>_<KEY>` in its `.env`) and mounts every
 * secret as a file named by `<KEY>_FILE`; those are the only routes a
 * community service's environment has. `heavy` leaves out what only primary
 * ingest reads. Throws when a feed's credential takes
 * the name of a service field.
 */
export function configSchemaPropertiesFor(
  catalog: CredentialCatalog,
  { heavy = false } = {},
): Record<string, unknown> {
  const props: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(SERVICE_FIELDS)) {
    if (heavy && field.primaryOnly) continue;
    props[key] = {
      type: "string",
      title: field.title,
      description: field.description,
      ...(field.default === undefined ? {} : { default: field.default }),
      "x-openmapx-secret": field.secret === true,
    };
  }
  for (const { feed, vars } of keyedFeeds(catalog)) {
    for (const v of vars) {
      const { env, field } = v;
      if (SERVICE_FIELDS[env]) {
        throw new Error(
          `${ownerId(feed)} reads ${env}, a field of the service itself: rename the credential`,
        );
      }
      if (props[env]) continue;
      const setting = isSetting(catalog, v);
      props[env] = {
        type: "string",
        title: field?.title ?? `${feed.name} (${env})`,
        ...(field?.description ? { description: field.description } : {}),
        ...(setting ? { default: field?.default } : {}),
        "x-openmapx-secret": !setting,
        ...(field?.setup ? { "x-openmapx-setup": field.setup } : {}),
      };
    }
  }
  return props;
}

/**
 * `docs/feed-credentials.md`: one row per feed that needs a credential, shared
 * credentials included, then the settings the feeds read (a group of settings'
 * fields), each once, with its default, the name OpenMapX reads it under for
 * the service `serviceId`, and its readers.
 */
export function credentialsDocFor(catalog: CredentialCatalog, serviceId: string): string {
  const openmapxPrefix = `SERVICE_${serviceId.replaceAll("-", "_").toUpperCase()}_`;
  const header = [
    "---",
    "title: Feed credentials",
    "description: Look up a feed's provider account, its credential variables, licence and registration page.",
    "---",
    "",
    "# Feed credentials",
    "",
    "Find your [feed ID](feeds.md) in this table. A disabled feed stays off even after you supply its credentials. Check the provider's registration terms and the [rules for using the data](licensing.md).",
    "",
    "Each credential belongs to a provider account, such as `mobilithek`, which can serve several feeds. There are two ways to supply one. Choose one per account. An account supplied both ways serves no feed until you remove one.",
    "",
    "- **Enter it in the instance** with `instance credentials set <account>`. It takes effect in both ingest processes without a restart and works for feeds that arrive with a later importer release. See [Supply credentials](credentials.md).",
    "- **Provision it with the deployment.** Set each variable or point `<VARIABLE>_FILE` at a protected file, then restart ingest. With [Docker Compose](compose.md), mount the secrets only in the process that contacts the provider. On-demand feeds need them on primary ingest.",
    "",
    `With [OpenMapX](openmapx.md), look up the host variable under **Admin → System → Services → \`${serviceId}\` → Credentials**. Set it in the private host file and update the service. [Service settings](configuration.md#configuration-under-openmapx) use a different prefix from standalone variables.`,
    "",
    "> Generated by `pnpm gen:credentials`. Do not edit by hand.",
    "",
    "| Feed | ID | Account and fields | Variable | Licence | Registration |",
    "|---|---|---|---|---|---|",
  ];
  const rows: string[] = [];
  const settings = new Map<string, { v: CredentialVar; readers: string[] }>();
  for (const { feed, vars } of keyedFeeds(catalog)) {
    const credentials = vars.filter((v) => !isSetting(catalog, v));
    for (const v of vars.filter((s) => isSetting(catalog, s))) {
      const entry = settings.get(v.env) ?? { v, readers: [] };
      entry.readers.push(`\`${ownerId(feed)}\``);
      settings.set(v.env, entry);
    }
    if (credentials.length === 0) continue;
    const names = credentials.map((v) => `\`${v.env}\``).join(", ");
    const fields = new Map<string, string[]>();
    for (const { name } of credentials) {
      const at = name.lastIndexOf(".");
      const account = name.slice(0, at);
      fields.set(account, [...(fields.get(account) ?? []), `\`${name.slice(at + 1)}\``]);
    }
    const accounts = [...fields].map(([account, of]) => `\`${account}\`: ${of.join(", ")}`);
    const setup = credentials.find((v) => v.field?.setup)?.field?.setup;
    const how = setup?.url ? `[${setup.urlLabel ?? "portal"}](${setup.url})` : (setup?.notes ?? "");
    const name = feed.disabled ? `${feed.name} (disabled)` : feed.name;
    rows.push(
      `| ${name} | \`${ownerId(feed)}\` | ${accounts.join("; ")} | ${names} | ${feed.license} | ${how} |`,
    );
  }
  const settingRows =
    settings.size === 0
      ? []
      : [
          "",
          "## Settings",
          "",
          "These settings have defaults. See [logging in to an account](credentials.md#log-in-to-an-account) for feeds that need a login.",
          "",
          "| Env var | Under OpenMapX | Default | Read by | What |",
          "|---|---|---|---|---|",
          ...[...settings].map(([env, { v, readers }]) => {
            const others = (catalog.settingReaders?.[v.group ?? ""] ?? []).map((r) => `\`${r}\``);
            return `| \`${env}\` | \`${openmapxPrefix}${env}\` | ${v.field?.default ? `\`${v.field.default}\`` : "unset"} | ${[...readers, ...others].join(", ")} | ${v.field?.description ?? v.field?.title ?? ""} |`;
          }),
        ];
  return `${[...header, ...rows, ...settingRows].join("\n")}\n`;
}
