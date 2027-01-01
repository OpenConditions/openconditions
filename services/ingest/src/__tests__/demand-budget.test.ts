import { describe, expect, it } from "vitest";
import { DemandBudget, demandLimitsFromEnv } from "../on-demand/budget.js";

describe("the demand budget", () => {
  it("charges all it concerns or none, and says who is short and for how long", () => {
    let clock = 0;
    const demand = new DemandBudget({ callerPerMinute: 10, instancePerMinute: 15 }, () => clock);
    const read = (address?: string) => demand.forRead(address);
    expect(read("a").take(10)).toBeUndefined();
    expect(read("a").take(1)).toEqual({ by: "caller", waitSec: 6 });
    // What the instance refuses is not charged to the caller.
    expect(read("b").take(6)).toEqual({ by: "instance", waitSec: 4 });
    expect(read("b").take(5)).toBeUndefined();
    clock = 60_000;
    expect(read("b").take(10)).toBeUndefined();
    // The operator's server has no minute of its own, and shares the instance's.
    expect(read().take(6)).toMatchObject({ by: "instance" });
    expect(read().take(5)).toBeUndefined();
  });

  it("gives back what was never sent, and never more than a minute's worth", () => {
    const demand = new DemandBudget({ callerPerMinute: 4, instancePerMinute: 4 }, () => 0);
    const search = demand.forRead("a");
    expect(search.take(4)).toBeUndefined();
    search.giveBack(3);
    expect(demand.forRead("a").take(4)).toMatchObject({ by: "caller" });
    expect(demand.forRead("a").take(3)).toBeUndefined();
    search.giveBack(400);
    expect(demand.forRead("a").take(5)).toMatchObject({ by: "caller" });
  });

  it("keeps its own bound for each read", () => {
    const search = new DemandBudget().forRead("a", 3);
    expect(search.take(2)).toBeUndefined();
    expect(search.take(2)).toEqual({ by: "read" });
  });

  it("remembers a bounded number of callers", () => {
    const demand = new DemandBudget(undefined, () => 0);
    for (let i = 0; i < 10_050; i++) demand.forRead(`198.51.100.${i}`);
    expect(demand.callers).toBeLessThanOrEqual(10_000);
  });

  it("reads its limits, and keeps the default for what is none", () => {
    expect(
      demandLimitsFromEnv({
        OPENCONDITIONS_ON_DEMAND_CALLER_PER_MINUTE: "20",
        OPENCONDITIONS_ON_DEMAND_PER_MINUTE: "many",
      }),
    ).toEqual({ callerPerMinute: 20, instancePerMinute: 1024 });
  });
});
