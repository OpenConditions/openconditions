import { describe, expect, it } from "vitest";
import { endpointSchema } from "../catalog/schema.js";
import {
  composeDeclarations,
  DATA_USES,
  type DataUse,
  declaredPolicy,
  type EffectiveRights,
  type LicenseEvidence,
  type Permission,
  type PolicyEvent,
  permissionsOf,
  policyRights,
  type RightsDeclaration,
  resourceDeclaration,
  type StandingPolicy,
  transitionPolicy,
  withholdsFromPublic,
} from "../catalog/terms.js";
import { catalogFeed } from "./helpers/catalog-feed.js";

const CHECKED: LicenseEvidence = {
  url: "https://publisher.example/terms",
  reviewedAt: "2026-10-29",
};

const OPEN: EffectiveRights = {
  display: true,
  redistribution: true,
  derivedRedistribution: true,
  commercialUse: true,
  retention: true,
  attributionRequired: false,
  changeNotice: false,
  shareAlike: false,
};

const declares = (
  rights: Partial<EffectiveRights> = {},
  evidence: LicenseEvidence | null = CHECKED,
): RightsDeclaration => ({ rights: { ...OPEN, ...rights }, evidence });

/** The policy a source has after `events`, each applied to what the one before left. */
function through(...events: Omit<PolicyEvent, "standing">[]) {
  let standing: StandingPolicy | undefined;
  let epoch = 0;
  const steps = events.map((event) => {
    const step = transitionPolicy({ standing, ...event });
    standing = step.policy;
    if (step.advances) epoch += 1;
    return { ...step, epoch };
  });
  return steps.at(-1)!;
}

const approved = { history: true } as const;
const unused = { history: false } as const;
const WIDE = declares();
const NARROW = declares({ redistribution: false });

