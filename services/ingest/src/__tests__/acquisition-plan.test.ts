import {
  type Catalog,
  effectiveRights,
  permissionsOf,
  resolveEndpointUrls,
  withholdsFromPublic,
} from "@openconditions/ingest-framework";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { logAcquisition } from "../acquisition/log.js";
import { isPermitted } from "../acquisition/permit.js";
import {
  demandOf,
  nextApproval,
  nextState,
  planAcquisition,
  policySteps,
  requiredReview,
  standingPolicies,
} from "../acquisition/plan.js";
import {
  claimableFeeds,
  osmMaxspeedEnabled,
  readSelection,
  requestedFeedsFromEnv,
  reviewableFeeds,
  workerFeedsFromEnv,
} from "../acquisition/selection.js";
import { type Approval, NO_STATE, type StoredState } from "../acquisition/stored.js";
import { loadIngestCatalog } from "../domains.js";

const INSTANCE = "plan.example.org";
const FEEDS = "OPENCONDITIONS_INGEST_FEEDS";
const WORKER = "OPENCONDITIONS_INGEST_WORKER_FEEDS";
const ROLE = "OPENCONDITIONS_INGEST_ROLE";

let catalog: Catalog;
beforeAll(async () => {
  catalog = await loadIngestCatalog({});
});

type Approvals = ReadonlyMap<string, Approval>;
const NONE: Approvals = new Map();

/** The entries that approve `ids` under `approvals`, as feed-review prints them. */
const reviewed = (ids: string[], approvals: Approvals = NONE, from = catalog) => {
  const feeds = reviewableFeeds(from, INSTANCE);
  return ids
    .map((id) => `${id}@${requiredReview(approvals.get(id), feeds.get(id)!.fingerprint)}`)
    .join(",");
};

/** One start of the primary: its plan and the approvals it leaves behind. */
function start(env: NodeJS.ProcessEnv, stored: Approvals = NONE, from = catalog) {
  const selection = readSelection(from, INSTANCE, env);
  const before = { ...NO_STATE, approvals: stored };
  const next = nextState(selection, before);
  const plan = planAcquisition(selection, next.approvals, standingPolicies(before, next));
  return { plan, approvals: next.approvals, selection };
}

const ids = (feeds: readonly { id: string }[]) => feeds.map((f) => f.id);

