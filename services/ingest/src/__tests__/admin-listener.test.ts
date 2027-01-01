import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { adminListenerFromEnv } from "../admin/listener.js";
import { adminApiDocument } from "../admin/openapi.js";
import { ADMIN_ROUTES } from "../admin/routes.js";

const TOKEN = "m".repeat(40);
const CHECKED_IN = new URL("../../admin-openapi.json", import.meta.url);
const listener = (env: NodeJS.ProcessEnv) => adminListenerFromEnv([4100, 9100], env);

describe("the administration API's listener", () => {
  it("is off unless a port is set, and then listens to this host alone", () => {
    expect(listener({})).toBeUndefined();
    expect(listener({ OPENCONDITIONS_ADMIN_TOKEN: TOKEN })).toBeUndefined();
    expect(
      listener({ OPENCONDITIONS_ADMIN_PORT: "4101", OPENCONDITIONS_ADMIN_TOKEN: TOKEN }),
    ).toEqual({ host: "127.0.0.1", port: 4101, token: TOKEN });
  });

  it("asks for a token of its own on any address", () => {
    const at = { OPENCONDITIONS_ADMIN_PORT: "4101" };
    expect(() => listener(at)).toThrow(/needs OPENCONDITIONS_ADMIN_TOKEN/);
    expect(() => listener({ ...at, OPENCONDITIONS_ADMIN_TOKEN: "short" })).toThrow(
      /at least 32 characters/,
    );
    for (const other of [
      "OPENCONDITIONS_OPERATOR_TOKEN",
      "OPENCONDITIONS_METRICS_TOKEN",
      "OPENCONDITIONS_SECRETS_KEY",
    ]) {
      const failure = () => listener({ ...at, OPENCONDITIONS_ADMIN_TOKEN: TOKEN, [other]: TOKEN });
      expect(failure).toThrow(new RegExp(`the same as ${other}`));
      expect(failure).not.toThrow(new RegExp(TOKEN));
    }
  });

  it("shares no port with what others reach", () => {
    for (const port of ["4100", "9100", "x", "70000"]) {
      expect(() =>
        listener({ OPENCONDITIONS_ADMIN_PORT: port, OPENCONDITIONS_ADMIN_TOKEN: TOKEN }),
      ).toThrow(/OPENCONDITIONS_ADMIN_PORT/);
    }
  });
});

describe("the administration API's document", () => {
  it("matches the checked-in copy (UPDATE_OPENAPI=1 rewrites it, never under CI)", () => {
    const generated = `${JSON.stringify(adminApiDocument(), null, 2)}\n`;
    if (process.env["UPDATE_OPENAPI"] === "1") {
      if (process.env["CI"]) throw new Error("UPDATE_OPENAPI is refused under CI");
      writeFileSync(CHECKED_IN, generated);
    }
    expect(JSON.parse(generated)).toEqual(JSON.parse(readFileSync(CHECKED_IN, "utf8")));
  });

  it("describes each operation once, and has each one that decides say who and why", () => {
    const { paths, security } = adminApiDocument();
    expect(security).toEqual([{ managementToken: [] }]);
    const operations = Object.values(paths).flatMap((path) => Object.values(path)) as {
      operationId: string;
      parameters: { name?: string }[];
      requestBody?: { content: Record<string, { schema: { required?: string[] } }> };
    }[];
    expect(operations.map(({ operationId }) => operationId).sort()).toEqual(
      ADMIN_ROUTES.map(({ operationId }) => operationId).sort(),
    );
    const silent = operations.filter(({ operationId, parameters, requestBody }) => {
      const asked = [
        ...parameters.map(({ name }) => name),
        ...(requestBody?.content["application/json"]?.schema.required ?? []),
      ];
      const reads = /^(?:get|list|export|preview|begin)/.test(operationId);
      return !reads && !(asked.includes("actor") && asked.includes("reason"));
    });
    expect(silent).toEqual([]);
  });
});