describe("the policy transition", () => {
  const RANK: Record<Permission, number> = { no: 0, unknown: 1, yes: 2 };
  const states: Permission[] = ["no", "unknown", "yes"];
  const declaration: Record<Permission, RightsDeclaration> = {
    no: declares({ redistribution: false }),
    unknown: declares({ redistribution: null }),
    yes: declares(),
  };
  const table = states.flatMap((had) =>
    [...states, undefined].flatMap((says) =>
      [true, false].flatMap((history) =>
        [true, false].flatMap((restore) =>
          [true, false].flatMap((sharedAlike) =>
            [true, false].map((denied) => ({ had, says, history, restore, sharedAlike, denied })),
          ),
        ),
      ),
    ),
  );

  it.each(table)(
    "had $had, declares $says, history $history, restore $restore, share-alike $sharedAlike, denied $denied",
    ({ had, says, history, restore, sharedAlike, denied }) => {
      const standing: StandingPolicy = {
        ...declaredPolicy(declares({ shareAlike: sharedAlike })),
        reason: "declared",
        denied: denied ? ["redistribute"] : [],
        hold: null,
      };
      standing.permissions = { ...standing.permissions, redistribute: denied ? "no" : had };
      const declared = says === undefined ? [] : [declaration[says]];
      const event = { declared, history, restore };
      const step = transitionPolicy({ standing, ...event });
      const now = step.policy.permissions.redistribute;
      const before = standing.permissions.redistribute;
      const bound = history || denied;

      if (says === undefined) {
        // A definition that is gone neither grants nor restores.
        expect(step.policy).toEqual(standing);
        expect([step.changed, step.tightened, step.advances]).toEqual([false, false, false]);
        return;
      }
      const wider = RANK[says] > RANK[before];
      const dropsShareAlike = sharedAlike && history;
      const held = (wider && bound) || dropsShareAlike;
      if (restore && held) {
        expect(now).toBe(says);
        expect(step.policy.duties.shareAlike).toBe(false);
        expect(step.policy).toMatchObject({ reason: "restored", denied: [], hold: null });
        expect(step.advances).toBe(false);
      } else {
        expect(now).toBe(bound && wider ? before : says);
        expect(step.policy.duties.shareAlike).toBe(dropsShareAlike);
        expect(step.policy.hold).toEqual(
          held
            ? { uses: wider && bound ? ["redistribute"] : [], shareAlike: dropsShareAlike }
            : null,
        );
        const lost = RANK[now] < RANK[before];
        expect(step.tightened).toBe(lost);
        expect(step.advances).toBe(bound && (lost || held));
      }
      // The same event again is no new transition, whatever it did the first time.
      const again = transitionPolicy({ standing: step.policy, ...event });
      expect(again.policy).toEqual({ ...step.policy, reason: again.policy.reason });
      expect([again.changed, again.tightened, again.advances]).toEqual([false, false, false]);
    },
  );

  it("keeps every use at the stricter of both, on its own", () => {
    const step = through(
      { ...approved, declared: [declares({ derivedRedistribution: false })] },
      { ...approved, declared: [declares({ commercialUse: null, retention: false })] },
    );
    expect(step.policy.permissions).toEqual({
      display: "yes",
      redistribute: "yes",
      derive: "no",
      retain: "no",
      commercial: "unknown",
    });
    expect(step.policy.hold).toEqual({ uses: ["derive"], shareAlike: false });
  });

  it("follows the definition of a source never approved, without an invented past", () => {
    const step = through({ ...unused, declared: [NARROW] }, { ...unused, declared: [WIDE] });
    expect(step.policy).toMatchObject({ reason: "declared", hold: null });
    expect(step.policy.permissions.redistribute).toBe("yes");
    expect(step.epoch).toBe(0);
  });

  it("counts one tightening once, however often it is applied and whatever follows", () => {
    const tighten = { ...approved, declared: [NARROW] };
    const open = { ...approved, declared: [WIDE] };
    expect(through(open, tighten).epoch).toBe(1);
    expect(through(open, tighten, tighten, tighten).epoch).toBe(1);
    // The rollback asks for the withheld use again: another hold, counted once.
    expect(through(open, tighten, open, open).epoch).toBe(2);
    expect(through(open, tighten, open, open).policy).toMatchObject({
      reason: "terms",
      hold: { uses: ["redistribute"] },
    });
  });

  it("does not let a vanished, disabled or rolled back definition widen the policy", () => {
    const open = { ...approved, declared: [WIDE] };
    const tighten = { ...approved, declared: [NARROW] };
    const gone = { ...approved, declared: [] };
    for (const later of [[gone], [gone, open], [open], [open, gone], [gone, gone, open]]) {
      const step = through(open, tighten, ...later);
      expect(step.policy.permissions.redistribute).toBe("no");
      expect(withholdsFromPublic(step.policy)).toBe(true);
    }
    // A hold that outlives its definition is the same hold when that returns.
    expect(through(open, tighten, open, gone, open).epoch).toBe(through(open, tighten, open).epoch);
  });

  it("takes the strictest of definitions that contradict each other", () => {
    const step = through({
      ...approved,
      declared: [declares({ shareAlike: true }), declares({ derivedRedistribution: null }), NARROW],
    });
    expect(step.policy.permissions).toMatchObject({ redistribute: "no", derive: "unknown" });
    expect(step.policy.duties.shareAlike).toBe(true);
    expect(step.policy.hold).toBeNull();
  });

  it("reads lost evidence as a tightening of its own kind", () => {
    const step = through(
      { ...approved, declared: [WIDE] },
      { ...approved, declared: [declares({}, null)] },
    );
    expect(step).toMatchObject({ tightened: true, advances: true, policy: { reason: "evidence" } });
    expect(new Set(Object.values(step.policy.permissions))).toEqual(new Set(["unknown"]));
    // Found again, the statement still has to cover what is held.
    const found = transitionPolicy({ standing: step.policy, ...approved, declared: [WIDE] });
    expect(found.policy.hold?.uses).toEqual([...DATA_USES]);
  });

  it("enforces an operator's denial on every entry until it is restored", () => {
    const deny: DataUse[] = ["redistribute", "derive"];
    const step = through(
      { ...unused, declared: [WIDE] },
      { ...unused, declared: [], deny },
      { ...unused, declared: [WIDE] },
    );
    expect(step.policy).toMatchObject({ reason: "operator", denied: deny, hold: { uses: deny } });
    expect(step.epoch).toBe(2);
    const restored = transitionPolicy({
      standing: step.policy,
      ...unused,
      declared: [WIDE],
      restore: true,
    });
    expect(restored.policy).toMatchObject({ reason: "restored", denied: [], hold: null });
    expect(restored.policy.permissions).toEqual(declaredPolicy(WIDE).permissions);
  });

  it("restores what the definition justifies now and no more, and only a hold", () => {
    const partly = declares({ commercialUse: false });
    const step = through(
      { ...approved, declared: [WIDE] },
      { ...approved, declared: [NARROW] },
      { ...approved, declared: [partly], restore: true },
    );
    expect(step.policy.permissions).toMatchObject({ redistribute: "yes", commercial: "no" });
    expect(step).toMatchObject({ tightened: true, changed: true });
    // With nothing held the marker says nothing.
    const plain = through({ ...approved, declared: [WIDE], restore: true });
    expect(plain.policy).toMatchObject({ reason: "declared", hold: null });
  });

  it("keeps every duty, and holds no feed for a reworded notice", () => {
    const step = through(
      { ...approved, declared: [{ ...declares({ attributionRequired: true }), notice: "Old." }] },
      { ...approved, declared: [{ ...declares({ changeNotice: true }), notice: "New." }] },
    );
    expect(step.policy.duties).toEqual({
      attributionRequired: true,
      changeNotice: true,
      shareAlike: false,
      notices: ["Old.", "New."],
    });
    expect(step.policy.hold).toBeNull();
    expect(step.epoch).toBe(0);
  });
});

