import { readFileSync, writeFileSync } from "node:fs";
import { productionRegistry } from "@openconditions/model-registry";
import Fastify from "fastify";
import type postgres from "postgres";
import { describe, expect, it } from "vitest";
import { API_ROUTES, openApiDocument, PUBLISH_ROUTES } from "../api/openapi.js";
import { registerApiRoutes } from "../api/routes.js";
import { FeedStatusStore } from "../feed-status.js";
import { registerPublishRoutes } from "../publish-routes.js";
import { REPO_CATALOG } from "./helpers/catalog.js";

const CHECKED_IN = new URL("../../openapi.json", import.meta.url);

type Operation = {
  summary: string;
  parameters: { name: string; required: boolean; schema: unknown; description?: string }[];
  security: Record<string, string[]>[];
  responses: Record<string, { content?: Record<string, unknown> }>;
};

function operations() {
  const doc = openApiDocument();
  const lookup = (path: string) => (doc.paths[path] as { get: Operation } | undefined)?.get;
  const op = (path: string) => lookup(path)!;
  return {
    doc,
    op,
    names: (path: string) => lookup(path)?.parameters.map((p) => p.name),
    required: (path: string) =>
      op(path)
        .parameters.filter((p) => p.required)
        .map((p) => p.name),
    summary: (path: string) => op(path).summary,
    responses: (path: string) => op(path).responses,
  };
}

