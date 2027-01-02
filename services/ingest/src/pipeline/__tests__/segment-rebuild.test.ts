import { coreLog } from "@openconditions/core/server";
import { afterEach, expect, it, vi } from "vitest";
import { activateRoadGraph, beginRoadGraphRebuild } from "../graph-state.js";
import { runSegmentRebuild } from "../segment-rebuild.js";

vi.mock("../graph-state.js", () => ({
  beginRoadGraphRebuild: vi.fn(),
  activateRoadGraph: vi.fn(),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

const rebuild = (fetch: typeof globalThis.fetch) =>
  runSegmentRebuild({} as never, {
    fetch,
    now: () => "2026-10-05T00:00:00Z",
    overpassUrl: "https://example.test/",
  });

it.each([undefined, "[]"])(
  "retires graph coverage without an import failure for %s",
  async (regions) => {
    vi.stubEnv("SEGMENT_REGIONS", regions);
    const error = vi.spyOn(coreLog, "error").mockImplementation(() => {});
    const warn = vi.spyOn(coreLog, "warn").mockImplementation(() => {});
    const fetch = vi.fn();
    const result = await rebuild(fetch);
    expect(beginRoadGraphRebuild).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
    expect(activateRoadGraph).not.toHaveBeenCalled();
    expect(result).toEqual({
      graphReady: false,
      imported: 0,
      built: 0,
      encoded: 0,
      matched: 0,
      rebound: 0,
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("SEGMENT_REGIONS"));
    expect(error).not.toHaveBeenCalled();
  },
);

it("still reports a failure to retire the previous graph", async () => {
  vi.stubEnv("SEGMENT_REGIONS", "[]");
  const error = vi.spyOn(coreLog, "error").mockImplementation(() => {});
  const failure = new Error("could not update the graph");
  vi.mocked(beginRoadGraphRebuild).mockRejectedValueOnce(failure);
  expect(await rebuild(vi.fn())).toMatchObject({ graphReady: false });
  expect(error).toHaveBeenCalledWith(expect.any(String), failure);
});
