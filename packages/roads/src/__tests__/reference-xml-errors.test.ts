import { describe, expect, it } from "vitest";
import { createPredefinedLocationsParser } from "../predefined-locations.js";
import { createSiteTableParser } from "./oracle/site-table.js";

describe.each([
  ["measurementSiteRecord", createSiteTableParser],
  ["predefinedLocation", createPredefinedLocationsParser],
] as const)("%s XML recovery", (tag, create) => {
  const point = (id: string) =>
    `<${tag} id="${id}"><pointCoordinates><latitude>52</latitude><longitude>7</longitude></pointCoordinates></${tag}>`;
  const parse = (...chunks: string[]) => {
    const parser = create();
    for (const chunk of chunks) parser.write(chunk);
    return [...parser.close().keys()];
  };

  it("keeps only records finished before the first error, regardless of chunk boundaries", () => {
    const before = `<root>${point("first")}<bad></mismatch>`;
    const after = `${point("last")}</root>`;
    expect(parse(before, after)).toEqual(["first"]);
    expect(parse(before + after)).toEqual(["first"]);
  });

  it("rejects DOCTYPE before recording any sites", () => {
    expect(parse(`<!DOCTYPE root><root>${point("a")}</root>`)).toEqual([]);
  });
});