describe("rights composed from several resources", () => {
  const feed = {
    license: "CC-BY-4.0",
    terms: { url: "https://publisher.example/locations", reviewedAt: "2026-10-29" },
  };

  it("grants what every resource grants and owes what any of them asks", () => {
    const whole = composeDeclarations([
      resourceDeclaration(feed),
      resourceDeclaration(feed, { commercialUse: false }),
      resourceDeclaration(feed, {
        license: "ODbL-1.0",
        url: "https://tariffs.example/licence",
        reviewedAt: "2026-10-30",
      }),
    ]);
    expect(whole.rights).toMatchObject({
      redistribution: true,
      commercialUse: false,
      attributionRequired: true,
      changeNotice: true,
      shareAlike: true,
    });
    expect(whole.evidence).toEqual({
      url: "https://publisher.example/locations",
      reviewedAt: "2026-10-29",
    });
  });

  it("does not lend a resource of another licence the feed's grants or evidence", () => {
    const tariffs = resourceDeclaration(
      { ...feed, terms: { ...feed.terms, commercialUse: true } },
      { license: "NOASSERTION", note: "the operator's tariff page names no licence" },
    );
    expect(tariffs.evidence).toBeNull();
    expect(tariffs.rights.commercialUse).toBeNull();
    const whole = composeDeclarations([resourceDeclaration(feed), tariffs]);
    expect(withholdsFromPublic(declaredPolicy(whole))).toBe(true);
    // A field-by-field override rests on the feed's own statement.
    const denied = resourceDeclaration(feed, { retention: false });
    expect(permissionsOf(denied.rights, denied.evidence)).toMatchObject({
      redistribute: "yes",
      retain: "no",
    });
  });

  it("counts a grant as checked only where every part's is, use by use", () => {
    const grants = [true, false, null];
    const stated = [CHECKED, null];
    for (const a of grants)
      for (const b of grants)
        for (const ea of stated)
          for (const eb of stated) {
            const parts = [declares({ display: a }, ea), declares({ display: b }, eb)] as const;
            const whole = declaredPolicy(composeDeclarations([...parts])).permissions.display;
            const alone = parts.map((p) => permissionsOf(p.rights, p.evidence).display);
            const expected = alone.includes("no") ? "no" : alone.every((p) => p === "yes");
            expect(whole).toBe(expected === "no" ? "no" : expected ? "yes" : "unknown");
          }
  });

  it("reaches a loaded feed from its endpoints, reference data included", () => {
    const main = { url: "https://example.test/locations", cadenceSec: 86_400 };
    const terms = feed.terms;
    const charging = (own: object) =>
      catalogFeed({
        license: feed.license,
        terms,
        endpoints: {
          main,
          sites: { ...main, decoder: "sites" },
          tariffs: { url: "https://tariffs.example/file", cadenceSec: 3600, terms: own },
        },
      });
    expect(charging({ url: terms.url, commercialUse: false })).toMatchObject({
      restricted: false,
      evidence: terms,
      permissions: { redistribute: "yes", commercial: "no" },
    });
    expect(charging({ license: "NOASSERTION", note: "states nothing" })).toMatchObject({
      restricted: true,
      evidence: null,
      permissions: { redistribute: "unknown" },
    });
  });

  it("needs a basis for a resource's terms as for a feed's", () => {
    const endpoint = { url: "https://example.test/tariffs", cadenceSec: 60 };
    const accepts = (terms: object) => endpointSchema.safeParse({ ...endpoint, terms }).success;
    expect(accepts({ license: "ODbL-1.0", url: "https://example.test/licence" })).toBe(true);
    expect(accepts({ license: "ODbL-1.0" })).toBe(false);
    expect(accepts({ note: "n", reviewedAt: "2026-10-29" })).toBe(false);
    expect(accepts({ note: "n", licence: "ODbL-1.0" })).toBe(false);
  });

  it("shows a policy as rights again", () => {
    expect(policyRights(declaredPolicy(declares({ commercialUse: null, display: false })))).toEqual(
      { ...OPEN, commercialUse: null, display: false },
    );
  });
});
