import {
  CLAIM_VERSION,
  type DeviceKeyStore,
  loadOrCreateDeviceKey,
  type SituationClaim,
  type StoredDeviceKey,
  signReport,
  toBase64Url,
} from "@openconditions/contrib-client";
import { load } from "js-yaml";
import {
  ACCEPTANCE_FEEDS,
  type Box,
  CROWD_REPORT_POINTS,
  ROAD_EVENTS,
  SITE_DOMAINS,
} from "./boxes.js";
import { reviewedConfiguration } from "./reviews.js";

export type Phase = "install" | "reinstall" | "removed";

export interface InstanceResponse {
  status: number;
  body: unknown;
}

export interface TileResponse {
  status: number;
}

/** A running OpenMapX instance, as the checks reach it. */
export interface Instance {
  /** A JSON read. */
  get(path: string): Promise<InstanceResponse>;
  /**
   * A vector tile read. Martin refuses a tile to a request that accepts only
   * JSON, so this asks for the tile's own type; only the status is kept.
   */
  getTile(path: string): Promise<TileResponse>;
  /** A read with the administrator's session. */
  adminGet(path: string): Promise<InstanceResponse>;
  post(path: string, body: unknown): Promise<InstanceResponse>;
  /** The text of the compose file of the active configuration generation. */
  composeFile: string;
  /** The current time in milliseconds since the epoch, on the clock `sleep` waits by. */
  now(): number;
  sleep(ms: number): Promise<void>;
}

export interface CheckResult {
  id: number;
  name: string;
  ok: boolean;
  detail?: string;
}

export function formatResult(result: CheckResult): string {
  const detail = result.detail ? `: ${result.detail}` : "";
  return `${result.ok ? "ok" : "not ok"} ${result.id} ${result.name}${detail}`;
}

/**
 * How long the checks of a run may keep retrying, counted from its start: the
 * first poll of a feed can take minutes after an install.
 */
export const DEADLINE_MS = 20 * 60_000;
/**
 * How long each retrying check may keep retrying from its own first attempt,
 * even past the deadline, so an earlier check that used the deadline up cannot
 * leave a later one a single attempt. Two of data-manager's two-minute
 * traffic-live cycles.
 */
export const CHECK_MIN_RETRY_MS = 4 * 60_000;
/**
 * No check retries past this, counted from the start of the run: the deadline
 * plus the minimum windows of two checks after one that used it up.
 */
export const RUN_LIMIT_MS = DEADLINE_MS + 2 * CHECK_MIN_RETRY_MS;
/** The pause before a failing check is tried again. */
export const RETRY_MS = 15_000;

const INTEGRATIONS = ["openconditions", "crowd-reports"] as const;
const RUNNING_SERVICES = ["openconditions-ingest", "openconditions-contributions-api"] as const;
const REGISTERED_SERVICES = ["openconditions-ingest-heavy", "openconditions-federation"] as const;
const EXTENSION_SERVICES = [...RUNNING_SERVICES, ...REGISTERED_SERVICES];
/** The networks the extension's grants add to a service's own. */
const GRANTED_NETWORKS = new Set(["openmapx-extensions", "openmapx-ext-postgis"]);
const COMMUNITY_NETWORK_PREFIX = "openmapx-community-";
const SEGMENT_FLOW_TILE = "/martin/segment_flow/6/36/18";

type Outcome = { ok: true; detail?: string } | { ok: false; detail: string };

interface Check {
  id: number;
  name: string;
  /** False when retrying cannot help or risks repeating a write. */
  retry?: boolean;
  run(): Promise<Outcome>;
}

const pass: Outcome = { ok: true };
const fail = (detail: string): Outcome => ({ ok: false, detail });
const outcomeOf = (problems: string[]): Outcome =>
  problems.length === 0 ? pass : fail(problems.join("; "));

/**
 * The configuration an instance needs for the checks: the feeds they read,
 * each approved by the review this release holds. An approval belongs to one
 * instance, so it is made for the `instanceId` the extension is installed with;
 * undefined where none is named. The `instance` command of the ingest service
 * previews and applies it: no setting of the extension approves a feed.
 */
