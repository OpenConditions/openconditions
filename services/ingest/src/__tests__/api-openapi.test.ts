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
      "/segments/corridors.geojson",
      "/segments/irregularities.geojson",
      "/segments/profiles.json",
      "/segments/speed.csv",
      "/valhalla/exclusions.json",
    ]);
    await app.close();
  });

  it("documents the publish routes' filters, media types and scope", () => {
    const doc = openApiDocument();
    const op = (path: string) =>
      (
        doc.paths[path] as {
          get: {
            parameters: { name: string; required: boolean }[];
            security: Record<string, string[]>[];
            responses: Record<string, { content?: Record<string, unknown> }>;
          };
        }
      ).get;
    const required = (path: string) =>
      op(path)
        .parameters.filter((p) => p.required)
        .map((p) => p.name);
    expect(required("/valhalla/exclusions.json")).toEqual(["bbox"]);
    expect(op("/valhalla/exclusions.json").parameters.map((p) => p.name)).toEqual(["bbox", "at"]);
    expect(required("/segments.geojson")).toEqual(["bbox"]);
    expect(required("/segments/conditions.json")).toEqual([]);
    expect(op("/segments/conditions.json").parameters.map((p) => p.name)).toEqual(["bbox", "at"]);
    expect(op("/segments/speed.csv").parameters).toEqual([]);
    expect(Object.keys(op("/segments/speed.csv").responses["200"]!.content!)).toEqual(["text/csv"]);
    expect(Object.keys(op("/segments.geojson").responses["200"]!.content!)).toEqual([
      "application/geo+json",
    ]);
    for (const route of PUBLISH_ROUTES) {
      expect(op(route.path).security, route.path).toEqual([{}, { operatorToken: [] }]);
      expect(op(route.path).responses["429"], route.path).toBeDefined();
    }
  });

  it("states that paths never break and that a breaking change takes a new path", () => {
    const { description } = openApiDocument().info;
    expect(description).toMatch(/Paths never break/);
    expect(description).toMatch(/A breaking change gets a new path/);
  });

  it("describes the feature, offer and observation routes with their own filters", () => {
    const doc = openApiDocument();
    const names = (path: string) =>
      (
        doc.paths[path] as { get: { parameters: { name: string }[] } } | undefined
      )?.get.parameters.map((p) => p.name);
    expect(names("/features")).toEqual(
      expect.arrayContaining(["bbox", "kind", "canonical", "expand", "cursor", "limit"]),
    );
    expect(names("/observations/latest")).toEqual(
      expect.arrayContaining(["property", "canonical", "cursor"]),
    );
    expect(names("/observations")).toEqual(
      expect.arrayContaining(["subject", "property", "qualifiers", "from", "to", "resolution"]),
    );
    expect(names("/features/{id}")).toEqual(["id", "at", "expand"]);
    expect(names("/offers/{id}")).toEqual(["id"]);
  });

  it("documents the situation window, subtype and simplify, the readings since, and the grid", () => {
    const doc = openApiDocument();
    const names = (path: string) =>
      (
        doc.paths[path] as { get: { parameters: { name: string }[] } } | undefined
      )?.get.parameters.map((p) => p.name);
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
    const grid = (
      doc.paths["/observations/grid"] as {
        get: { parameters: { name: string; required: boolean }[] };
      }
    ).get.parameters;
    expect(grid.filter((p) => p.required).map((p) => p.name)).toEqual([
      "property",
      "bbox",
      "cellDeg",
      "since",
    ]);
    // The stream and the other collections take no window.
    expect(names("/stream")).not.toContain("from");
    expect(names("/features")).not.toContain("subtype");
  });

  it("documents exact native cell IDs and known partial or absent canonical credits", () => {
    const { summary } = (
      openApiDocument().paths["/observations/grid"] as { get: { summary: string } }
    ).get;
    expect(summary).toContain("native_sources");
    expect(summary).toContain("lineage_complete");
    expect(summary).toContain("Partial cells retain known credits");
    expect(summary).toContain("wholly unknown cells omit canonical sources and contributors");
  });

  it("names the sources fields format, qualifier and notice", () => {
    const { summary } = (openApiDocument().paths["/sources"] as { get: { summary: string } }).get;
    expect(summary).toMatch(/`format`/);
    expect(summary).toMatch(/`qualifier`/);
    expect(summary).toMatch(/`notice`/);
  });

  it("names the terms fields /sources serves, the note included", () => {
    const doc = openApiDocument();
    const { summary } = (doc.paths["/sources"] as { get: { summary: string } }).get;
    expect(summary).toMatch(/terms \(url, review date and note\)/);
  });

  it("says which collections read on-demand sources through and report their coverage", () => {
    const doc = openApiDocument();
    const summary = (path: string) => (doc.paths[path] as { get: { summary: string } }).get.summary;
    for (const path of ["/features", "/offers", "/observations/latest"]) {
      expect(summary(path), path).toMatch(/on-demand.*`coverage: /s);
    }
    for (const path of ["/features.geojson", "/features.jsonld", "/situations"]) {
      expect(summary(path), path).not.toMatch(/on-demand/);
    }
  });

  it("describes every query parameter of a collection, with the page limit's bounds", () => {
    const doc = openApiDocument();
    const params = (
      doc.paths["/situations"] as { get: { parameters: { name: string; schema: unknown }[] } }
    ).get.parameters;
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
    const doc = openApiDocument();
    const params = (
      doc.paths["/situations"] as { get: { parameters: { name: string; description?: string }[] } }
    ).get.parameters;
    expect(params.find((p) => p.name === "dedupe")?.description).toMatch(/within one page/);
  });

  it("offers the operator bearer token on every route but the public emitters, and its 401", () => {
    const doc = openApiDocument();
    expect(doc.components.securitySchemes.operatorToken).toMatchObject({
      type: "http",
      scheme: "bearer",
    });
    const op = (path: string) =>
      (
        doc.paths[path] as {
          get: { security: Record<string, string[]>[]; responses: Record<string, unknown> };
        }
      ).get;
    const emitters = [
      "/situations.geojson",
      "/situations.jsonld",
      "/traff.xml",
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

  it("documents the rate limit's 429 on every route and the stream cap's 503", () => {
    const doc = openApiDocument();
    const responses = (path: string) =>
      (doc.paths[path] as { get: { responses: Record<string, unknown> } }).get.responses;
    for (const route of API_ROUTES) expect(responses(route.path)["429"], route.path).toBeDefined();
    expect(responses("/stream")["503"]).toBeDefined();
    expect(responses("/situations")["503"]).toBeUndefined();
  });

  it("says a single record past its expiry answers 404, and when /features/{id} refetches", () => {
    const doc = openApiDocument();
    const summary = (path: string) => (doc.paths[path] as { get: { summary: string } }).get.summary;
    for (const path of ["/situations/{id}", "/features/{id}", "/offers/{id}"]) {
      expect(summary(path), path).toMatch(/past its `freshness\.expiresAt`.*404/s);
    }
    expect(summary("/features/{id}")).toMatch(/expired on-demand/);
  });

  it("says /sources names the scope it was served in, and the coverage is scoped", () => {
    const doc = openApiDocument();
    const summary = (path: string) => (doc.paths[path] as { get: { summary: string } }).get.summary;
    expect(summary("/sources")).toMatch(/`scope`/);
    expect(summary("/coverage")).toMatch(/restricted/);
  });
});

describe("complete TraFF API contract", () => {
  it("offers filters without page controls and documents explicit oversized errors", () => {
    const op = (
      openApiDocument().paths["/traff.xml"] as {
        get: {
          parameters: { name: string }[];
          responses: Record<string, unknown>;
        };
      }
    ).get;
    expect(op.parameters.map((p) => p.name)).toContain("bbox");
    expect(op.parameters.map((p) => p.name)).not.toContain("cursor");
    expect(op.parameters.map((p) => p.name)).not.toContain("limit");
    expect(op.responses["413"]).toBeDefined();
  });
});

describe("complete CIFS API contract", () => {
  it.each(["/cifs.xml", "/cifs.json"])(
    "%s offers point-in-time filters without page controls, simplify or from/to and documents 413",
    (path) => {
      const op = (
        openApiDocument().paths[path] as {
          get: {
            parameters: { name: string }[];
            responses: Record<string, unknown>;
          };
        }
      ).get;
      expect(op.parameters.map((p) => p.name)).toContain("bbox");
      expect(op.parameters.map((p) => p.name)).toContain("at");
      expect(op.parameters.map((p) => p.name)).not.toContain("cursor");
      expect(op.parameters.map((p) => p.name)).not.toContain("limit");
      expect(op.parameters.map((p) => p.name)).not.toContain("simplify");
      expect(op.parameters.map((p) => p.name)).not.toContain("from");
      expect(op.parameters.map((p) => p.name)).not.toContain("to");
      expect(op.responses["413"]).toBeDefined();
    },
  );
});
