import { describe, expect, it } from "vitest";
import { eventClassesFromEnv } from "../publication.js";

const read = (raw?: string) => eventClassesFromEnv({ OPENCONDITIONS_EVENT_CLASSES: raw });

describe("OPENCONDITIONS_EVENT_CLASSES", () => {
  it("names the classes that have events, situations by default", () => {
    const everywhere = (recordClass: string) => ({ recordClass, sourceId: "*" });
    expect(read()).toEqual([everywhere("situation")]);
    expect(read(" ")).toEqual([everywhere("situation")]);
    expect(read("none")).toEqual([]);
    expect(read("offer, situation,offer")).toEqual([everywhere("offer"), everywhere("situation")]);
  });

  it("names the one source whose features have events", () => {
    expect(read("situation,feature:de-parking")).toEqual([
      { recordClass: "situation", sourceId: "*" },
      { recordClass: "feature", sourceId: "de-parking" },
    ]);
  });

  it.each(["observation", "situation,", "all", "none,situation", "feature:", "x:de-parking"])(
    "refuses %s",
    (raw) => {
      expect(() => read(raw)).toThrow(`OPENCONDITIONS_EVENT_CLASSES: "${raw}"`);
    },
  );
});
