import { describe, expect, it } from "vitest";
import {
  CHECK_MIN_RETRY_MS,
  DEADLINE_MS,
  type Instance,
  installConfiguration,
  RETRY_MS,
  RUN_LIMIT_MS,
  runChecks,
} from "../src/checks.js";

const START = Date.parse("2026-12-06T10:00:00Z");

const SITE_DOMAINS = [
  "fuel",
  "parking",
  "ev-charging",
  "webcam",
  "message-signs",
  "road-weather",
  "road-maintenance",
  "border-crossings",
];

interface FakeOptions {
  missingRecord?: boolean;
  staleCrowdReads?: number;
  emptyDomains?: readonly string[];
  unlistedDomain?: string;
  borderSearchStatus?: number;
  removed?: boolean;
  compose?: Record<string, unknown>;
  /**
   * Data-manager jobs. `createdAfterStartMs` is the server's timestamp relative
   * to the runner's start (default one minute later; a server clock behind the
   * runner gives negative values); `fromRead` is the jobs read it first appears
   * in (default 2: after the baseline read at the start).
   */
  trafficJobs?: {
    createdAfterStartMs?: number;
    fromRead?: number;
    type?: string;
    status?: string;
  }[];
  /** How long each read takes. */
  latencyMs?: number;
  /** The status of a tile read; by default 204 when installed and 502 after removal. */
  tileStatus?: number;
  registeredStatus?: string;
  acquisition?: { state: string; reason: string | null };
}

const featureCollection = (features: unknown[]) => ({ type: "FeatureCollection", features });

function installedCompose(): Record<string, unknown> {
  const community = (id: string, granted: string[]) => ({
    image: `ghcr.io/openconditions/${id}`,
    networks: Object.fromEntries(
      [`openmapx-community-${id}`, ...granted].map((network) => [network, { aliases: [id] }]),
    ),
    environment: { OPENCONDITIONS_INSTANCE_ID: "acceptance.example.org" },
  });
  const osm = {
    OPENMAPX_OSM_QUERY_ENGINE: "regol-server",
    OVERPASS_URLS: "http://openmapx-regol-server:8080,http://openmapx-overpass:80",
  };
  const endpoints = {
    "road-conditions-feed": [
      {
        serviceId: "openconditions-ingest",
        url: "http://openmapx-openconditions-ingest:4100",
        tokenFile: `/run/secrets/capability-${"a".repeat(32)}`,
      },
    ],
  };
  return {
    services: {
      api: {
        networks: { openmapx: {}, "openmapx-extensions": {} },
        environment: { DATABASE_URL_FILE: "/run/secrets/database-url" },
      },
      "data-manager": {
        networks: { openmapx: {}, "openmapx-extensions": {} },
        environment: { OPENMAPX_CAPABILITY_ENDPOINTS: JSON.stringify(endpoints) },
      },
      postgis: { networks: { openmapx: {}, "openmapx-ext-postgis": {} } },
      "openconditions-ingest": {
        ...community("openconditions-ingest", [
          "openmapx-extensions",
          "openmapx-ext-postgis",
          "openmapx-ext-regol-server",
          "openmapx-ext-overpass",
        ]),
        environment: osm,
      },
      "openconditions-contributions-api": community("openconditions-contributions-api", [
        "openmapx-extensions",
        "openmapx-ext-postgis",
      ]),
      "openconditions-ingest-heavy": {
        ...community("openconditions-ingest-heavy", [
          "openmapx-ext-postgis",
          "openmapx-ext-regol-server",
          "openmapx-ext-overpass",
        ]),
        environment: osm,
      },
      "openconditions-federation": community("openconditions-federation", ["openmapx-ext-postgis"]),
    },
  };
}

type FakeInstance = Instance & { posted: unknown[]; sleeps: number; tileReads: string[] };

