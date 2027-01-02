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
  it("keeps request names and preview digests disjoint in the generated contract", () => {
    const { paths, components } = adminApiDocument();
    const parameter = (path: string, method: string, name: string) => {
      const operation = paths[`/admin/v1${path}`]?.[method] as {
        parameters: { name?: string; schema: { pattern: string } }[];
      };
      return operation.parameters.find((p) => p.name === name)!.schema.pattern;
    };
    const { Decision } = components.schemas as unknown as {
      Decision: { properties: { preview: { pattern: string }; request: { pattern: string } } };
    };
    const request = parameter("/import", "post", "request");
    const preview = parameter("/decisions/{preview}", "get", "preview");
    const lookup = parameter("/attempts/{key}", "get", "key");
    expect(Decision.properties.request.pattern).toBe(request);
    expect(Decision.properties.preview.pattern).toBe(preview);
    for (const [key, isRequest, isPreview] of [
      ["a".repeat(15), false, false],
      ["-".repeat(16), true, false],
      ["a".repeat(63), true, false],
      ["a".repeat(64), false, true],
      ["z".repeat(64), false, false],
    ] as const) {
      expect(new RegExp(request).test(key)).toBe(isRequest);
      expect(new RegExp(preview).test(key)).toBe(isPreview);
      expect(new RegExp(lookup).test(key)).toBe(isRequest || isPreview);
    }
  });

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
      requestBody?: {
        content: Record<
          string,
          { schema: { required?: string[]; anyOf?: { required?: string[] }[] } }
        >;
      };
    }[];
    expect(operations.map(({ operationId }) => operationId).sort()).toEqual(
      ADMIN_ROUTES.map(({ operationId }) => operationId).sort(),
    );
    const silent = operations.filter(({ operationId, parameters, requestBody }) => {
      const asked = [...parameters.map(({ name }) => name)];
      const { required = [], anyOf = [{ required }] } =
        requestBody?.content["application/json"]?.schema ?? {};
      const reads = /^(?:get|list|export|preview|begin)/.test(operationId);
      return (
        !reads &&
        anyOf.some(({ required: form = [] }) =>
          ["actor", "reason"].some((name) => ![...asked, ...form].includes(name)),
        )
      );
    });
    expect(silent).toEqual([]);
  });

  it("says itself what a request may be, so that a client can check it before it is sent", () => {
    const document = adminApiDocument();
    const text = JSON.stringify(document);
    interface Form {
      required: string[];
      properties: object;
      anyOf: Form[];
    }
    const bodyOf = (path: string, method: string): Form => {
      const operation = document.paths[`/admin/v1${path}`]?.[method] as
        | { requestBody: { content: Record<string, { schema: Form }> } }
        | undefined;
      return operation?.requestBody.content["application/json"]?.schema as Form;
    };
    for (const path of ["/preview", "/apply"]) {
      const forms = bodyOf(path, "post").anyOf;
      expect(forms.map(({ properties }) => Object.keys(properties)[0])).toEqual([
        "change",
        "configuration",
      ]);
      for (const [i, name] of ["change", "configuration"].entries()) {
        expect(forms[i]?.required).toContain(name);
      }
    }
    // The names a caller makes up as keys: feeds, and the fields of an account.
    expect(text).toContain(
      '"propertyNames":{"type":"string","pattern":"^[a-z0-9]+(?:-[a-z0-9]+)*$"}',
    );
    expect(text).toContain('"propertyNames":{"type":"string","pattern":"^[a-z][a-z0-9_]{0,63}$"}');
    // An account is decided about as it was seen, and a feed goes on as it was.
    for (const [path, method] of [
      ["/credentials/{account}", "put"],
      ["/logins/{account}/complete", "post"],
      ["/logins/{account}/import", "post"],
    ] as const) {
      expect(bodyOf(path, method).required, path).toContain("seen");
    }
    // What a decision holds is said field by field, so that a client can cut it down to that.
    const { Decision } = document.components.schemas as unknown as {
      Decision: { properties: Record<string, { type?: string; properties?: object }> };
    };
    expect(Object.keys(Decision.properties["review"]?.properties ?? {})).toContain("account");
    expect(Object.keys(Decision.properties["result"]?.properties ?? {})).toContain("blockers");
  });
});