describe("the configured selection", () => {
  it("keeps the approved Overpass addresses until another review, including a changed settings file", () => {
    const id = "osm-parking";
    const env = { OVERPASS_URLS: "https://local.example.org/one,https://second.example.org" };
    const candidate = reviewableFeeds(catalog, INSTANCE, env).get(id)!;
    const value = `${id}@${requiredReview(undefined, candidate.fingerprint)}`;
    const { plan, approvals } = start({ ...env, [FEEDS]: value });
    expect(plan.decisions.get(id)?.description?.["destinations"]).toEqual([
      "local.example.org",
      "second.example.org",
    ]);
    const changed = { OVERPASS_URLS: "https://local.example.org/two" };
    expect(resolveEndpointUrls(plan.onDemand[0]!, "main", changed)).toEqual([
      "https://local.example.org/one/api/interpreter",
      "https://second.example.org/api/interpreter",
    ]);
    for (const settings of [changed, {}, { OVERPASS_URL: "https://third.example.org" }]) {
      const next = start({ ...settings, [FEEDS]: value }, approvals);
      expect(next.plan.onDemand).toEqual([]);
      expect(next.plan.decisions.get(id)?.state).toBe("review_required");
    }
  });

  it("is empty when unset, empty or blank", () => {
    for (const value of [undefined, "", "  ", " , ,"]) {
      const { plan } = start(value === undefined ? {} : { [FEEDS]: value });
      expect([plan.bulk, plan.onDemand, plan.delegated, plan.baseline]).toEqual([[], [], [], []]);
      expect(plan.maxspeedSources).toEqual([]);
    }
  });

  it("reads reviewed and bare entries", () => {
    expect(
      requestedFeedsFromEnv({ [FEEDS]: " fr-irve-charging@r1.0.ab12 , nl-ndw-flow " }),
    ).toEqual([{ id: "fr-irve-charging", review: "r1.0.ab12" }, { id: "nl-ndw-flow" }]);
    expect(requestedFeedsFromEnv({ [FEEDS]: "nl-ndw-flow@r1.3.ab12+retained" })).toEqual([
      { id: "nl-ndw-flow", review: "r1.3.ab12", retained: true },
    ]);
    expect(workerFeedsFromEnv({ [WORKER]: "nl-ndw-flow, nl-ndw-charging" })).toEqual([
      "nl-ndw-flow",
      "nl-ndw-charging",
    ]);
  });

  it.each([
    ["*", /feed-review/],
    ["fr-*", /feed-review/],
    ["fr-irve-charging@*", /not a review/],
    ["fr-irve-charging@yes", /not a review/],
    ["fr-irve-charging@", /not a review/],
    ["fr-irve-charging@+retained", /not a review/],
    ["fr-irve-charging@r1.0.ab+kept", /not a review/],
    ["FR-IRVE", /not a feed id/],
    ["roads/nl-ndw-flow", /not a feed id/],
    ["nl-ndw-flow,nl-ndw-flow@r1.0.ab", /twice/],
  ])("refuses %s at the start", (value, message) => {
    expect(() => requestedFeedsFromEnv({ [FEEDS]: value })).toThrow(message);
  });

  it("refuses a pattern in the worker list", () => {
    expect(() => workerFeedsFromEnv({ [WORKER]: "nl-*" })).toThrow(/feed-review/);
  });

  it("turns the speed limit lookup on by true alone", () => {
    const on = (value?: string) =>
      osmMaxspeedEnabled(
        value === undefined ? {} : { OPENCONDITIONS_OSM_MAXSPEED_FALLBACK: value },
      );
    expect([undefined, "", "1", "on", "false", "ture"].map(on)).toEqual(Array(6).fill(false));
    expect(on(" True ")).toBe(true);
  });
});

