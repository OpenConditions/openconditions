import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testCatalogue } from "../catalogue.js";
import { assertCovered, coverageGaps } from "../coverage.js";
import {
  definitionEnum,
  jsonSchemaEnums,
  jsonSchemaValidator,
  openApiValidator,
} from "../json-schema.js";
import { download } from "../pinned.js";
import {
  xsdComplexTypes,
  xsdEnumeration,
  xsdEnumerations,
  xsdErrors,
  xsdSubtypes,
} from "../xsd.js";

const XSD = `<?xml version="1.0"?>
<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:t="urn:t" targetNamespace="urn:t" elementFormDefault="qualified">
  <xs:simpleType name="StatusEnum">
    <xs:restriction base="xs:string">
      <xs:enumeration value="active"/>
      <xs:enumeration value="suspended"/>
    </xs:restriction>
  </xs:simpleType>
  <xs:complexType name="Record" abstract="true">
    <xs:sequence><xs:element name="status" type="t:StatusEnum"/></xs:sequence>
  </xs:complexType>
  <xs:complexType name="Obstruction" abstract="true">
    <xs:complexContent><xs:extension base="t:Record"><xs:sequence/></xs:extension></xs:complexContent>
  </xs:complexType>
  <xs:complexType name="AnimalPresence">
    <xs:complexContent><xs:extension base="t:Obstruction">
      <xs:sequence><xs:element name="alive" type="xs:boolean" minOccurs="0"/></xs:sequence>
    </xs:extension></xs:complexContent>
  </xs:complexType>
  <xs:complexType name="Accident">
    <xs:complexContent><xs:extension base="t:Record"><xs:sequence/></xs:extension></xs:complexContent>
  </xs:complexType>
  <xs:element name="record" type="t:Record"/>
</xs:schema>`;
const SCHEMAS = [{ fileName: "t.xsd", contents: XSD }];

describe("XSD helpers", () => {
  it("reads a named enumeration", () => {
    expect(xsdEnumeration(xsdEnumerations(SCHEMAS), "StatusEnum")).toEqual(["active", "suspended"]);
  });

  it("lists the concrete types derived from a base at any depth", () => {
    const types = xsdComplexTypes(SCHEMAS);
    expect(xsdSubtypes(types, "Record")).toEqual(["Accident", "AnimalPresence"]);
    expect(xsdSubtypes(types, "Record", { abstract: true })).toEqual([
      "Accident",
      "AnimalPresence",
      "Obstruction",
    ]);
    expect(types.get("{urn:t}AnimalPresence")?.elements).toEqual(["alive"]);
  });

  it("keeps an anonymous child's base off its enclosing type", () => {
    const contents = XSD.replace(
      "</xs:schema>",
      `
      <xs:complexType name="Wrapper"><xs:sequence>
        <xs:element name="child"><xs:complexType>
          <xs:complexContent><xs:extension base="t:Record"/></xs:complexContent>
        </xs:complexType></xs:element>
      </xs:sequence></xs:complexType>
      <xs:complexType name="Label"><xs:simpleContent>
        <xs:extension base="xs:string"/>
      </xs:simpleContent></xs:complexType>
      <xs:complexType name="ShortLabel"><xs:simpleContent>
        <xs:restriction base="t:Label"><xs:maxLength value="8"/></xs:restriction>
      </xs:simpleContent></xs:complexType>
    </xs:schema>`,
    );
    const types = xsdComplexTypes([{ fileName: "nested.xsd", contents }]);
    expect(xsdSubtypes(types, "Record")).toEqual(["Accident", "AnimalPresence"]);
    expect(xsdSubtypes(types, "{http://www.w3.org/2001/XMLSchema}string")).toEqual([
      "Label",
      "ShortLabel",
    ]);
  });

  it("validates a document", async () => {
    const ok = `<record xmlns="urn:t" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="Accident"><status>active</status></record>`;
    expect(await xsdErrors(ok, SCHEMAS, "t.xsd")).toEqual([]);
    expect(await xsdErrors(ok.replace(">active<", ">planned<"), SCHEMAS, "t.xsd")).not.toEqual([]);
  });
});

