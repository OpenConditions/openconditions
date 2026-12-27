import * as fc from "fast-check";
import { XMLValidator } from "fast-xml-parser";
import { describe, expect, it } from "vitest";
import {
  draftProblems,
  enumsByProperty,
  fuzzParameters,
  fuzzRecordId,
  mutateJson,
  mutateXml,
  mutations,
  xmlCharProblems,
} from "../fuzz.js";

const DOC = { items: [{ id: "a", status: "OPEN", n: 3, ok: true, tags: ["x", "y"] }], total: 1 };

it("reads textual and finite numeric record ids without coercing missing values", () => {
  expect([" a ", 0, 1.5, "  ", NaN, Infinity, null, false].map(fuzzRecordId)).toEqual([
    "a",
    "0",
    "1.5",
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
});

describe("mutateJson", () => {
  it("leaves the input alone and keeps to the places it is given", async () => {
    const before = JSON.stringify(DOC);
    await fc.assert(
      fc.property(mutations({ max: 6 }), (list) => {
        const { doc } = mutateJson(DOC, list, { within: (path) => path[0] === "items" });
        expect(JSON.stringify(DOC)).toBe(before);
        expect((doc as { total: number }).total).toBe(1);
      }),
      fuzzParameters(200),
    );
  });

  it("adds an inherited key as an own property", () => {
    const { doc, applied } = mutateJson(
      DOC,
      [{ at: 1, op: { kind: "inherited-key", key: "__proto__" } }],
      { within: (path) => path.length === 2 },
    );
    expect(applied).toEqual(["items.0: add key __proto__"]);
    const item = (doc as { items: object[] }).items[0]!;
    expect(Object.getPrototypeOf(item)).toBe(Object.prototype);
    expect(JSON.stringify(item)).toContain('"__proto__":"x"');
  });

  it("turns an object with its own toString key into a string", () => {
    const { doc, applied } = mutateJson(
      DOC,
      [
        { at: 0, op: { kind: "inherited-key", key: "toString" } },
        { at: 0, op: { kind: "retype", to: "string" } },
      ],
      { within: (path) => path.length === 2 },
    );
    expect(applied).toEqual(["items.0: add key toString", "items.0: retype string"]);
    expect(JSON.parse((doc as { items: string[] }).items[0]!)).toMatchObject({ toString: "x" });
  });

  it("swaps a value for one its property enumerates", () => {
    const enums = enumsByProperty(
      new Map([["#/components/schemas/Site/properties/status", ["OPEN", "CLOSED"]]]),
    );
    const { doc } = mutateJson(DOC, [{ at: 0, op: { kind: "enum", pick: 1 } }], {
      within: (path) => path.at(-1) === "status",
      enums,
    });
    expect((doc as typeof DOC).items[0]!.status).toBe("CLOSED");
  });
});

describe("mutateXml", () => {
  const XML = `<?xml version="1.0" encoding="UTF-8"?><r xmlns="urn:x"><a lang="de">OPEN</a><b>2026-10-20T10:00:00Z</b><c>4.5</c></r>`;

  it("always gives a well-formed document", async () => {
    await fc.assert(
      fc.property(mutations({ max: 6 }), (list) => {
        const { xml } = mutateXml(XML, list, { enumerations: [["OPEN", "CLOSED"]] });
        expect(XMLValidator.validate(xml)).toBe(true);
        expect(xmlCharProblems(xml)).toEqual([]);
      }),
      fuzzParameters(200),
    );
  });

  it.each(["lang", "xml:lang"])("mutates only the %s attribute", (name) => {
    const { xml, applied } = mutateXml(`<r><a slang="en" ${name}="de">Hallo</a></r>`, [
      { at: 0, op: { kind: "language", value: "fr" } },
    ]);
    expect(xml).toContain(`<a slang="en" ${name}="fr">`);
    expect(applied).toEqual(['r/a: lang "fr"']);
  });

  it("swaps an enumerated text within its enumeration", () => {
    const { xml } = mutateXml(XML, [{ at: 0, op: { kind: "enum", pick: 1 } }], {
      enumerations: [["OPEN", "CLOSED"]],
    });
    expect(xml).toContain('<a lang="de">CLOSED</a>');
  });
});

describe("draftProblems", () => {
  it("finds functions, non-finite numbers, bad instants and bad geometries", () => {
    const problems = draftProblems([
      {
        id: "x",
        f: Object.prototype.toString,
        n: Number.NaN,
        fetchedAt: "2026-10-20T25:00:00Z",
        geometry: { type: "LineString", coordinates: [[200, 0]] },
      },
    ]);
    expect(problems).toHaveLength(4);
    expect(draftProblems([{ validity: { start: "2026-10-20T10:00:00.5+02:00" } }])).toEqual([]);
  });

  it.each([
    "2026-02-29T00:00:00Z",
    "2024-04-31T23:00:00-03:00",
    "2026-01-01T10:00Z",
    "2026-01-01T24:00:00Z",
  ])("rejects %s as a draft instant", (fetchedAt) => {
    expect(draftProblems([{ fetchedAt }])).toEqual([
      `[0].fetchedAt: not an instant "${fetchedAt}"`,
    ]);
  });

  it("checks calendar days before converting a valid offset to UTC", () => {
    expect(
      draftProblems([
        { start: "2024-02-29T23:59:59.123456789-02:00", end: "2024-03-01T03:00:00Z" },
      ]),
    ).toEqual([]);
  });

  it("holds only the model's time fields to be instants", () => {
    expect(draftProblems([{ name: "2026-10-20T99 road works", end: "soon" }])).toEqual([
      '[0].end: not an instant "soon"',
    ]);
  });

  it("finds characters XML cannot carry", () => {
    expect(xmlCharProblems("<a>\u0001&#x1;&#9;</a>")).toHaveLength(2);
  });
});