export function installConfiguration(explicitId?: string, hostSettings = "") {
  // OpenMapX reads one line and keeps the first value of each key. Never
  // echo the other pairs: they may hold credentials. Its restore rehearsal
  // passes no settings and needs no publisher access.
  const instanceId =
    explicitId?.trim() ??
    hostSettings
      .split("\n", 1)[0]
      ?.split(/[ \t]+/)
      .find((pair) => pair.startsWith("instanceId="))
      ?.slice("instanceId=".length)
      .trim();
  return instanceId ? reviewedConfiguration(instanceId, ACCEPTANCE_FEEDS) : undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** The objects of a JSON array; anything else in it is left out. */
function records(value: unknown): Record<string, unknown>[] {
  const found: Record<string, unknown>[] = [];
  for (const entry of list(value)) {
    const object = record(entry);
    if (object) found.push(object);
  }
  return found;
}

function features(body: unknown): Record<string, unknown>[] {
  return records(record(body)?.features);
}

const ok2xx = (status: number) => status >= 200 && status < 300;
const bboxParam = (box: Box) => `${box.west},${box.south},${box.east},${box.north}`;
const boxQuery = (box: Box) =>
  `west=${box.west}&south=${box.south}&east=${box.east}&north=${box.north}`;
const eventsPath = (box: Box) => `/api/integrations/road-conditions/events?bbox=${bboxParam(box)}`;

function identifier(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value;
}

async function listedIntegrations(instance: Instance): Promise<Record<string, unknown>[] | string> {
  const res = await instance.get("/api/integrations");
  if (res.status !== 200) return `/api/integrations answered ${res.status}`;
  const entries = record(res.body)?.integrations;
  if (!Array.isArray(entries)) return "/api/integrations returned an invalid integration list";
  for (const entry of entries) {
    // Match OpenMapX component ids without bundling the SDK into this standalone check.
    const id = record(entry)?.id;
    if (typeof id !== "string" || id.length > 48 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id))
      return "/api/integrations returned an invalid integration id";
  }
  return entries;
}

function integrationsInstalled(instance: Instance): Check {
  return {
    id: 1,
    name: "integrations installed",
    async run() {
      const listed = await listedIntegrations(instance);
      if (typeof listed === "string") return fail(listed);
      const problems: string[] = [];
      for (const id of INTEGRATIONS) {
        const entry = listed.find((integration) => integration.id === id);
        if (!entry) problems.push(`${id} is not listed`);
        else if (entry.enabled !== true) problems.push(`${id} is not enabled`);
        else if (entry.isBuiltIn !== false) problems.push(`${id} is built in`);
        else if (id === "openconditions" && list(entry.dataSources).length === 0)
          problems.push("openconditions carries no runtime data source");
      }
      return outcomeOf(problems);
    },
  };
}

function servicesHealthy(instance: Instance): Check {
  return {
    id: 2,
    name: "services healthy",
    async run() {
      const res = await instance.adminGet("/api/admin/services");
      if (res.status !== 200) return fail(`/api/admin/services answered ${res.status}`);
      const services = records(record(res.body)?.services);
      // Without the operations agent every service reads `unknown`, which
      // says nothing about whether one is stopped.
      const observed = record(record(res.body)?.acquisition)?.state === "available";
      const problems: string[] = [];
      for (const id of RUNNING_SERVICES) {
        const service = services.find((entry) => entry.id === id);
        if (!service) problems.push(`${id} is not registered`);
        else if (service.status !== "running" || service.health !== "healthy")
          problems.push(`${id} is ${String(service.status)}, health ${String(service.health)}`);
      }
      for (const id of REGISTERED_SERVICES) {
        const service = services.find((entry) => entry.id === id);
        if (!service) problems.push(`${id} is not registered`);
        else if (
          service.status !== "not-running" &&
          (!observed || service.status === "running" || service.status === "unknown")
        )
          problems.push(`${id} is ${String(service.status)}`);
      }
      return outcomeOf(problems);
    },
  };
}

function roadEventsServed(instance: Instance): Check {
  return {
    id: 3,
    name: "road events served",
    async run() {
      const res = await instance.get(eventsPath(ROAD_EVENTS.box));
      if (res.status !== 200) return fail(`road-conditions events answered ${res.status}`);
      return features(res.body).length > 0 ? pass : fail("no road event in the Helsinki box");
    },
  };
}