function fakeInstance(options: FakeOptions = {}): FakeInstance {
  const posted: unknown[] = [];
  let reported = false;
  let crowdReads = 0;
  let clock = START;
  let jobReads = 0;
  const trafficJobs = (options.trafficJobs ?? [{}]).map((job, index) => ({
    fromRead: job.fromRead ?? 2,
    job: {
      source: "data-manager",
      id: `job-${index}`,
      type: job.type ?? "traffic-live",
      status: job.status ?? "succeeded",
      createdAt: new Date(START + (job.createdAfterStartMs ?? 60_000)).toISOString(),
    },
  }));
  const reply = (status: number, body: unknown) => {
    clock += options.latencyMs ?? 0;
    return Promise.resolve({ status, body });
  };
  const integrations = options.removed
    ? [{ id: "road-conditions", enabled: true, isBuiltIn: true }]
    : [
        { id: "road-conditions", enabled: true, isBuiltIn: true },
        {
          id: "openconditions",
          enabled: true,
          isBuiltIn: false,
          dataSources: [{ sourceId: "fi-digitraffic-events" }],
        },
        { id: "crowd-reports", enabled: true, isBuiltIn: false },
      ];
  const instance: FakeInstance = {
    posted,
    sleeps: 0,
    tileReads: [],
    composeFile: JSON.stringify(options.compose ?? installedCompose()),
    now: () => clock,
    sleep: (ms) => {
      instance.sleeps += 1;
      clock += ms;
      return Promise.resolve();
    },
    get(path) {
      const url = new URL(path, "https://omx.test");
      if (url.pathname === "/api/integrations") return reply(200, { integrations });
      // Martin refuses a tile to a JSON read, before it looks for the source.
      if (url.pathname.startsWith("/martin/")) return reply(406, "");
      if (options.removed) return reply(404, { error: "Not found" });
      if (url.pathname === "/api/integrations/road-conditions/events") {
        if (!url.searchParams.get("bbox")) return reply(400, { error: "bbox required" });
        const feed = { type: "Feature", id: "fi-1", properties: { origin: "feed" } };
        const crowd = { type: "Feature", id: "crowd-1", properties: { origin: "crowd" } };
        if (reported && crowdReads++ < (options.staleCrowdReads ?? 0)) {
          return reply(
            200,
            featureCollection([
              { ...crowd, id: "old" },
              { ...crowd, properties: { origin: "feed" } },
            ]),
          );
        }
        return reply(200, featureCollection(reported ? [feed, crowd] : [feed]));
      }
      if (url.pathname === "/api/integrations/data-source") {
        return reply(200, {
          sources: SITE_DOMAINS.filter((id) => id !== options.unlistedDomain).map((id) => ({
            id,
            name: id,
          })),
        });
      }
      const search = /^\/api\/integrations\/data-source\/([a-z-]+)\/search$/.exec(url.pathname);
      if (search?.[1]) {
        for (const side of ["west", "south", "east", "north"]) {
          if (!url.searchParams.has(side)) return reply(400, { error: "Invalid bbox coordinates" });
        }
        if (search[1] === "border-crossings" && options.borderSearchStatus)
          return reply(options.borderSearchStatus, { data: [] });
        const empty = options.emptyDomains?.includes(search[1]);
        return reply(200, { data: empty ? [] : [{ id: `${search[1]}-1` }] });
      }
      if (url.pathname === "/api/integrations/overlay-weather-alerts/events") {
        return reply(200, featureCollection([{ type: "Feature" }]));
      }
      if (url.pathname === "/api/integrations/overlay-earthquakes/earthquakes") {
        if (!url.searchParams.get("timeRange")) return reply(400, { error: "Invalid timeRange" });
        return reply(200, featureCollection([{ type: "Feature" }]));
      }
      if (url.pathname === "/api/integrations/crowd-reports/issuer-keys") {
        return reply(200, { keys: [] });
      }
      return reply(404, { error: "Not found" });
    },
    getTile(path) {
      instance.tileReads.push(path);
      if (path !== "/martin/segment_flow/6/36/18") return reply(404, undefined);
      return reply(options.tileStatus ?? (options.removed ? 502 : 204), undefined);
    },
    adminGet(path) {
      const url = new URL(path, "https://omx.test");
      if (url.pathname === "/api/admin/services") {
        const service = (id: string, status: string, health: string) => ({ id, status, health });
        const registered = options.registeredStatus ?? "not-running";
        return reply(200, {
          acquisition: options.acquisition ?? { state: "available", reason: null },
          services: options.removed
            ? [service("api", "running", "healthy")]
            : [
                service("api", "running", "healthy"),
                service("openconditions-ingest", "running", "healthy"),
                service("openconditions-contributions-api", "running", "healthy"),
                service("openconditions-ingest-heavy", registered, "unknown"),
                service("openconditions-federation", registered, "unknown"),
              ],
        });
      }
      if (url.pathname === "/api/admin/jobs") {
        if (url.searchParams.get("limit") !== "200") return reply(400, { error: "limit" });
        jobReads += 1;
        const jobs = trafficJobs
          .filter((entry) => entry.fromRead <= jobReads)
          .map((entry) => entry.job)
          .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
        return reply(200, { jobs, total: jobs.length });
      }
      return reply(404, { error: "Not found" });
    },
    post(path, body) {
      posted.push(body);
      if (options.removed) return reply(404, { error: "Not found" });
      if (path === "/api/integrations/crowd-reports/enroll") {
        return reply(200, { reportingGrant: { grant: "acceptance" } });
      }
      if (path === "/api/integrations/crowd-reports/reports") {
        const { report, reportingGrant } = body as {
          report?: { signature?: string };
          reportingGrant?: unknown;
        };
        if (!report?.signature || reportingGrant === undefined)
          return reply(400, { error: "unsigned" });
        reported = true;
        if (options.missingRecord) return reply(200, {});
        return reply(201, { record: { class: "situation", id: "crowd-1" }, evidenceState: null });
      }
      return reply(404, { error: "Not found" });
    },
  };
  return instance;
}