describe("XSD helpers across namespaces", () => {
  const other = XSD.replaceAll("urn:t", "urn:u").replace('value="suspended"', 'value="planned"');
  const both = [...SCHEMAS, { fileName: "u.xsd", contents: other }];

  it("refuses an ambiguous enumeration unless its namespace is named", () => {
    expect(() => xsdEnumeration(xsdEnumerations(both), "StatusEnum")).toThrow(/namespace/);
    expect(xsdEnumeration(xsdEnumerations(both), "StatusEnum", "urn:u")).toEqual([
      "active",
      "planned",
    ]);
  });

  it("follows each namespace's own base types", () => {
    const types = xsdComplexTypes(both);
    expect(xsdSubtypes(types, "{urn:u}Record")).toEqual(["Accident", "AnimalPresence"]);
    expect(types.get("{urn:u}Accident")?.base).toBe("{urn:u}Record");
  });

  it("resolves a base type another namespace declares through the root's prefix", () => {
    const sub = `<?xml version="1.0"?>
<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:t="urn:t" xmlns:s="urn:s" targetNamespace="urn:s">
  <xs:import namespace="urn:t" schemaLocation="t.xsd"/>
  <xs:complexType name="Roadworks">
    <xs:complexContent><xs:extension base="t:Record"><xs:sequence/></xs:extension></xs:complexContent>
  </xs:complexType>
</xs:schema>`;
    const types = xsdComplexTypes([...SCHEMAS, { fileName: "s.xsd", contents: sub }]);
    expect(types.get("{urn:s}Roadworks")?.base).toBe("{urn:t}Record");
    expect(xsdSubtypes(types, "{urn:t}Record")).toEqual([
      "Accident",
      "AnimalPresence",
      "Roadworks",
    ]);
  });
});

describe("XSD enumerations declared inside elements", () => {
  it("reads an element's anonymous enumeration under the element's name", () => {
    const cap = `<?xml version="1.0"?>
<schema xmlns="http://www.w3.org/2001/XMLSchema" targetNamespace="urn:c">
  <element name="alert"><complexType><sequence>
    <element name="msgType"><simpleType><restriction base="string">
      <enumeration value="Alert"/><enumeration value="Cancel"/>
    </restriction></simpleType></element>
  </sequence></complexType></element>
</schema>`;
    const enumerations = xsdEnumerations([{ fileName: "c.xsd", contents: cap }]);
    expect(enumerations).toEqual([
      {
        file: "c.xsd",
        namespace: "urn:c",
        name: "msgType",
        declaredBy: "element",
        values: ["Alert", "Cancel"],
      },
    ]);
    expect(xsdEnumeration(enumerations, "msgType")).toEqual(["Alert", "Cancel"]);
  });
});

describe("JSON Schema helpers", () => {
  const schema = {
    $schema: "http://json-schema.org/draft-07/schema#",
    definitions: {
      LaneStatus: { type: "string", enum: ["open", "closed", null] },
      Kind: { oneOf: [{ const: "a" }, { const: "b" }] },
    },
    type: "object",
    properties: { status: { $ref: "#/definitions/LaneStatus" }, when: { format: "date-time" } },
  };

  it("reads enumerations by pointer, constant alternatives included", () => {
    expect(jsonSchemaEnums(schema).get("#/definitions/LaneStatus")).toEqual(["open", "closed"]);
    expect(definitionEnum(schema, "Kind")).toEqual(["a", "b"]);
  });

  it("validates with formats", () => {
    const validate = jsonSchemaValidator(schema);
    expect(validate({ status: "open", when: "2026-10-17T08:00:00Z" })).toEqual([]);
    expect(validate({ status: "shut" })).not.toEqual([]);
    expect(validate({ when: "yesterday" })).not.toEqual([]);
  });

  it("validates an OpenAPI 3.0 component with nullable fields", () => {
    const doc = {
      openapi: "3.0.3",
      components: {
        schemas: {
          Site: {
            type: "object",
            required: ["id"],
            properties: { id: { type: "string" }, name: { type: "string", nullable: true } },
          },
        },
      },
    };
    const validate = openApiValidator(doc, "Site");
    expect(validate({ id: "1", name: null })).toEqual([]);
    expect(validate({ name: "x" })).not.toEqual([]);
  });
});