describe("the plan", () => {
  it("contacts nothing for a bare id, and the whole reviewed feed for an entry", () => {
    const bare = start({ [FEEDS]: "fr-irve-charging" });
    expect(bare.plan.bulk).toEqual([]);
    expect(bare.approvals.size).toBe(0);
    expect(bare.plan.decisions.get("fr-irve-charging")).toMatchObject({
      state: "review_required",
      requested: true,
      required: reviewed(["fr-irve-charging"]),
    });
    const { plan } = start({ [FEEDS]: reviewed(["fr-irve-charging"]) });
    expect(ids(plan.bulk)).toEqual(["fr-irve-charging"]);
    expect(plan.bulk.every(isPermitted)).toBe(true);
    // Neither the operator's Overpass feeds nor anything beside the selection.
    expect(plan.onDemand).toEqual([]);
    expect(plan.baseline).toEqual([]);
  });

  it("keeps the whole catalogue for metadata and hands none of it out as approved", () => {
    const { plan } = start({ [FEEDS]: reviewed(["fr-irve-charging"]) });
    expect(plan.catalog.feeds).toHaveLength(catalog.feeds.length);
    expect(plan.catalog.feeds.some(isPermitted)).toBe(false);
  });

  it("refuses a review of another instance", () => {
    const other = reviewableFeeds(catalog, "other.example.org").get("fr-irve-charging")!;
    const { plan } = start({
      [FEEDS]: `fr-irve-charging@${requiredReview(undefined, other.fingerprint)}`,
    });
    expect(plan.bulk).toEqual([]);
  });

  it("separates on-demand reads from polls", () => {
    const { plan } = start({ [FEEDS]: reviewed(["osm-charging", "fr-irve-charging"]) });
    expect(ids(plan.onDemand)).toEqual(["osm-charging"]);
    expect(ids(plan.bulk)).toEqual(["fr-irve-charging"]);
  });

  it("goes on without a feed that is misspelt, gone, disabled or a registry", () => {
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const { plan } = start(
      {
        [FEEDS]: `${reviewed(["fr-irve-charging"])},fr-irve-chargign,xx-old-events@r1.2.ab,ca-eccc-alerts,us-wzdx-events`,
      },
      new Map([["xx-old-events", { epoch: 2, review: "r1.ab", reviewed: {}, delegated: false }]]),
    );
    expect(ids(plan.bulk)).toEqual(["fr-irve-charging"]);
    expect(plan.decisions.get("fr-irve-chargign")).toMatchObject({ state: "unknown" });
    expect(plan.decisions.get("ca-eccc-alerts")).toMatchObject({ state: "disabled" });
    expect(plan.decisions.get("us-wzdx-events")).toMatchObject({ state: "unavailable" });
    logAcquisition(plan, log);
    const errors = log.error.mock.calls.flat().join("\n");
    expect(errors).toMatch(/fr-irve-chargign matches no feed/);
    expect(errors).toMatch(/xx-old-events is no longer in the catalogue/);
    expect(log.warn.mock.calls.flat().join("\n")).toMatch(/ca-eccc-alerts: selected, and disabled/);
  });

  it("refreshes Fintraffic's own free-flow speeds for its approved flow feed only", () => {
    expect(start({ [FEEDS]: reviewed(["fi-digitraffic-events"]) }).plan.baseline).toEqual([]);
    const own = start({ [FEEDS]: reviewed(["fi-fintraffic-flow"]) });
    expect(ids(own.plan.baseline)).toEqual(["fi-fintraffic-flow"]);
    const delegated = start({
      [FEEDS]: reviewed(["fi-fintraffic-flow"]),
      [WORKER]: "fi-fintraffic-flow",
    });
    expect(delegated.plan.bulk).toEqual([]);
    expect(ids(delegated.plan.baseline)).toEqual(["fi-fintraffic-flow"]);
  });

  it("names the sensors' sources of the speed limit lookup only once it is on", () => {
    const env = {
      [FEEDS]: reviewed(["fi-fintraffic-flow", "nl-ndw-flow"]),
      [WORKER]: "nl-ndw-flow",
    };
    expect(start(env).plan.maxspeedSources).toEqual([]);
    expect(
      start({ ...env, OPENCONDITIONS_OSM_MAXSPEED_FALLBACK: "true" }).plan.maxspeedSources,
    ).toEqual(["fi-fintraffic-flow", "nl-ndw-flow"]);
  });
});

describe("the assignment to a worker", () => {
  const list = ["fr-irve-charging", "nl-ndw-flow"];
  const env = () => ({ [FEEDS]: reviewed(list), [WORKER]: "nl-ndw-flow" });

  it("gives each approved bulk feed to exactly one process", () => {
    const primary = start(env());
    expect(ids(primary.plan.bulk)).toEqual(["fr-irve-charging"]);
    expect(ids(primary.plan.delegated)).toEqual(["nl-ndw-flow"]);
    expect(ids(claimableFeeds(primary.selection))).toEqual(["fr-irve-charging"]);
    const worker = start({ ...env(), [ROLE]: "heavy" });
    expect(ids(worker.plan.bulk)).toEqual(["nl-ndw-flow"]);
    expect(ids(claimableFeeds(worker.selection))).toEqual(["nl-ndw-flow"]);
    expect([worker.plan.onDemand, worker.plan.baseline]).toEqual([[], []]);
  });

  it("leaves the primary to settle everything but what the worker polls", () => {
    expect(start(env()).plan.scope).toEqual({ except: ["nl-ndw-flow"] });
    expect(start({ ...env(), [ROLE]: "heavy" }).plan.scope).toEqual({ only: ["nl-ndw-flow"] });
    // Nobody polls a delegated feed that awaits its review.
    expect(start({ [FEEDS]: "nl-ndw-flow", [WORKER]: "nl-ndw-flow" }).plan.scope).toEqual({
      except: [],
    });
    expect(start({}).plan.scope).toEqual({ except: [] });
  });

  it("refuses a worker without a list, and lists that contradict each other", () => {
    expect(() => start({ [ROLE]: "heavy", [FEEDS]: reviewed(list) })).toThrow(WORKER);
    expect(() => start({ [FEEDS]: "", [WORKER]: "nl-ndw-flow" })).toThrow(/does not select/);
    expect(() => start({ [FEEDS]: "osm-charging", [WORKER]: "osm-charging" })).toThrow(/on-demand/);
  });
});