const resultOf = async (id: number, options: FakeOptions, phase: "install" | "reinstall") =>
  (await runChecks(fakeInstance(options), phase)).find((r) => r.id === id);

describe("runChecks", () => {
  it("requires a real border record, a listed source and a successful search", async () => {
    for (const [options, detail] of [
      [{ emptyDomains: ["border-crossings"] }, "no record for border-crossings"],
      [{ unlistedDomain: "border-crossings" }, "border-crossings is not listed"],
      [{ borderSearchStatus: 503 }, "border-crossings search answered 503"],
    ] as const) {
      expect(await resultOf(4, options, "install")).toMatchObject({ ok: false, detail });
    }
  });

  it.each(["/webcam/search", "/road-conditions/events"])(
    "counts a sign served before expiry while waiting for %s",
    async (slowPath) => {
      const instance = fakeInstance();
      const get = instance.get;
      instance.get = (path) => {
        const elapsed = instance.now() - START;
        if (
          (path.includes("/message-signs/search") &&
            (elapsed < 60_000 || elapsed >= 15 * 60_000)) ||
          (path.includes(slowPath) && elapsed < 16 * 60_000)
        ) {
          return Promise.resolve({ status: 200, body: { data: [] } });
        }
        return get(path);
      };
      const results = await runChecks(instance, "install");
      expect(instance.now() - START).toBeGreaterThanOrEqual(16 * 60_000);
      expect(results.slice(0, 4)).toMatchObject([1, 2, 3, 4].map((id) => ({ id, ok: true })));
    },
  );

  it("reports the initial HTTP failure as well as a persistent empty sign search", async () => {
    const instance = fakeInstance({ emptyDomains: ["message-signs"] });
    const get = instance.get;
    instance.get = (path) =>
      path.includes("/message-signs/search") && instance.now() === START
        ? Promise.resolve({ status: 503, body: {} })
        : get(path);
    const results = await runChecks(instance, "reinstall");
    expect(results.find((r) => r.id === 4)).toMatchObject({
      ok: false,
      detail:
        "first attempt: message-signs search answered 503; last attempt: no record for message-signs",
    });
  });

  it("fails the run when one domain returns no record", async () => {
    const results = await runChecks(fakeInstance({ emptyDomains: ["parking"] }), "install");
    expect(results.find((r) => r.id === 4)).toMatchObject({
      ok: false,
      detail: expect.stringContaining("parking"),
    });
  });

  it("passes on an instance that serves every domain", async () => {
    const results = await runChecks(fakeInstance(), "install");
    expect(results.filter((r) => !r.ok)).toEqual([]);
    expect(results.map((r) => r.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it("rejects a successful submission without a record id without posting twice", async () => {
    const instance = fakeInstance({ missingRecord: true });
    expect((await runChecks(instance, "reinstall")).find((r) => r.id === 6)?.ok).toBe(false);
    expect(instance.posted).toHaveLength(2);
  });

  it.each(["lost reply", "relay error"])(
    "does not resend an accepted report after a %s",
    async (failure) => {
      const instance = fakeInstance();
      const post = instance.post;
      instance.post = async (path, body) => {
        const result = await post(path, body);
        if (!path.endsWith("/reports")) return result;
        if (failure === "lost reply") throw new Error("reply lost");
        return { status: 502, body: {} };
      };
      expect((await runChecks(instance, "install")).find((r) => r.id === 6)).toMatchObject({
        ok: false,
        detail: failure === "lost reply" ? "reply lost" : "report answered 502",
      });
      expect(instance.posted).toHaveLength(2);
      expect(instance.sleeps).toBe(0);
    },
  );

  it("rejects a retained crowd feature and a matching feed id on reinstall", async () => {
    expect((await resultOf(6, { staleCrowdReads: Infinity }, "reinstall"))?.ok).toBe(false);
  });

  it("retries reads for the submitted id and separates the two phase locations", async () => {
    const install = fakeInstance();
    const reinstall = fakeInstance({ staleCrowdReads: 1 });
    await runChecks(install, "install");
    expect((await runChecks(reinstall, "reinstall")).find((r) => r.id === 6)?.ok).toBe(true);
    expect(reinstall.sleeps).toBeGreaterThan(install.sleeps);
    expect(reinstall.posted).toHaveLength(2);
    const geometry = (instance: FakeInstance) =>
      (instance.posted[1] as { report: { claim: { geometry: unknown } } }).report.claim.geometry;
    expect(geometry(reinstall)).not.toEqual(geometry(install));
  });

  it("enrols, then sends one signed report", async () => {
    const instance = fakeInstance();
    await runChecks(instance, "install");
    expect(instance.posted).toEqual([
      {
        pubJwk: expect.objectContaining({ kty: "EC", crv: "P-256" }),
        proof: { keyId: expect.any(String) },
      },
      {
        report: expect.objectContaining({ alg: "ES256", signature: expect.any(String) }),
        reportingGrant: { grant: "acceptance" },
      },
    ]);
  });

  it("expects the integrations and the tile to be gone after removal", async () => {
    expect(await runChecks(fakeInstance({ removed: true }), "removed")).toMatchObject([
      { id: 1, ok: true },
      { id: 7, ok: true },
    ]);
    expect(await runChecks(fakeInstance({ tileStatus: 502 }), "removed")).toMatchObject([
      { id: 1, ok: false, detail: expect.stringContaining("still listed") },
      { id: 7, ok: true },
    ]);
  });

  it.each([
    "broken JSON",
    {},
    { integrations: {} },
    { integrations: [{ id: "other" }, null] },
    { integrations: [{ id: " " }] },
    { integrations: [{ id: "bad id" }] },
    { integrations: [{ id: "a".repeat(49) }] },
    { integrations: [{ id: 7 }] },
  ])("requires a readable list to prove removal (%j)", async (body) => {
    const instance = fakeInstance({ removed: true });
    instance.get = async () => ({ status: 200, body });
    expect(await runChecks(instance, "removed")).toMatchObject([
      { id: 1, ok: false },
      { id: 7, ok: true },
    ]);
  });

  it("accepts an explicitly empty list after removal", async () => {
    const instance = fakeInstance({ removed: true });
    instance.get = async () => ({ status: 200, body: { integrations: [] } });
    expect(await runChecks(instance, "removed")).toMatchObject([
      { id: 1, ok: true },
      { id: 7, ok: true },
    ]);
  });

  it.each([
    "broken JSON",
    {},
    { jobs: {} },
    { jobs: [null] },
    { jobs: [{}] },
    ...[{ id: " " }, { createdAt: "invalid" }, { status: null }].map((invalid) => ({
      jobs: [
        {
          source: "data-manager",
          type: "traffic-live",
          id: "job-0",
          createdAt: new Date(START).toISOString(),
          status: "succeeded",
          ...invalid,
        },
      ],
    })),
  ])("rejects an unreadable baseline even if an old success appears later (%j)", async (body) => {
    const instance = fakeInstance({ trafficJobs: [{ fromRead: 1 }] });
    const read = instance.adminGet;
    let reads = 0;
    instance.adminGet = async (path) =>
      path.startsWith("/api/admin/jobs") && ++reads === 1 ? { status: 200, body } : read(path);
    expect((await runChecks(instance, "install")).find((r) => r.id === 8)).toMatchObject({
      ok: false,
    });
    expect(reads).toBe(1);
    expect(instance.sleeps).toBe(0);
  });

  it("does not wait on a failed jobs baseline", async () => {
    const instance = fakeInstance();
    const read = instance.adminGet;
    instance.adminGet = async (path) => {
      if (path.startsWith("/api/admin/jobs")) throw new Error("offline");
      return read(path);
    };
    expect((await runChecks(instance, "install")).find((r) => r.id === 8)).toMatchObject({
      ok: false,
      detail: expect.stringContaining("offline"),
    });
    expect(instance.sleeps).toBe(0);
  });

  it("retries a transient jobs failure after the baseline", async () => {
    const instance = fakeInstance();
    const read = instance.adminGet;
    let reads = 0;
    instance.adminGet = async (path) =>
      path.startsWith("/api/admin/jobs") && ++reads === 2 ? { status: 503, body: {} } : read(path);
    expect((await runChecks(instance, "install")).find((r) => r.id === 8)).toMatchObject({
      ok: true,
    });
    expect(reads).toBe(3);
  });

  it("excludes every baseline job tied at the newest time but accepts a new id at that time", async () => {
    const trafficJobs = [{ fromRead: 1, status: "failed" }, { fromRead: 1 }];
    expect(await resultOf(8, { trafficJobs }, "reinstall")).toMatchObject({ ok: false });
    expect(await resultOf(8, { trafficJobs: [...trafficJobs, {}] }, "reinstall")).toMatchObject({
      ok: true,
    });
  });

  it("fails when data-manager never ran live traffic", async () => {
    expect(await resultOf(8, { trafficJobs: [] }, "install")).toMatchObject({ ok: false });
  });

  it("fails when the only live traffic run is the one seen at the start", async () => {
    const trafficJobs = [{ fromRead: 1, createdAfterStartMs: -60_000 }];
    expect(await resultOf(8, { trafficJobs }, "reinstall")).toMatchObject({ ok: false });
  });

  it("fails when the live traffic runs after the baseline did not succeed", async () => {
    const trafficJobs = [
      { fromRead: 1, createdAfterStartMs: -60_000 },
      { createdAfterStartMs: 60_000, status: "failed" },
      { createdAfterStartMs: 90_000, type: "transit-sync" },
    ];
    expect(await resultOf(8, { trafficJobs }, "reinstall")).toMatchObject({ ok: false });
  });

  it("passes on a succeeded live traffic run when none was seen at the start", async () => {
    expect(await resultOf(8, {}, "install")).toEqual({
      id: 8,
      name: "live traffic ran",
      ok: true,
    });
  });

  it("passes on a newer succeeded run while the server's clock lags the runner's", async () => {
    const trafficJobs = [
      { fromRead: 1, createdAfterStartMs: -600_000 },
      { createdAfterStartMs: -300_000 },
    ];
    expect(await resultOf(8, { trafficJobs }, "reinstall")).toMatchObject({ ok: true });
  });

  it.each(["", "https://overpass-api.de,https://overpass.kumi.systems"])(
    "refuses missing or public interpreter grants on a managed host (%s)",
    async (urls) => {
      const compose = installedCompose();
      const services = compose.services as Record<string, { environment: Record<string, string> }>;
      for (const id of ["openconditions-ingest", "openconditions-ingest-heavy"]) {
        services[id]!.environment.OVERPASS_URLS = urls;
        services[id]!.environment.OPENMAPX_OSM_QUERY_ENGINE = "none";
      }
      expect(await resultOf(9, { compose }, "reinstall")).toMatchObject({
        ok: false,
        detail: expect.stringContaining("invalid OSM query grant"),
      });
    },
  );

  it("fails when a built-in service joins a community network", async () => {
    const compose = installedCompose();
    const services = compose.services as Record<string, { networks: Record<string, unknown> }>;
    services.api.networks["openmapx-community-openconditions-ingest"] = {};
    expect(await resultOf(9, { compose }, "reinstall")).toMatchObject({
      ok: false,
      detail: expect.stringContaining("api"),
    });
  });

  it("does not wait for a compose file that cannot change", async () => {
    const compose = installedCompose();
    delete (compose.services as Record<string, unknown>)["data-manager"];
    const instance = fakeInstance({ compose });
    const results = await runChecks(instance, "install");
    expect(results.find((r) => r.id === 9)).toMatchObject({ ok: false });
    expect(instance.sleeps).toBe(0);
  });

  it("does not count services as stopped when their state is unknown", async () => {
    const unknown = {
      registeredStatus: "unknown",
      acquisition: { state: "unavailable", reason: "ops_unavailable" },
    };
    expect(await resultOf(2, unknown, "install")).toMatchObject({ ok: false });
    expect(await resultOf(2, { registeredStatus: "unknown" }, "install")).toMatchObject({
      ok: false,
    });
    expect(await resultOf(2, { registeredStatus: "exited" }, "install")).toMatchObject({
      ok: true,
    });
  });

  it("stops retrying at the deadline, however long the reads take", async () => {
    const instance = fakeInstance({ emptyDomains: ["parking"], latencyMs: 10_000 });
    await runChecks(instance, "install");
    expect(instance.now() - START).toBeLessThan(DEADLINE_MS + 5 * 60_000);
  });

  it("reads the segment flow tile as a tile after install and after removal", async () => {
    const installed = fakeInstance();
    expect((await runChecks(installed, "install")).find((r) => r.id === 7)).toMatchObject({
      ok: true,
    });
    expect(installed.tileReads).toEqual(["/martin/segment_flow/6/36/18"]);

    const removed = fakeInstance({ removed: true });
    expect((await runChecks(removed, "removed")).find((r) => r.id === 7)).toMatchObject({
      ok: true,
    });
    expect(removed.tileReads).toEqual(["/martin/segment_flow/6/36/18"]);
  });

  it("still fails the removed phase when the tile renders", async () => {
    const results = await runChecks(fakeInstance({ removed: true, tileStatus: 204 }), "removed");
    expect(results.find((r) => r.id === 7)).toMatchObject({
      ok: false,
      detail: expect.stringContaining("204"),
    });
  });

  it("gives live traffic its own retries after an earlier check used up the deadline", async () => {
    const results = await runChecks(
      fakeInstance({ emptyDomains: ["parking"], trafficJobs: [{ fromRead: 3 }] }),
      "install",
    );
    expect(results.find((r) => r.id === 4)).toMatchObject({ ok: false });
    expect(results.find((r) => r.id === 8)).toMatchObject({ ok: true });
  });

  it("gives live traffic its own retries after two earlier checks kept failing", async () => {
    const instance = fakeInstance({
      emptyDomains: ["parking"],
      tileStatus: 406,
      trafficJobs: [{ fromRead: 3 }],
    });
    const results = await runChecks(instance, "install");
    expect(results.find((r) => r.id === 7)).toMatchObject({ ok: false });
    expect(results.find((r) => r.id === 8)).toMatchObject({ ok: true });
  });

  it("gives every retrying check at least its own minimum window", async () => {
    const instance = fakeInstance({ emptyDomains: ["parking"], tileStatus: 406 });
    const tileReadsAt: number[] = [];
    const getTile = instance.getTile.bind(instance);
    instance.getTile = (path) => {
      tileReadsAt.push(instance.now());
      return getTile(path);
    };
    await runChecks(instance, "install");
    const first = tileReadsAt[0] ?? Number.NaN;
    const last = tileReadsAt.at(-1) ?? Number.NaN;
    expect(first - START).toBeGreaterThanOrEqual(DEADLINE_MS);
    expect(last - first).toBeGreaterThanOrEqual(CHECK_MIN_RETRY_MS - RETRY_MS);
  });

  it("keeps the whole run within its limit when every check keeps failing", async () => {
    const instance = fakeInstance({
      removed: true,
      compose: {},
      trafficJobs: [],
      latencyMs: 10_000,
    });
    const results = await runChecks(instance, "install");
    expect(results.every((r) => !r.ok)).toBe(true);
    expect(instance.now() - START).toBeLessThanOrEqual(RUN_LIMIT_MS + 60_000);
  });
});

describe("installConfiguration", () => {
  it("uses the same instance as the host's install smoke test", () => {
    const settings = "key=private\tinstanceId=smoke.example.org  instanceId=other.example.org";
    expect(installConfiguration(undefined, settings)).toEqual(
      installConfiguration("smoke.example.org"),
    );
    expect(installConfiguration("explicit.example.org", settings)).toEqual(
      installConfiguration("explicit.example.org"),
    );
  });

  it("offers no approvals without an instance, including during a restore rehearsal", () => {
    expect(installConfiguration()).toBeUndefined();
    expect(
      installConfiguration(undefined, "key=private\ninstanceId=ignored.example.org"),
    ).toBeUndefined();
    expect(
      installConfiguration(undefined, "instanceId= instanceId=ignored.example.org"),
    ).toBeUndefined();
  });

  it("asks for the feeds its boxes need", () => {
    const configuration = installConfiguration("maps.example.org");
    expect(Object.keys(configuration?.feeds ?? {})).toEqual([
      "fi-digitraffic-events",
      "fi-digitraffic-cameras",
      "fi-digitraffic-weather",
      "fi-digitraffic-maintenance",
      "fi-digitraffic-charging",
      "fr-prixcarburants-fuel",
      "ca-cbsa-waits",
      "ch-bs-basel-parking",
      "us-ca-caltrans-d04-signs",
      "eu-meteoalarm-alerts",
      "us-nws-alerts",
      "usgs-quakes",
    ]);
    for (const { review } of Object.values(configuration?.feeds ?? {})) {
      expect(review).toMatch(/^r1\.0\.[0-9a-f]{20}$/);
    }
    // An approval is one instance's own.
    expect(installConfiguration("other.example.org")?.feeds).not.toEqual(configuration?.feeds);
  });
});
