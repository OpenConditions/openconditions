import { describe, expect, it } from "vitest";
import { roadsDomain } from "../domain.js";
import { FLOW_FORMAT_CODES, flowParserOf } from "../flow-parsers.js";
import { SITUATION_FORMAT_CODES, situationParserOf } from "../parse.js";

describe("road source formats", () => {
  it("declares a format for every parser", () => {
    // Signs, lane closures, travel times and SEVAS each have dedicated parsers.
    expect(Object.keys(roadsDomain.formats).sort()).toEqual(
      [
        ...SITUATION_FORMAT_CODES,
        ...FLOW_FORMAT_CODES,
        "cars-signs",
        "caltrans-cms",
        "caltrans-lcs",
        "datex2-travel-times",
        "sevas",
      ].sort(),
    );
  });

  it("resolves parsers by format and rejects unknown and inherited names", () => {
    expect(typeof flowParserOf("datex2-measured")).toBe("function");
    expect(() => flowParserOf("datex2")).toThrow(/No flow parser registered/);
    expect(() => situationParserOf("constructor")).toThrow(/No situation parser registered/);
    expect(() => flowParserOf("open511")).toThrow(/No flow parser registered/);
  });
});