function siteDomainsServed(instance: Instance): Check {
  // Prove each search once per phase. Caltrans signs expire after 15 minutes,
  // while a different domain can take up to 20 minutes to finish its first poll.
  const served = new Set<string>();
  return {
    id: 4,
    name: "site domains served",
    async run() {
      const res = await instance.get("/api/integrations/data-source");
      if (res.status !== 200) return fail(`/api/integrations/data-source answered ${res.status}`);
      const listed = new Set(list(record(res.body)?.sources).map((source) => record(source)?.id));
      const problems: string[] = [];
      for (const [domain, { box }] of Object.entries(SITE_DOMAINS)) {
        if (!listed.has(domain)) {
          problems.push(`${domain} is not listed`);
          continue;
        }
        if (served.has(domain)) continue;
        const search = await instance.get(
          `/api/integrations/data-source/${domain}/search?${boxQuery(box)}`,
        );
        const data = record(search.body)?.data;
        if (search.status !== 200) problems.push(`${domain} search answered ${search.status}`);
        else if (!Array.isArray(data) || data.length === 0)
          problems.push(`no record for ${domain}`);
        else served.add(domain);
      }
      return outcomeOf(problems);
    },
  };
}

function hazardsServed(instance: Instance): Check {
  const routes = [
    ["weather alerts", "/api/integrations/overlay-weather-alerts/events?lang=en"],
    [
      "earthquakes",
      "/api/integrations/overlay-earthquakes/earthquakes?timeRange=week&minMagnitude=2.5&lang=en",
    ],
  ] as const;
  return {
    id: 5,
    name: "hazards served",
    async run() {
      const problems: string[] = [];
      for (const [name, path] of routes) {
        const res = await instance.get(path);
        if (res.status !== 200) problems.push(`${name} answered ${res.status}`);
        else if (features(res.body).length === 0) problems.push(`no ${name}`);
      }
      return outcomeOf(problems);
    },
  };
}

/** The device identity of one run: kept in memory and never stored. */
function memoryKeyStore(): DeviceKeyStore {
  let stored: StoredDeviceKey | undefined;
  return {
    get: () => stored,
    set: (value) => {
      stored = value;
    },
  };
}

function crowdClaim(point: { lon: number; lat: number }): SituationClaim {
  return {
    v: CLAIM_VERSION,
    claimClass: "situation",
    kind: "incident",
    type: "obstruction",
    subtype: "object",
    geometry: { type: "Point", coordinates: [point.lon, point.lat] },
    fuzziness: "exact",
    severityLevel: 3,
    reportedAt: new Date().toISOString(),
    nonce: toBase64Url(globalThis.crypto.getRandomValues(new Uint8Array(18))),
  };
}

function crowdReportServed(instance: Instance, phase: "install" | "reinstall"): Check {
  const point = CROWD_REPORT_POINTS[phase];
  const around: Box = {
    west: point.lon - 0.002,
    south: point.lat - 0.002,
    east: point.lon + 0.002,
    north: point.lat + 0.002,
  };
  // A retry only looks for the report again: sending it twice would leave a
  // second crowd record on the instance.
  let reportId: string | null | undefined;
  return {
    id: 6,
    name: "crowd report served",
    get retry() {
      return reportId !== null;
    },
    async run() {
      const keys = await instance.get("/api/integrations/crowd-reports/issuer-keys");
      if (keys.status !== 200) return fail(`issuer keys answered ${keys.status}`);
      if (reportId === undefined) {
        const key = await loadOrCreateDeviceKey(memoryKeyStore());
        const enrolment = await instance.post("/api/integrations/crowd-reports/enroll", {
          pubJwk: key.publicJwk,
          proof: { keyId: key.keyId },
        });
        if (!ok2xx(enrolment.status)) return fail(`enrolment answered ${enrolment.status}`);
        const reportingGrant = record(enrolment.body)?.reportingGrant;
        if (reportingGrant == null) return fail("enrolment returned no reporting grant");
        const report = await signReport(crowdClaim(point), key);
        // Once dispatched the report may have landed, even if the relay failed
        // or we lost the reply. Only a known id permits further polling.
        reportId = null;
        const sent = await instance.post("/api/integrations/crowd-reports/reports", {
          report,
          reportingGrant,
        });
        if (!ok2xx(sent.status)) return fail(`report answered ${sent.status}`);
        const id = record(record(sent.body)?.record)?.id;
        reportId = typeof id === "string" && id.trim() ? id : null;
      }
      if (!reportId) return fail("report returned no record id");
      const res = await instance.get(eventsPath(around));
      if (res.status !== 200) return fail(`road-conditions events answered ${res.status}`);
      return features(res.body).some(
        (feature) => feature.id === reportId && record(feature.properties)?.origin === "crowd",
      )
        ? pass
        : fail("the report is not among the road events at its location");
    },
  };
}

