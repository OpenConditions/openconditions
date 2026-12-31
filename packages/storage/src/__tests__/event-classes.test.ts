import { describe, expect, it } from "vitest";
import { eventClassesFromEnv } from "../publication.js";

const read = (raw?: string) => eventClassesFromEnv({ OPENCONDITIONS_EVENT_CLASSES: raw });

describe("OPENCONDITIONS_EVENT_CLASSES", () => {
  it("names the classes that have events, situations by default", () => {
    expect(read()).toEqual(["situation"]);
    expect(read(" ")).toEqual(["situation"]);
    expect(read("none")).toEqual([]);
    expect(read("offer, situation,offer")).toEqual(["situation", "offer"]);
  });

  it.each(["observation", "situation,", "all", "none,situation"])("refuses %s", (raw) => {
    expect(() => read(raw)).toThrow(`OPENCONDITIONS_EVENT_CLASSES: "${raw}"`);
  });
});