describe("the approval of a feed over time", () => {
  const A = "r1.aaaaaaaaaaaaaaaaaaaa";
  const B = "r1.bbbbbbbbbbbbbbbbbbbb";
  const at = (epoch: number, f: string) => f.replace("r1.", `r1.${epoch}.`);

  it("stands over unchanged restarts", () => {
    const first = nextApproval(undefined, { fingerprint: A, review: at(0, A) });
    expect(first).toEqual({ epoch: 0, review: A });
    expect(nextApproval(first, { fingerprint: A, review: at(0, A) })).toEqual(first);
  });

  it("ends once for a feed removed, deselected, revoked or changed", () => {
    const approved = { epoch: 4, review: A };
    for (const offered of [
      undefined,
      { fingerprint: A },
      { fingerprint: A, review: at(3, A) },
      { fingerprint: B, review: at(4, A) },
    ]) {
      const ended = nextApproval(approved, offered);
      expect(ended).toEqual({ epoch: 5, review: null });
      expect(nextApproval(ended, offered)).toEqual(ended);
    }
  });

  it("is not revived by going back to the old catalogue or configuration", () => {
    let state = nextApproval(undefined, { fingerprint: A, review: at(0, A) });
    state = nextApproval(state, { fingerprint: B, review: at(0, A) });
    state = nextApproval(state, { fingerprint: A, review: at(0, A) });
    expect(state).toEqual({ epoch: 1, review: null });
    expect(requiredReview(state, A)).toBe(at(1, A));
  });

  it("moves to foretold content in one start", () => {
    const approved = { epoch: 0, review: A };
    const foretold = requiredReview(approved, B);
    expect(foretold).toBe(at(1, B));
    expect(nextApproval(approved, { fingerprint: B, review: foretold })).toEqual({
      epoch: 1,
      review: B,
    });
    // Configured before the new release is there, it approves nothing yet and still works after.
    const early = nextApproval(approved, { fingerprint: A, review: foretold });
    expect(early).toEqual({ epoch: 1, review: null });
    expect(nextApproval(early, { fingerprint: B, review: foretold })).toEqual({
      epoch: 1,
      review: B,
    });
  });

  it("foretells the standing value for a feed that is approved", () => {
    expect(requiredReview({ epoch: 2, review: A }, A)).toBe(at(2, A));
    expect(requiredReview({ epoch: 2, review: null }, A)).toBe(at(2, A));
    expect(requiredReview(undefined, A)).toBe(at(0, A));
  });
});