function segmentFlowTile(instance: Instance): Check {
  return {
    id: 7,
    name: "segment flow tile",
    async run() {
      const res = await instance.getTile(SEGMENT_FLOW_TILE);
      return res.status === 200 || res.status === 204
        ? pass
        : fail(`${SEGMENT_FLOW_TILE} answered ${res.status}`);
    },
  };
}

const JOBS_PATH = "/api/admin/jobs?limit=200";

interface TrafficJob {
  id: string;
  status: string;
  /** The server's timestamp, in milliseconds. */
  createdAt: number;
}

/** Data-manager's traffic-live jobs, newest first by the server's timestamps. */
async function trafficLiveJobs(instance: Instance): Promise<TrafficJob[] | string> {
  const res = await instance.adminGet(JOBS_PATH);
  if (res.status !== 200) return `/api/admin/jobs answered ${res.status}`;
  const entries = record(res.body)?.jobs;
  if (!Array.isArray(entries)) return "/api/admin/jobs returned an invalid jobs list";
  const jobs: TrafficJob[] = [];
  for (const entry of entries) {
    const job = record(entry);
    if (!job || !identifier(job.source) || !identifier(job.type))
      return "/api/admin/jobs returned an invalid job";
    if (job.source !== "data-manager" || job.type !== "traffic-live") continue;
    const createdAt = typeof job.createdAt === "string" ? Date.parse(job.createdAt) : Number.NaN;
    if (!identifier(job.id) || !identifier(job.status) || !Number.isFinite(createdAt))
      return "/api/admin/jobs returned an invalid traffic-live job";
    jobs.push({ id: job.id, status: job.status, createdAt });
  }
  return jobs.sort((a, b) => b.createdAt - a.createdAt);
}

/**
 * Data-manager schedules live traffic only when a road-conditions feed reaches
 * it, every two minutes, and records each cycle as a job. A cycle that
 * succeeded after the newest one seen when the run began proves the feed is
 * wired now, not before a reinstall. Jobs are compared with each other by the
 * server's own timestamps, never with the runner's clock.
 */
function liveTrafficRan(instance: Instance, baseline: TrafficJob[] | string): Check {
  const prior = typeof baseline === "string" ? [] : baseline;
  const seen = new Set(prior.map((job) => job.id));
  const newest = prior[0]?.createdAt ?? Number.NEGATIVE_INFINITY;
  return {
    id: 8,
    name: "live traffic ran",
    retry: typeof baseline !== "string",
    async run() {
      if (typeof baseline === "string") return fail(`at the start of the run, ${baseline}`);
      const jobs = await trafficLiveJobs(instance);
      if (typeof jobs === "string") return fail(jobs);
      const ran = jobs.some(
        (job) => job.status === "succeeded" && !seen.has(job.id) && job.createdAt >= newest,
      );
      return ran
        ? pass
        : fail("no traffic-live job of data-manager succeeded after those seen at the start");
    },
  };
}

/** A compose `environment`, in either of its two forms. */
function environment(service: Record<string, unknown> | undefined): Map<string, string> {
  const env = service?.environment;
  if (Array.isArray(env)) {
    return new Map(
      env.map((entry) => {
        const text = String(entry);
        const at = text.indexOf("=");
        return at === -1 ? [text, ""] : [text.slice(0, at), text.slice(at + 1)];
      }),
    );
  }
  return new Map(Object.entries(record(env) ?? {}).map(([key, value]) => [key, String(value)]));
}

