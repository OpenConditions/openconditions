import { describe, expect, it } from "vitest";
import { type Instance, installSettings, runChecks } from "../src/checks.js";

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
  emptyDomains?: string[];
  removed?: boolean;
  dataManagerLog?: string;
  compose?: Record<string, unknown>;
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
      "openconditions-ingest": community("openconditions-ingest", [
        "openmapx-extensions",
        "openmapx-ext-postgis",
        "openmapx-ext-overpass",
      ]),
      "openconditions-contributions-api": community("openconditions-contributions-api", [
        "openmapx-extensions",
        "openmapx-ext-postgis",
      ]),
      "openconditions-ingest-heavy": community("openconditions-ingest-heavy", [
        "openmapx-ext-postgis",
        "openmapx-ext-overpass",
      ]),
      "openconditions-federation": community("openconditions-federation", ["openmapx-ext-postgis"]),
    },
  };
}

function fakeInstance(options: FakeOptions = {}): Instance & { posted: unknown[] } {
  const posted: unknown[] = [];
  let reported = false;
  const reply = (status: number, body: unknown) => Promise.resolve({ status, body });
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
  return {
    posted,
    composeFile: JSON.stringify(options.compose ?? installedCompose()),
    sleep: () => Promise.resolve(),
    get(path) {
      const url = new URL(path, "https://omx.test");
      if (url.pathname === "/api/integrations") return reply(200, { integrations });
      if (url.pathname === "/martin/segment_flow/6/36/18")
        return reply(options.removed ? 502 : 204, "");
      if (options.removed) return reply(404, { error: "Not found" });
      if (url.pathname === "/api/integrations/road-conditions/events") {
        if (!url.searchParams.get("bbox")) return reply(400, { error: "bbox required" });
        const feed = { type: "Feature", id: "fi-1", properties: { origin: "feed" } };
        const crowd = { type: "Feature", id: "crowd-1", properties: { origin: "crowd" } };
        return reply(200, featureCollection(reported ? [feed, crowd] : [feed]));
      }
      if (url.pathname === "/api/integrations/data-source") {
        return reply(200, { sources: SITE_DOMAINS.map((id) => ({ id, name: id })) });
      }
      const search = /^\/api\/integrations\/data-source\/([a-z-]+)\/search$/.exec(url.pathname);
      if (search?.[1]) {
        for (const side of ["west", "south", "east", "north"]) {
          if (!url.searchParams.has(side)) return reply(400, { error: "Invalid bbox coordinates" });
        }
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
    adminGet(path) {
      const url = new URL(path, "https://omx.test");
      if (url.pathname === "/api/admin/services") {
        const service = (id: string, status: string, health: string) => ({ id, status, health });
        return reply(200, {
          services: options.removed
            ? [service("api", "running", "healthy")]
            : [
                service("api", "running", "healthy"),
                service("openconditions-ingest", "running", "healthy"),
                service("openconditions-contributions-api", "running", "healthy"),
                service("openconditions-ingest-heavy", "not-running", "unknown"),
                service("openconditions-federation", "not-running", "unknown"),
              ],
        });
      }
      if (url.pathname === "/api/admin/services/data-manager/logs") {
        return reply(200, options.dataManagerLog ?? "traffic-live: scheduled\n");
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
        return reply(201, { record: { class: "situation", id: "crowd-1" }, evidenceState: null });
      }
      return reply(404, { error: "Not found" });
    },
  };
}

describe("runChecks", () => {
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
    expect((await runChecks(fakeInstance({ removed: true }), "removed")).every((r) => r.ok)).toBe(
      true,
    );
    expect((await runChecks(fakeInstance(), "removed")).some((r) => !r.ok)).toBe(true);
  });

  it("fails while data-manager reports no road-conditions feed", async () => {
    const log = "traffic-live: disabled (no road-conditions feed service installed)\n";
    const results = await runChecks(fakeInstance({ dataManagerLog: log }), "install");
    expect(results.find((r) => r.id === 8)).toMatchObject({ ok: false });
  });

  it("fails when a built-in service joins a community network", async () => {
    const compose = installedCompose();
    const services = compose.services as Record<string, { networks: Record<string, unknown> }>;
    services.api.networks["openmapx-community-openconditions-ingest"] = {};
    const results = await runChecks(fakeInstance({ compose }), "reinstall");
    expect(results.find((r) => r.id === 9)).toMatchObject({
      ok: false,
      detail: expect.stringContaining("api"),
    });
  });
});

describe("installSettings", () => {
  it("asks for the feeds its boxes need", () => {
    expect(installSettings()).toEqual([
      "ingestFeeds=fi-digitraffic-events,fi-digitraffic-cameras,fi-digitraffic-weather,fi-digitraffic-maintenance,fi-digitraffic-charging,fr-prixcarburants-fuel,pl-granica-waits,ch-bs-basel-parking,us-ca-caltrans-d04-signs,eu-meteoalarm-alerts,us-nws-alerts,usgs-quakes",
    ]);
  });
});