describe("coverage", () => {
  it("passes when every value is handled or unsupported with a reason", () => {
    expect(() =>
      assertCovered("status", ["a", "b", "c"], {
        handled: (v) => v !== "c",
        unsupported: { c: "not modelled" },
      }),
    ).not.toThrow();
  });

  it("counts only explicit exclusions, including keys shared with Object.prototype", () => {
    expect(
      coverageGaps(["constructor", "toString", "valueOf"], {
        handled: ["toString"],
        unsupported: { valueOf: "not supported" },
      }),
    ).toEqual({ unhandled: ["constructor"], stale: [], contradictory: [] });
  });

  it("names unhandled, stale and contradictory values", () => {
    expect(
      coverageGaps(["a", "b", "c"], { handled: ["a", "z"], unsupported: { a: "x", y: "gone" } }),
    ).toEqual({ unhandled: ["b", "c"], stale: ["y"], contradictory: ["a"] });
    expect(() => assertCovered("status", ["a", "b"], { handled: ["a"] })).toThrow(/b/);
  });
});

describe("testCatalogue", () => {
  it("reads a domain lazily once and resolves shared settings before cloning each feed", () => {
    const domain = { id: "fuel" };
    const read = vi.fn(() => ({
      files: [
        {
          path: "fuel/global.jsonc",
          domain: "fuel",
          region: "global",
          maintainers: ["team"],
          feeds: [{ id: "stations", disabled: true }],
        },
      ],
      credentials: { groups: { overpass: { urls: ["https://example.org"] } } },
    }));
    const { catalogue, catalogFeed } = testCatalogue(
      "feeds",
      domain,
      read,
      (definition, origin) => ({
        ...definition,
        ...origin,
        urls: origin.shared.overpass.urls,
      }),
    );
    expect(read).not.toHaveBeenCalled();
    catalogFeed("stations").urls.push("local");
    expect(catalogFeed("stations")).toMatchObject({
      id: "stations",
      disabled: true,
      file: "fuel/global.jsonc",
      domain: "fuel",
      region: "global",
      maintainers: ["team"],
      urls: ["https://example.org"],
    });
    expect(catalogue().size).toBe(1);
    expect(() => catalogFeed("missing")).toThrow("no feed missing in feeds/fuel");
    expect(read).toHaveBeenCalledExactlyOnceWith("feeds", [domain], { otherDomains: "ignore" });
  });
});

describe("download", () => {
  const answers = (...statuses: (number | Error)[]) => {
    const fetch = vi.fn(async () => {
      const next = statuses.shift()!;
      if (next instanceof Error) throw next;
      return new Response(next === 200 ? "ok" : "", { status: next });
    });
    vi.stubGlobal("fetch", fetch);
    return fetch;
  };
  const settled = async <T>(promise: Promise<T>) => {
    const outcome = promise.then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    await vi.runAllTimersAsync();
    return outcome;
  };

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("asks again after a busy answer or a dropped connection", async () => {
    const fetch = answers(502, new TypeError("fetch failed"), 200);
    const outcome = await settled(download("https://example.org/a.xsd"));
    expect(outcome).toEqual({ value: new TextEncoder().encode("ok") });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("fails at once on an answer asking again cannot change", async () => {
    const fetch = answers(404, 200);
    const outcome = await settled(download("https://example.org/a.xsd"));
    expect(outcome).toEqual({ error: new Error("https://example.org/a.xsd: HTTP 404") });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("gives up after its last attempt", async () => {
    const fetch = answers(503, 503, 503, 200);
    const outcome = await settled(download("https://example.org/a.xsd"));
    expect(outcome).toEqual({ error: new Error("https://example.org/a.xsd: HTTP 503") });
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});