/** A compose `networks`, in either of its two forms. */
function networks(service: Record<string, unknown>): string[] {
  const value = service.networks;
  return Array.isArray(value) ? value.map(String) : Object.keys(record(value) ?? {});
}

function capabilityEndpointProblems(dataManager: Record<string, unknown> | undefined): string[] {
  const rendered = environment(dataManager).get("OPENMAPX_CAPABILITY_ENDPOINTS");
  if (rendered === undefined) return ["data-manager has no OPENMAPX_CAPABILITY_ENDPOINTS"];
  let endpoints: unknown;
  try {
    // Compose doubles a `$` to keep it literal.
    endpoints = JSON.parse(rendered.replaceAll("$$", "$"));
  } catch {
    return ["OPENMAPX_CAPABILITY_ENDPOINTS of data-manager is not JSON"];
  }
  const feed = records(record(endpoints)?.["road-conditions-feed"]);
  const ingest = feed.find((entry) => entry.serviceId === "openconditions-ingest");
  if (!ingest) return ["data-manager is not given openconditions-ingest as road-conditions feed"];
  return typeof ingest.tokenFile === "string"
    ? []
    : ["data-manager holds no token file for openconditions-ingest"];
}

const LOCAL_ENGINES = new Map([
  ["http://openmapx-overpass:80", "overpass"],
  ["http://openmapx-regol-server:8080", "regol-server"],
]);
const PUBLIC_OVERPASS = "https://overpass-api.de,https://overpass.kumi.systems";

/** Only local entries in the ordered grant authorize an engine bridge. */
function osmGrant(env: Map<string, string>, id: string, problems: string[]) {
  const marker = env.get("OPENMAPX_OSM_QUERY_ENGINE");
  const first = env.get("OVERPASS_URL");
  const list = env.get("OVERPASS_URLS") || first || "";
  // Hosts predating engine selection granted only the Overpass bridge.
  if (!marker && !env.get("OVERPASS_URLS"))
    return { list, networks: ["openmapx-ext-overpass"], legacy: true };
  const entries = list.split(",");
  const engines: string[] = [];
  for (const url of entries) {
    const engine = LOCAL_ENGINES.get(url);
    if (!engine) break;
    engines.push(engine);
  }
  const tail = entries.slice(engines.length);
  const validTail =
    tail.length === 0 || tail.join(",") === PUBLIC_OVERPASS || list === "http://127.0.0.1:1";
  if (
    !validTail ||
    new Set(engines).size !== engines.length ||
    first !== entries[0] ||
    marker !== (engines[0] ?? "none")
  )
    problems.push(`${id} has an invalid OSM query grant`);
  return { list, networks: engines.map((engine) => `openmapx-ext-${engine}`) };
}

function composeIsolation(instance: Instance): Check {
  return {
    id: 9,
    name: "compose isolation",
    // The compose file was read once, before the run.
    retry: false,
    async run() {
      let services: Record<string, Record<string, unknown>>;
      try {
        const parsed = record(record(load(instance.composeFile))?.services) ?? {};
        services = Object.fromEntries(
          Object.entries(parsed).flatMap(([id, value]) => {
            const service = record(value);
            return service ? [[id, service]] : [];
          }),
        );
      } catch (error) {
        return fail(`the compose file is not YAML: ${(error as Error).message}`);
      }
      const problems = capabilityEndpointProblems(services["data-manager"]);
      let ingestUrls: string | undefined;
      for (const id of EXTENSION_SERVICES) {
        const service = services[id];
        if (!service) {
          if ((RUNNING_SERVICES as readonly string[]).includes(id))
            problems.push(`${id} is not in the compose file`);
          continue;
        }
        const joined = networks(service);
        if (!joined.includes(`${COMMUNITY_NETWORK_PREFIX}${id}`))
          problems.push(`${id} is not on its own network`);
        const ingest = id === "openconditions-ingest" || id === "openconditions-ingest-heavy";
        const grant = ingest ? osmGrant(environment(service), id, problems) : undefined;
        if (grant) {
          if (ingestUrls !== undefined && ingestUrls !== grant.list)
            problems.push(`${id} has a different OSM query list from the other ingest worker`);
          ingestUrls = grant.list;
          for (const network of grant.networks)
            if (!grant.legacy && !joined.includes(network))
              problems.push(`${id} is missing ${network}`);
        }
        for (const network of joined) {
          if (grant?.networks.includes(network)) continue;
          if (network !== `${COMMUNITY_NETWORK_PREFIX}${id}` && !GRANTED_NETWORKS.has(network))
            problems.push(`${id} joins ${network}`);
        }
      }
      for (const [id, service] of Object.entries(services)) {
        if ((EXTENSION_SERVICES as readonly string[]).includes(id)) continue;
        for (const network of networks(service)) {
          if (network.startsWith(COMMUNITY_NETWORK_PREFIX)) problems.push(`${id} joins ${network}`);
        }
      }
      for (const id of ["api", "data-manager"]) {
        for (const key of environment(services[id]).keys()) {
          if (key.startsWith("OPENCONDITIONS_")) problems.push(`${id} is given ${key}`);
        }
      }
      return outcomeOf(problems);
    },
  };
}

