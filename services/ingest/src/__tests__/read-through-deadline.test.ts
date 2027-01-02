import { productionRegistry } from "@openconditions/model-registry";
import { expect, test, vi } from "vitest";
import { type CellOutcome, wantCell } from "../on-demand/fetch-cell.js";
import { readThrough } from "../on-demand/read-through.js";
import { InFlight } from "../shutdown.js";
import { repoFeed } from "./helpers/catalog.js";
import { interactive } from "./helpers/on-demand.js";
import { stubAuthority } from "./helpers/stub-authority.js";

vi.mock("../on-demand/fetch-cell.js", () => ({ wantCell: vi.fn() }));

test("the read deadline covers slow ledgers and already-running fetches together", async () => {
  vi.useFakeTimers();
  let finish!: (outcome: CellOutcome) => void;
  const late = new Promise<CellOutcome>((resolve) => {
    finish = resolve;
  });
  const inFlight = new InFlight();
  const feeds = ["de-tankerkoenig-fuel", "osm-fuel"].map(repoFeed);
  const sql = async (_: TemplateStringsArray, id: string) => {
    if (id === "osm-fuel") await new Promise((resolve) => setTimeout(resolve, 4000));
    return [];
  };
  const leave = vi.fn();
  vi.mocked(wantCell).mockReturnValue({ outcome: late, leave });
  try {
    const reported = vi.fn();
    void readThrough(
      sql as never,
      { feeds },
      {
        bbox: [13.438, 52.528, 13.443, 52.533],
        class: "feature",
        kinds: ["fuel_station"],
        ...interactive(...feeds),
      },
      {
        authority: stubAuthority(),
        now: () => new Date(),
        registry: productionRegistry(),
        fetch: vi.fn(),
        instanceId: "test.local",
        deadlineMs: 3000,
        inFlight,
      },
    ).then(reported);
    await vi.advanceTimersByTimeAsync(2999);
    expect(wantCell).toHaveBeenCalledOnce();
    expect(reported).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(reported).toHaveBeenCalledWith({
      partial: true,
      sources: [
        { id: "de-tankerkoenig-fuel", complete: false, reason: "deadline", action: "retry" },
        { id: "osm-fuel", complete: false, reason: "deadline", action: "retry" },
      ],
    });
    const stopped = vi.fn();
    void inFlight.done.then(stopped);
    await vi.advanceTimersByTimeAsync(1000);
    expect(stopped).not.toHaveBeenCalled();
    expect(wantCell).toHaveBeenCalledOnce();
    finish("complete");
    await inFlight.done;
    expect(stopped).toHaveBeenCalledOnce();
  } finally {
    finish("complete");
    vi.useRealTimers();
  }
});