describe("a catalogue change", () => {
  const edit = (id: string, change: (feed: Catalog["feeds"][number]) => object): Catalog => ({
    ...catalog,
    feeds: catalog.feeds.map((f) => (f.id === id ? { ...f, ...change(f) } : f)),
  });

  it("pauses only the feed whose tariff provider changed, and says what changed", () => {
    const env = { [FEEDS]: reviewed(["fr-irve-charging", "fi-digitraffic-events"]) };
    const first = start(env);
    const moved = edit("fr-irve-charging", (f) => ({
      endpoints: {
        ...f.endpoints,
        tariffs: { ...f.endpoints["tariffs"]!, url: "https://tariffs.example.org/all.csv" },
      },
    }));
    const second = start(env, first.approvals, moved);
    expect(ids(second.plan.bulk)).toEqual(["fi-digitraffic-events"]);
    const decision = second.plan.decisions.get("fr-irve-charging")!;
    expect(decision.state).toBe("review_required");
    expect(decision.changes?.map((c) => c.field)).toEqual([
      "destinations",
      "resources.tariffs.from",
    ]);
    // Back on the old release the old entry stays spent; the shown one works.
    const back = start(env, second.approvals);
    expect(ids(back.plan.bulk)).toEqual(["fi-digitraffic-events"]);
    const again = `${back.plan.decisions.get("fr-irve-charging")!.required},${reviewed(["fi-digitraffic-events"])}`;
    expect(ids(start({ [FEEDS]: again }, back.approvals).plan.bulk).sort()).toEqual([
      "fi-digitraffic-events",
      "fr-irve-charging",
    ]);
  });

  it("carries on through a cosmetic one", () => {
    const env = { [FEEDS]: reviewed(["fr-irve-charging"]) };
    const first = start(env);
    const renamed = edit("fr-irve-charging", () => ({ name: "IRVE", cadenceSec: 60 }));
    const second = start(env, first.approvals, renamed);
    expect(ids(second.plan.bulk)).toEqual(["fr-irve-charging"]);
    expect(second.approvals).toEqual(first.approvals);
  });

  it("ends the approval of a feed it disables, and of one the operator drops for a while", () => {
    const env = { [FEEDS]: reviewed(["fr-irve-charging"]) };
    const first = start(env);
    const irve = catalog.feeds.find((f) => f.id === "fr-irve-charging")!;
    const without: Catalog = {
      ...catalog,
      feeds: catalog.feeds.filter((f) => f !== irve),
      disabled: [...catalog.disabled, { ...irve, disabled: { reason: "x", since: "2026-12-30" } }],
    };
    const disabled = start(env, first.approvals, without);
    expect(disabled.plan.decisions.get(irve.id)?.state).toBe("disabled");
    expect(start(env, disabled.approvals).plan.bulk).toEqual([]);
    const dropped = start({}, first.approvals);
    expect(start(env, dropped.approvals).plan.bulk).toEqual([]);
  });
});