describe("the OpenAPI document", () => {
  it("matches the checked-in copy (UPDATE_OPENAPI=1 rewrites it, never under CI)", () => {
    const generated = `${JSON.stringify(openApiDocument(), null, 2)}\n`;
    if (process.env["UPDATE_OPENAPI"] === "1") {
      if (process.env["CI"]) throw new Error("UPDATE_OPENAPI is refused under CI");
      writeFileSync(CHECKED_IN, generated);
    }
    expect(JSON.parse(generated)).toEqual(JSON.parse(readFileSync(CHECKED_IN, "utf8")));
  });

  it("documents exactly the routes the record API registers", async () => {
    const app = Fastify();
    registerApiRoutes(app, {} as postgres.Sql, { registry: productionRegistry() });
    await app.ready();
    expect(app.hasRoute({ method: "POST", url: "/traff.xml" })).toBe(true);
    expect(openApiDocument().paths["/traff.xml"]).toMatchObject({
      post: {
        security: [{}],
        requestBody: { required: true, content: { "application/xml": {} } },
        responses: { 200: { content: { "application/xml": {} } }, 413: {}, 415: {} },
      },
    });
    expect(app.hasRoute({ method: "POST", url: "/traff/comaps.xml" })).toBe(true);
    expect(openApiDocument().paths["/traff/comaps.xml"]).toMatchObject({
      post: { operationId: "comapsTraffSubscription", security: [{}] },
    });
    expect(operations().required("/traff/comaps.xml")).toEqual(["bbox"]);
    expect(operations().names("/traff/comaps.xml")).toEqual(["bbox", "min_road_class"]);
    for (const route of API_ROUTES) {
      const url = route.path.replace("{path}", "*").replace(/\{(\w+)\}/g, ":$1");
      expect(app.hasRoute({ method: "GET", url }), route.path).toBe(true);
    }
    await app.close();
  });

  it("leaves out no route the record API registers", async () => {
    const app = Fastify();
    const registered: string[] = [];
    app.addHook("onRoute", (route) => {
      if (route.method === "GET" || (Array.isArray(route.method) && route.method.includes("GET"))) {
        registered.push(route.url);
      }
    });
    registerApiRoutes(app, {} as postgres.Sql, { registry: productionRegistry() });
    await app.ready();
    const documented = API_ROUTES.map((r) =>
      r.path.replace("{path}", "*").replace(/\{(\w+)\}/g, ":$1"),
    );
    expect([...new Set(registered)].sort()).toEqual([...documented].sort());
    await app.close();
  });

  it("documents exactly the routing, speed and status routes the service publishes", async () => {
    const app = Fastify();
    const registered: string[] = [];
    app.addHook("onRoute", (route) => {
      if (route.method === "GET" || (Array.isArray(route.method) && route.method.includes("GET"))) {
        registered.push(route.url);
      }
    });
    registerPublishRoutes(app, {} as postgres.Sql, new FeedStatusStore(), REPO_CATALOG);
    await app.ready();
    expect([...new Set(registered)].sort()).toEqual(PUBLISH_ROUTES.map((r) => r.path).sort());
    expect(PUBLISH_ROUTES.map((r) => r.path).sort()).toEqual([
      "/feeds/status",
      "/segments.geojson",
      "/segments/conditions.json",
      "/segments/profiles.json",
      "/segments/speed-ways.csv",
      "/segments/speed.csv",
      "/valhalla/exclusions.json",
    ]);
    await app.close();
  });

  it("documents the publish routes' filters, media types and scope", () => {
    const { op, names, required, responses } = operations();
    expect(required("/valhalla/exclusions.json")).toEqual(["bbox"]);
    expect(names("/valhalla/exclusions.json")).toEqual(["bbox", "at"]);
    expect(required("/segments.geojson")).toEqual(["bbox"]);
    expect(required("/segments/conditions.json")).toEqual([]);
    expect(names("/segments/conditions.json")).toEqual(["bbox", "at", "scheduled"]);
    expect(names("/segments/profiles.json")).toEqual(["coverage"]);
    expect(names("/segments/speed.csv")).toEqual(["coverage"]);
    for (const path of [
      "/segments/speed-ways.csv",
      "/segments/speed.csv",
      "/segments/profiles.json",
    ])
      expect(responses(path)["503"]?.content).toEqual({ "application/json": {} });
    expect(required("/segments/speed.csv")).toEqual([]);
    expect(Object.keys(responses("/segments/speed.csv")["200"]!.content!)).toEqual(["text/csv"]);
    expect(Object.keys(responses("/segments.geojson")["200"]!.content!)).toEqual([
      "application/geo+json",
    ]);
    for (const route of PUBLISH_ROUTES) {
      expect(op(route.path).security, route.path).toEqual([{}, { operatorToken: [] }]);
      expect(responses(route.path)["429"], route.path).toBeDefined();
    }
  });

  it("states that paths never break and that a breaking change takes a new path", () => {
    const { description } = openApiDocument().info;
    expect(description).toMatch(/Paths never break/);
    expect(description).toMatch(/A breaking change gets a new path/);
  });

  it("describes the feature, offer and observation routes with their own filters", () => {
    const { names } = operations();
    expect(names("/features")).toEqual(
      expect.arrayContaining(["bbox", "kind", "canonical", "expand", "cursor", "limit"]),
    );
    expect(names("/observations/latest")).toEqual(
      expect.arrayContaining(["property", "canonical", "cursor"]),
    );
    expect(names("/observations")).toEqual(
      expect.arrayContaining(["subject", "property", "qualifiers", "from", "to", "resolution"]),
    );
    for (const route of [...API_ROUTES, ...PUBLISH_ROUTES]) {
      const allows = ["/features", "/features/{id}", "/observations/latest", "/offers"].includes(
        route.path,
      );
      for (const parameter of ["acquisition", "acquireSource"]) {
        expect(names(route.path)?.includes(parameter), route.path).toBe(allows);
      }
    }
    expect(names("/features/{id}")).toEqual(expect.arrayContaining(["id", "at", "expand"]));
    expect(names("/offers/{id}")).toEqual(["id"]);
  });

  it("documents the situation window, subtype and simplify, the readings since, and the grid", () => {
    const { names, required } = operations();
    expect(names("/situations")).toEqual(
      expect.arrayContaining(["from", "to", "subtype", "simplify", "at", "horizonDays"]),
    );
    expect(names("/observations/latest")).toEqual(
      expect.arrayContaining(["since", "minConfidence"]),
    );
    expect(names("/observations/grid")).toEqual([
      "property",
      "bbox",
      "cellDeg",
      "since",
      "source",
      "minConfidence",
    ]);
    expect(required("/observations/grid")).toEqual(["property", "bbox", "cellDeg", "since"]);
    // The stream and the other collections take no window.
    expect(names("/stream")).not.toContain("from");
    expect(names("/features")).not.toContain("subtype");
  });

  it("lets every paged situation collection name its use, and no feed that holds no peer's records", () => {
    const { op } = operations();
    const uses = (path: string) =>
      op(path).parameters.flatMap((p) => (p.name === "use" ? [p.schema] : []));
    for (const path of ["/situations", "/situations.geojson", "/situations.jsonld"]) {
      expect(uses(path), path).toMatchObject([{ enum: ["display", "alerts", "routing"] }]);
    }
    for (const path of ["/traff.xml", "/cifs.xml", "/cifs.json", "/stream"]) {
      expect(uses(path), path).toEqual([]);
    }
  });

  it("documents exact native cell IDs and known partial or absent canonical credits", () => {
    const summary = operations().summary("/observations/grid");
    expect(summary).toContain("native_sources");
    expect(summary).toContain("lineage_complete");
    expect(summary).toContain("Partial cells retain known credits");
    expect(summary).toContain("wholly unknown cells omit canonical sources and contributors");
  });

  it("names the sources fields format, qualifier and notice", () => {
    const summary = operations().summary("/sources");
    expect(summary).toMatch(/`format`/);
    expect(summary).toMatch(/`qualifier`/);
    expect(summary).toMatch(/`notice`/);
  });

  it("names the terms fields /sources serves, the note included", () => {
    const summary = operations().summary("/sources");
    expect(summary).toMatch(/terms \(url, review date and note\)/);
  });

  it("says which collections read on-demand sources through and report their coverage", () => {
    const { summary } = operations();
    for (const path of ["/features", "/offers", "/observations/latest"]) {
      expect(summary(path), path).toMatch(/on-demand.*`coverage: /s);
    }
    for (const path of ["/features.geojson", "/features.jsonld", "/situations"]) {
      expect(summary(path), path).not.toMatch(/on-demand/);
    }
  });

  it("describes every query parameter of a collection, with the page limit's bounds", () => {
    const params = operations().op("/situations").parameters;
    expect(params.map((p) => p.name)).toEqual(
      expect.arrayContaining(["bbox", "kind", "minSeverity", "at", "cursor", "limit", "dedupe"]),
    );
    expect(params.find((p) => p.name === "limit")?.schema).toMatchObject({
      minimum: 1,
      maximum: 5000,
      default: 500,
    });
  });

  it("says the dedupe fold stops at a page boundary", () => {
    const params = operations().op("/situations").parameters;
    expect(params.find((p) => p.name === "dedupe")?.description).toMatch(/within one page/);
  });

  it("offers the operator bearer token on every route but the public emitters, and its 401", () => {
    const { doc, op } = operations();
    expect(doc.components.securitySchemes.operatorToken).toMatchObject({
      type: "http",
      scheme: "bearer",
    });
    const emitters = [
      "/situations.geojson",
      "/situations.jsonld",
      "/traff.xml",
      "/traff/comaps.xml",
      "/cifs.xml",
      "/cifs.json",
      "/datex2/situations.xml",
      "/stream",
      "/features.geojson",
      "/features.jsonld",
    ];
    for (const route of API_ROUTES) {
      const { security, responses } = op(route.path);
      expect(responses["401"], route.path).toBeDefined();
      expect(security, route.path).toEqual(
        emitters.includes(route.path) ? [{}] : [{}, { operatorToken: [] }],
      );
    }
  });

  it("documents what any answer can meet: the rate limit, a full server and too large a read", () => {
    const { responses } = operations();
    for (const route of [...API_ROUTES, ...PUBLISH_ROUTES]) {
      expect(responses(route.path)["429"], route.path).toBeDefined();
      expect(responses(route.path)["503"], route.path).toBeDefined();
    }
    const unlimited = [...API_ROUTES, ...PUBLISH_ROUTES]
      .map((r) => r.path)
      .filter((path) => responses(path)["413"] === undefined);
    // What reads no records: the service's own definitions, its catalogue and its state.
    expect(unlimited.sort()).toEqual([
      "/feeds/status",
      "/openapi.json",
      "/schemas/{path}",
      "/sources",
      "/taxonomy",
    ]);
  });

  it("says a single record past its expiry answers 404, and when /features/{id} refetches", () => {
    const { summary } = operations();
    for (const path of ["/situations/{id}", "/features/{id}", "/offers/{id}"]) {
      expect(summary(path), path).toMatch(/past its `freshness\.expiresAt`.*404/s);
    }
    expect(summary("/features/{id}")).toMatch(/expired on-demand/);
  });

  it("says /sources names the scope it was served in, and the coverage is scoped", () => {
    const { summary } = operations();
    expect(summary("/sources")).toMatch(/`scope`/);
    expect(summary("/coverage")).toMatch(/restricted/);
  });
});

describe("complete TraFF API contract", () => {
  it("offers filters without page controls and documents explicit oversized errors", () => {
    const { names, responses } = operations();
    const params = names("/traff.xml");
    expect(params).toContain("includePartialSpeedLimits");
    expect(names("/situations")).not.toContain("includePartialSpeedLimits");
    expect(params).toContain("bbox");
    expect(params).not.toContain("cursor");
    expect(params).not.toContain("limit");
    expect(responses("/traff.xml")["413"]).toBeDefined();
  });
});

describe("complete CIFS API contract", () => {
  it.each(["/cifs.xml", "/cifs.json"])(
    "%s offers point-in-time filters without page controls, simplify or from/to and documents 413",
    (path) => {
      const { names, responses } = operations();
      const params = names(path);
      expect(params).toContain("bbox");
      expect(params).toContain("at");
      expect(params).not.toContain("cursor");
      expect(params).not.toContain("limit");
      expect(params).not.toContain("simplify");
      expect(params).not.toContain("from");
      expect(params).not.toContain("to");
      expect(responses(path)["413"]).toBeDefined();
    },
  );
});