function integrationsRemoved(instance: Instance): Check {
  return {
    id: 1,
    name: "integrations removed",
    async run() {
      const listed = await listedIntegrations(instance);
      if (typeof listed === "string") return fail(listed);
      const left = INTEGRATIONS.filter((id) => listed.some((entry) => entry.id === id));
      return left.length === 0 ? pass : fail(`still listed: ${left.join(", ")}`);
    },
  };
}

/**
 * The removal this phase follows drops the extension's data, so PostGIS no
 * longer has the provider function behind the tile and Martin answers 5xx.
 * After a removal that keeps the data the tile would still render. Martin's
 * own cache can answer from the reinstall for a few minutes; retries wait it out.
 */
function segmentFlowTileRemoved(instance: Instance): Check {
  return {
    id: 7,
    name: "segment flow tile removed",
    async run() {
      const res = await instance.getTile(SEGMENT_FLOW_TILE);
      return res.status >= 500 ? pass : fail(`${SEGMENT_FLOW_TILE} answered ${res.status}`);
    },
  };
}

async function attempt(check: Check): Promise<Outcome> {
  try {
    return await check.run();
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}

/**
 * Returns results in check order. A failing check is tried again until
 * the run's deadline, or until its own minimum window from its first attempt
 * ends if that is later, but never past the run's limit.
 */
export async function runChecks(instance: Instance, phase: Phase): Promise<CheckResult[]> {
  const start = instance.now();
  const deadline = start + DEADLINE_MS;
  const limit = start + RUN_LIMIT_MS;

  async function run(check: Check): Promise<CheckResult> {
    const until = Math.min(Math.max(deadline, instance.now() + CHECK_MIN_RETRY_MS), limit);
    const first = await attempt(check);
    let outcome = first;
    while (!outcome.ok && check.retry !== false && instance.now() + RETRY_MS <= until) {
      await instance.sleep(RETRY_MS);
      outcome = await attempt(check);
    }
    if (!outcome.ok && !first.ok && first.detail !== outcome.detail) {
      outcome = fail(`first attempt: ${first.detail}; last attempt: ${outcome.detail}`);
    }
    return { id: check.id, name: check.name, ...outcome };
  }

  if (phase === "removed") {
    return [await run(integrationsRemoved(instance)), await run(segmentFlowTileRemoved(instance))];
  }

  // A sign can expire while checks 1–3 retry. Start observing sites immediately.
  const sites = run(siteDomainsServed(instance));
  // Read before any check waits, so every later traffic-live cycle counts.
  let baseline: TrafficJob[] | string;
  try {
    baseline = await trafficLiveJobs(instance);
  } catch (error) {
    baseline = `the jobs could not be read: ${error instanceof Error ? error.message : String(error)}`;
  }
  return [
    await run(integrationsInstalled(instance)),
    await run(servicesHealthy(instance)),
    await run(roadEventsServed(instance)),
    await sites,
    await run(hazardsServed(instance)),
    await run(crowdReportServed(instance, phase)),
    await run(segmentFlowTile(instance)),
    await run(liveTrafficRan(instance, baseline)),
    await run(composeIsolation(instance)),
  ];
}
