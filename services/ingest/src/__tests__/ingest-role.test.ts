import { describe, expect, it } from "vitest";
import { ingestRoleFromEnv } from "../ingest-role.js";

describe("ingestRoleFromEnv", () => {
  it("is the primary unless the environment says feeds", () => {
    expect(ingestRoleFromEnv({})).toBe("primary");
    expect(ingestRoleFromEnv({ OPENCONDITIONS_INGEST_ROLE: "" })).toBe("primary");
    expect(ingestRoleFromEnv({ OPENCONDITIONS_INGEST_ROLE: "primary" })).toBe("primary");
    expect(ingestRoleFromEnv({ OPENCONDITIONS_INGEST_ROLE: " Heavy " })).toBe("heavy");
  });

  it("fails on any other value", () => {
    expect(() => ingestRoleFromEnv({ OPENCONDITIONS_INGEST_ROLE: "feeds" })).toThrow(
      /OPENCONDITIONS_INGEST_ROLE/,
    );
  });
});
