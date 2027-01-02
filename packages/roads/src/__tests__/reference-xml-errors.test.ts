import { describe, expect, it } from "vitest";
import { createPredefinedLocationsParser } from "../predefined-locations.js";
import type { SiteTableParser } from "../site-xml.js";
import { createTravelTimeRoutesParser } from "../travel-times/routes.js";
import { text } from "./flow-fixtures.js";
import { createSiteTableParser } from "./oracle/site-table.js";
import { publicationOf } from "./reference-documents.js";

interface Case {
  about: string;
  document: string;
  /** The sites of it; null where it is no reference at all. */
  sites: string[] | null;
}
const CASES = JSON.parse(text("datex-references/cases.json")) as Case[];

/** What a document gives, `size` characters at a time; null where it is refused or gives no site. */
function read(create: () => SiteTableParser, document: string, size: number): string[] | null {
  const parser = create();
  for (let at = 0; at < document.length; at += size) parser.write(document.slice(at, at + size));
  try {
    const sites = [...parser.close().keys()];
    return sites.length > 0 ? sites : null;
  } catch {
    return null;
  }
}

describe("a site table", () => {
  // The native reader runs the same cases.
  it.each(CASES)("is taken or refused whole: $about", ({ document, sites }) => {
    for (const size of [Math.max(1, document.length), 1, 7]) {
      expect(read(createSiteTableParser, document, size)).toEqual(sites);
    }
  });
});

describe("a publication of predefined locations", () => {
  const location = (id: string) =>
    `<predefinedLocation id="${id}"><pointCoordinates><latitude>52</latitude><longitude>7</longitude></pointCoordinates></predefinedLocation>`;
  const whole = publicationOf("PredefinedLocationsPublication", location("a") + location("b"));
  const sites = (document: string) => read(createPredefinedLocationsParser, document, 50);

  it("is taken whole or not at all", () => {
    expect(sites(whole)).toEqual(["a", "b"]);
    for (const other of [
      whole.slice(0, whole.indexOf('id="b"')),
      whole.replace("http://datex2.eu/schema/2/2_0", "urn:wrong"),
      whole.replace("PredefinedLocationsPublication", "MeasurementSiteTablePublication"),
      `<!DOCTYPE a>${whole}`,
      `<root>${location("a")}</root>`,
    ]) {
      expect(sites(other)).toBeNull();
    }
  });
});

describe("a table of travel time routes", () => {
  const whole = text("ndw-travel-times/routes.xml");
  const routes = (document: string) => {
    const parser = createTravelTimeRoutesParser();
    parser.write(document);
    return parser.close().routes.size;
  };

  it("is taken whole or not at all", () => {
    expect(routes(whole)).toBeGreaterThan(0);
    for (const other of [
      whole.slice(0, whole.length * 0.9),
      whole.replaceAll("http://datex2.eu/schema/3/roadTrafficData", "urn:wrong"),
      whole.replaceAll("http://datex2.eu/schema/3/messageContainer", "urn:wrong"),
      whole.replace("MeasurementSiteTablePublication", "MeasuredDataPublication"),
    ]) {
      expect(() => routes(other)).toThrow();
    }
  });
});
