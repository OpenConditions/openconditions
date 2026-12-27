import {
  buildRegistry,
  jsonSchemaArtifacts,
  kernelModule,
  type Registry,
} from "@openconditions/model";
import { productionRegistry } from "@openconditions/model-registry";
import Fastify from "fastify";
import type postgres from "postgres";
import { describe, expect, it, onTestFinished } from "vitest";
import { recordRouterOptions, registerApiRoutes } from "../api/routes.js";

function api(registry: Registry) {
  const app = Fastify({ routerOptions: recordRouterOptions });
  onTestFinished(() => app.close());
  registerApiRoutes(app, {} as postgres.Sql, { registry });
  return app;
}

describe("GET /schemas/*", () => {
  it("only loads the requested record schema, once per decoded path", async () => {
    const registry = productionRegistry();
    const reads: string[] = [];
    const app = api({
      ...registry,
      recordSchema(cls, code, stage) {
        reads.push(`${cls}/${code}:${stage}`);
        return registry.recordSchema(cls, code, stage);
      },
    });

    for (const path of [
      "unknown",
      "",
      "__proto__",
      "constructor",
      "index.json/",
      "kernel@01.json",
      "situation//roadworks@1.json",
      "situation%252Froadworks@1.json",
    ]) {
      const miss = await app.inject(`/schemas/${path}`);
      expect(miss.statusCode, path).toBe(404);
      expect(miss.body).toBe('{"error":"no such schema"}');
      expect(miss.headers["cache-control"]).toBeUndefined();
    }
    expect((await app.inject("/schemas/index.json")).statusCode).toBe(200);
    expect(reads).toEqual([]);

    const first = await app.inject("/schemas/situation%2Froadworks%401.json?x=1");
    const repeat = await app.inject("/schemas/situation/roadworks@1.json");
    expect(first.statusCode).toBe(200);
    expect(repeat.body).toBe(first.body);
    expect(reads).toEqual(["situation/roadworks:stored"]);
  });

  it("serves the eager artifacts byte for byte in reverse order, isolated by registry", async () => {
    const registry = productionRegistry();
    const app = api(registry);
    const kernel = buildRegistry([kernelModule]);
    const other = api(kernel);
    for (const [file, schema] of [...jsonSchemaArtifacts(registry)].reverse()) {
      const response = await app.inject(`/schemas/${file}`);
      expect(response.statusCode, file).toBe(200);
      expect(response.headers["content-type"]).toBe("application/schema+json; charset=utf-8");
      expect(response.headers["cache-control"]).toBe("public, max-age=3600");
      expect(response.body, file).toBe(JSON.stringify(schema));
    }
    expect((await other.inject("/schemas/situation/roadworks@1.json")).statusCode).toBe(404);
    for (const [file, schema] of jsonSchemaArtifacts(kernel)) {
      expect((await other.inject(`/schemas/${file}`)).body, file).toBe(JSON.stringify(schema));
    }
  });
});