describe("a use withdrawn from a feed with material", () => {
  const ID = "fr-irve-charging";
  const OTHER = "fi-digitraffic-events";
  /** The catalogue whose IRVE terms are `terms` over the ones it has. */
  const stating = (terms: object): Catalog => ({
    ...catalog,
    feeds: catalog.feeds.map((f) =>
      f.id === ID
        ? {
            ...f,
            terms: { ...f.terms, ...terms },
            rights: effectiveRights(f.license, { ...f.terms, ...terms }),
            permissions: permissionsOf(
              effectiveRights(f.license, { ...f.terms, ...terms }),
              f.evidence,
            ),
          }
        : f,
    ),
  });
  const narrow = () => stating({ redistribution: false });

  /** One start over the whole stored state, policies included, and what it leaves. */
  function boot(env: NodeJS.ProcessEnv, stored: StoredState, from = catalog) {
    const selection = readSelection(from, INSTANCE, env);
    const next = nextState(selection, stored);
    const policies = standingPolicies(stored, next);
    return {
      plan: planAcquisition(selection, next.approvals, policies),
      state: {
        ...stored,
        approvals: next.approvals,
        policies: new Map(
          [...policies].map(([id, policy]) => [
            id,
            { policy, restricted: withholdsFromPublic(policy), since: new Date() },
          ]),
        ),
      },
    };
  }
  /** The entry `feed-review --retained` gives for the feed. */
  const repair = (stored: StoredState, from = catalog) => {
    const step = policySteps(from, stored).get(ID)!;
    const { fingerprint } = reviewableFeeds(from, INSTANCE).get(ID)!;
    return `${ID}@${requiredReview(stored.approvals.get(ID), fingerprint, demandOf(step))}`;
  };
  const epochOf = ({ state }: { state: StoredState }) => state.approvals.get(ID)?.epoch;
  const held = () => {
    const first = boot({ [FEEDS]: reviewed([ID, OTHER]) }, NO_STATE);
    const tightened = boot({ [FEEDS]: reviewed([ID, OTHER]) }, first.state, narrow());
    return boot({ [FEEDS]: reviewed([ID, OTHER]) }, tightened.state);
  };

  it("counts the tightening once and lets the feed go on under its narrower terms", () => {
    const env = { [FEEDS]: reviewed([ID]) };
    const first = boot(env, NO_STATE);
    const tightened = boot(env, first.state, narrow());
    expect(tightened.plan.bulk).toEqual([]);
    expect(epochOf(tightened)).toBe(1);
    expect(epochOf(boot(env, tightened.state, narrow()))).toBe(1);
    // Nothing is held: the definition asks for no more than the policy allows.
    const { required, held } = tightened.plan.decisions.get(ID)!;
    expect(held).toBeUndefined();
    const again = boot({ [FEEDS]: required! }, tightened.state, narrow());
    expect(ids(again.plan.bulk)).toEqual([ID]);
    expect(again.plan.bulk[0]).toMatchObject({
      restricted: true,
      rights: { redistribution: false },
      permissions: { redistribute: "no" },
    });
  });

  it("holds the use through a rollback, and offers no value that approves the feed", () => {
    const back = held();
    expect(epochOf(back)).toBe(2);
    expect(ids(back.plan.bulk)).toEqual([OTHER]);
    const decision = back.plan.decisions.get(ID)!;
    expect(decision).toMatchObject({
      state: "review_required",
      held: { uses: ["redistribute"], shareAlike: false, reason: "terms" },
    });
    expect(decision.required).toBeUndefined();
    expect(JSON.stringify([...back.plan.decisions.values()])).not.toContain("+retained");
    // An ordinary review of the right content and epoch does not lift it, nor does time.
    const { fingerprint } = reviewableFeeds(catalog, INSTANCE).get(ID)!;
    const ordinary = `${ID}@${requiredReview({ epoch: 2, review: null }, fingerprint)}`;
    const refused = boot({ [FEEDS]: ordinary }, back.state);
    expect(refused.plan.bulk).toEqual([]);
    expect(epochOf(refused)).toBe(2);
    expect(refused.state.policies.get(ID)?.policy.permissions.redistribute).toBe("no");
  });

  it("restores it with the marked entry of that epoch alone, for good", () => {
    const back = held();
    const entry = repair(back.state);
    expect(entry).toMatch(/^fr-irve-charging@r1\.2\.[0-9a-f]{20}\+retained$/);
    const env = { [FEEDS]: entry };
    const restored = boot(env, back.state);
    expect(ids(restored.plan.bulk)).toEqual([ID]);
    expect(restored.state.policies.get(ID)?.policy).toMatchObject({
      reason: "restored",
      hold: null,
      permissions: { redistribute: "yes" },
    });
    // The marker stays configured and means nothing more: restarts change nothing.
    const restarted = boot(env, restored.state);
    expect(ids(restarted.plan.bulk)).toEqual([ID]);
    expect(epochOf(restarted)).toBe(2);
    // The same words do not lift the next hold.
    const tightened = boot(env, restarted.state, narrow());
    const heldAgain = boot(env, tightened.state);
    expect(heldAgain.plan.bulk).toEqual([]);
    expect(epochOf(heldAgain)).toBe(4);
  });

  it("does not mistake the marker of another epoch or definition for the one asked for", () => {
    const back = held();
    const entry = repair(back.state);
    for (const wrong of [
      entry.replace("@r1.2.", "@r1.1."),
      entry.replace(/[0-9a-f]\+retained$/, (m) => `${m[0] === "0" ? "1" : "0"}+retained`),
    ]) {
      const state = boot({ [FEEDS]: wrong }, back.state).state;
      expect(state.policies.get(ID)?.policy.permissions.redistribute).toBe("no");
    }
  });

  it("foretells the entry before the start that begins the hold", () => {
    const first = boot({ [FEEDS]: reviewed([ID]) }, NO_STATE);
    const tightened = boot({ [FEEDS]: reviewed([ID]) }, first.state, narrow());
    const restored = boot({ [FEEDS]: repair(tightened.state) }, tightened.state);
    expect(ids(restored.plan.bulk)).toEqual([ID]);
    expect(epochOf(restored)).toBe(2);
  });

  it("keeps the restriction of a feed that is dropped, disabled or no longer defined", () => {
    const env = { [FEEDS]: reviewed([ID]) };
    const tightened = boot(env, boot(env, NO_STATE).state, narrow());
    const irve = catalog.feeds.find((f) => f.id === ID)!;
    const rest = catalog.feeds.filter((f) => f !== irve);
    const sources = catalog.sources.filter((f) => f.id !== ID);
    const gone: Catalog = { ...catalog, feeds: rest, sources };
    const disabled: Catalog = {
      ...gone,
      disabled: [...catalog.disabled, { ...irve, disabled: { reason: "x", since: "2026-12-30" } }],
    };
    for (const [selection, from] of [
      [{}, catalog],
      [env, gone],
      [env, disabled],
    ] as const) {
      const next = boot(selection, tightened.state, from);
      expect(next.state.policies.get(ID)?.policy.permissions.redistribute).toBe("no");
      expect(next.plan.bulk).toEqual([]);
      expect(boot(env, next.state).plan.decisions.get(ID)?.held?.uses).toEqual(["redistribute"]);
    }
  });

  it("invents no past for a feed never approved", () => {
    const seen = boot({}, NO_STATE, narrow());
    expect(seen.state.policies.get(ID)?.policy.permissions.redistribute).toBe("no");
    const wider = boot({ [FEEDS]: reviewed([ID]) }, seen.state);
    expect(ids(wider.plan.bulk)).toEqual([ID]);
    // Unless something of it is kept all the same.
    const kept = boot({ [FEEDS]: reviewed([ID]) }, { ...seen.state, material: new Set([ID]) });
    expect(kept.plan.bulk).toEqual([]);
    expect(kept.plan.decisions.get(ID)?.held?.uses).toEqual(["redistribute"]);
  });
});

