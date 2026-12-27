import { pinnedOrUnavailable, xsdEnumeration, xsdEnumerations } from "@openconditions/conformance";
import { CIFS_SCHEMA, CIFS_V2 } from "@openconditions/conformance/standards/cifs-v2";
import {
  CIFS_DIRECTIONS,
  CIFS_LANE_STATUSES,
  CIFS_ROADSIDES,
  CIFS_TYPES,
  CIFS_XSD_SUBTYPES,
} from "@openconditions/model-roads";
import { describe, expect, it } from "vitest";

/**
 * Holds OpenConditions' CIFS vocabulary declarations against the official
 * Google/Waze `cifsv2.xsd` schema pinned by SHA-256.
 */
describe("CIFS v2 schema conformance", () => {
  it("matches every enumeration declared in cifsv2.xsd", async ({ skip }) => {
    const result = await pinnedOrUnavailable(CIFS_V2);
    if ("unavailable" in result) return skip(result.unavailable);
    const elements = xsdEnumerations(result.files).filter(
      (e) => e.file === CIFS_SCHEMA && e.declaredBy === "element",
    );
    const elementEnum = (name: string) => [...xsdEnumeration(elements, name)];

    expect(elementEnum("type").sort()).toEqual([...CIFS_TYPES].sort());
    expect(
      elementEnum("subtype")
        .filter((v) => v !== "")
        .sort(),
    ).toEqual([...CIFS_XSD_SUBTYPES].sort());
    expect(elementEnum("direction").sort()).toEqual([...CIFS_DIRECTIONS].sort());
    expect(elementEnum("roadside").sort()).toEqual([...CIFS_ROADSIDES].sort());
    expect(elementEnum("status").sort()).toEqual([...CIFS_LANE_STATUSES].sort());
  }, 60_000);
});