describe("the authority a rolling replacement must share", () => {
  const env = () => ({
    [FEEDS]: reviewed(["fr-irve-charging", "osm-charging", "nl-ndw-flow"]),
    [WORKER]: "nl-ndw-flow",
  });
  const authority = (over: NodeJS.ProcessEnv = {}, stored = NONE) =>
    start({ ...env(), ...over }, stored).plan.authority;

  it("is the same for the same configuration, before and after the first start", () => {
    expect(authority({}, start(env()).approvals)).toBe(authority());
  });

  it.each<[string, () => NodeJS.ProcessEnv]>([
    ["the on-demand feeds", () => ({ [FEEDS]: reviewed(["fr-irve-charging", "nl-ndw-flow"]) })],
    ["the assignment", () => ({ [WORKER]: "" })],
    ["the speed limit lookup", () => ({ OPENCONDITIONS_OSM_MAXSPEED_FALLBACK: "true" })],
    ["the road graph import", () => ({ SEGMENT_REGIONS: "[]" })],
    ["a feed awaiting review", () => ({ [FEEDS]: `${env()[FEEDS]},fi-digitraffic-events` })],
  ])("differs with %s", (_what, over) => {
    expect(authority(over())).not.toBe(authority());
  });

  it("differs with the approval epoch", () => {
    const ended = start({}, start(env()).approvals).approvals;
    expect(authority({}, ended)).not.toBe(authority());
  });
});
