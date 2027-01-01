import { type SourceExit, withheldExits } from "@openconditions/core";
import { licenseInfo } from "./licenses.js";

/** A feed's own terms, which override its licence field by field. A key that is
 *  set, even to `null`, wins over the licence; an absent or `undefined` key
 *  defers to it. `url` and `reviewedAt` are the evidence the feed's rights rest
 *  on: the publisher's own statement of its licence or terms, and the date
 *  someone read it (see `licenseEvidence`). */
export interface FeedTerms {
  url?: string;
  reviewedAt?: string;
  /** Changed when the terms or the data behind an unchanged address change materially. */
  revision?: string;
  note?: string;
  /** A notice the publisher requires to accompany any display of its data. */
  notice?: string;
  display?: boolean | null;
  redistribution?: boolean | null;
  derivedRedistribution?: boolean | null;
  commercialUse?: boolean | null;
  attributionRequired?: boolean | null;
  changeNotice?: boolean | null;
  retention?: boolean | null;
}

/** What a feed's licence and terms declare, each grant `null` where they do not say. */
export interface EffectiveRights {
  /** Showing the data, unchanged and credited, to the users of an application. */
  display: boolean | null;
  /** Passing the source data itself on to third parties. */
  redistribution: boolean | null;
  /** Building other data or products from it, and passing those on. */
  derivedRedistribution: boolean | null;
  commercialUse: boolean | null;
  attributionRequired: boolean | null;
  /** Whether a changed or derived version must say in its credit that the data
   *  was changed. `null` where the licence has not been read for it: a
   *  consumer that changes the data then says so. */
  changeNotice: boolean | null;
  retention: boolean | null;
  shareAlike: boolean;
}

/** The rights that apply to a feed: its licence's, overridden by its own terms.
 *  Throws on a licence id the registry does not know. */
export function effectiveRights(license: string, terms: FeedTerms = {}): EffectiveRights {
  const info = licenseInfo(license);
  if (!info) throw new Error(`unknown licence "${license}"`);
  const right = (key: Exclude<keyof EffectiveRights, "shareAlike">): boolean | null =>
    terms[key] !== undefined ? terms[key] : info[key];
  return {
    display: right("display"),
    redistribution: right("redistribution"),
    derivedRedistribution: right("derivedRedistribution"),
    commercialUse: right("commercialUse"),
    attributionRequired: right("attributionRequired"),
    changeNotice: right("changeNotice"),
    retention: right("retention"),
    shareAlike: info.shareAlike,
  };
}

/**
 * Where a feed's rights rest: the publisher's own statement of the licence or
 * terms its data comes under, and the date someone read it there. A licence id
 * in the catalogue is a claim; this is what makes it a checked one.
 */
export interface LicenseEvidence {
  url: string;
  reviewedAt: string;
}

/** A feed's licence evidence, or null while its rights claim is unchecked. */
export function licenseEvidence(terms: FeedTerms | undefined): LicenseEvidence | null {
  return terms?.url && terms.reviewedAt ? { url: terms.url, reviewedAt: terms.reviewedAt } : null;
}

/** A use of a feed's data that its rights may permit. */
export type DataUse = "display" | "redistribute" | "derive" | "retain" | "commercial";

/**
 * Whether a use is permitted: `yes` when the rights grant it and rest on
 * evidence, `no` when they deny it (a denial needs no evidence to be heeded),
 * `unknown` when they do not say or the claim that they grant it is unchecked.
 */
export type Permission = "yes" | "no" | "unknown";

export type Permissions = Record<DataUse, Permission>;

/** The permission for each use, from a feed's rights and its licence evidence. */
export function permissionsOf(
  rights: EffectiveRights,
  evidence: LicenseEvidence | null,
): Permissions {
  return permissionsFrom(rights, evidence !== null);
}

/**
 * The permission for each use of data whose licence the instance declares
 * itself, such as its own crowd reports: there is no claim to check.
 */
export function declaredPermissions(rights: EffectiveRights): Permissions {
  return permissionsFrom(rights, true);
}

function permissionsFrom(rights: EffectiveRights, established: boolean): Permissions {
  const of = (grant: boolean | null): Permission =>
    grant === false ? "no" : grant === true && established ? "yes" : "unknown";
  return {
    display: of(rights.display),
    redistribute: of(rights.redistribution),
    derive: of(rights.derivedRedistribution),
    retain: of(rights.retention),
    commercial: of(rights.commercialUse),
  };
}

/** Whether what a feed declares withholds its records from the public scope,
 *  which passes the source data itself on to anyone (`SOURCE_EXITS`). */
export function isRestricted(rights: EffectiveRights, evidence: LicenseEvidence | null): boolean {
  return withholdsFromPublic(declaredPolicy({ rights, evidence }));
}

/** Whether a feed's data may be offered to a catalogue's children: redistribution,
 *  derived redistribution, commercial use and retention must all be granted. */
export function admitsCatalogChild(r: EffectiveRights): boolean {
  return (
    r.redistribution === true &&
    r.derivedRedistribution === true &&
    r.commercialUse === true &&
    r.retention === true
  );
}

/** What a source's own licence and terms declare, and the statement they rest on. */
export interface RightsDeclaration {
  rights: EffectiveRights;
  evidence: LicenseEvidence | null;
  /** The notice this declaration requires beside any display. */
  notice?: string;
}

/**
 * The terms of one resource (an endpoint) where they differ from its feed's.
 * Without a `license` it changes the feed's terms field by field. With one it
 * stands alone: neither the feed's grants nor its evidence speak for data that
 * comes under another licence.
 */
export interface ResourceTerms extends FeedTerms {
  license?: string;
}

/** What one resource of a feed declares, from the feed's terms and its own. */
export function resourceDeclaration(
  feed: { license: string; terms?: FeedTerms | undefined },
  own?: ResourceTerms,
): RightsDeclaration {
  const { license, ...overrides } = own ?? {};
  const terms = license === undefined ? { ...feed.terms, ...overrides } : overrides;
  return {
    rights: effectiveRights(license ?? feed.license, terms),
    evidence: licenseEvidence(terms),
    ...(terms.notice === undefined ? {} : { notice: terms.notice }),
  };
}

type Grant = boolean | null;

/** A grant every contributor makes: one denial denies it, one silence leaves it unknown. */
const granted = (values: readonly Grant[]): Grant =>
  values.includes(false) ? false : values.includes(null) ? null : true;

/** A duty any contributor imposes; one that does not say leaves it unknown. */
const owed = (values: readonly Grant[]): Grant =>
  values.includes(true) ? true : values.includes(null) ? null : false;

/**
 * The declaration of an output that cannot be taken apart again: the grants
 * every contributor makes and the duties any of them imposes. Its evidence is
 * the first contributor's, and none at all while one contributor has none, so
 * no grant of the whole counts as checked before each part's does.
 */
export function composeDeclarations(
  parts: readonly [RightsDeclaration, ...RightsDeclaration[]],
): RightsDeclaration {
  const each = <K extends keyof EffectiveRights>(key: K) => parts.map(({ rights }) => rights[key]);
  const notices = [...new Set(parts.flatMap(({ notice }) => notice ?? []))];
  return {
    rights: {
      display: granted(each("display")),
      redistribution: granted(each("redistribution")),
      derivedRedistribution: granted(each("derivedRedistribution")),
      commercialUse: granted(each("commercialUse")),
      retention: granted(each("retention")),
      attributionRequired: owed(each("attributionRequired")),
      changeNotice: owed(each("changeNotice")),
      shareAlike: each("shareAlike").includes(true),
    },
    evidence: parts.every(({ evidence }) => evidence !== null) ? parts[0].evidence : null,
    ...(notices.length > 0 ? { notice: notices.join("\n") } : {}),
  };
}

/** What every use of a source's data owes, whatever it is granted. */
export interface PolicyDuties {
  attributionRequired: boolean | null;
  changeNotice: boolean | null;
  shareAlike: boolean;
  /** The notices that accompany any display, each verbatim. */
  notices: readonly string[];
}

/** What a source's data may be used for, and what every use of it owes. */
export interface SourcePolicy {
  permissions: Permissions;
  duties: PolicyDuties;
}

export const DATA_USES = [
  "display",
  "redistribute",
  "derive",
  "retain",
  "commercial",
] as const satisfies readonly DataUse[];

/** The policy a declaration states. */
export function declaredPolicy({ rights, evidence, notice }: RightsDeclaration): SourcePolicy {
  return {
    permissions: permissionsOf(rights, evidence),
    duties: {
      attributionRequired: rights.attributionRequired,
      changeNotice: rights.changeNotice,
      shareAlike: rights.shareAlike,
      notices: notice === undefined ? [] : [notice],
    },
  };
}

const RANK: Record<Permission, number> = { no: 0, unknown: 1, yes: 2 };

const permissionsBy = (of: (use: DataUse) => Permission) =>
  Object.fromEntries(DATA_USES.map((use) => [use, of(use)])) as Permissions;

/** The stricter permission for each use, and the duties of both. */
function strictest(a: SourcePolicy, b: SourcePolicy): SourcePolicy {
  return {
    permissions: permissionsBy((use) =>
      RANK[a.permissions[use]] <= RANK[b.permissions[use]]
        ? a.permissions[use]
        : b.permissions[use],
    ),
    duties: {
      attributionRequired: owed([a.duties.attributionRequired, b.duties.attributionRequired]),
      changeNotice: owed([a.duties.changeNotice, b.duties.changeNotice]),
      shareAlike: a.duties.shareAlike || b.duties.shareAlike,
      notices: [...new Set([...a.duties.notices, ...b.duties.notices])],
    },
  };
}

/** The uses `a` allows more of than `b`. */
const widerUses = (a: SourcePolicy, b: SourcePolicy): DataUse[] =>
  DATA_USES.filter((use) => RANK[a.permissions[use]] > RANK[b.permissions[use]]);

/** Whether a policy withholds its source's records from the public scope. */
export const withholdsFromPublic = (policy: SourcePolicy): boolean =>
  withheldExits(policy).includes("share");

/** The exits a feed's own definition closes to its data, whatever its policy says by now. */
export const feedWithheld = (feed: {
  permissions: Permissions;
  rights: Pick<EffectiveRights, "shareAlike">;
}): SourceExit[] =>
  withheldExits({
    permissions: feed.permissions,
    duties: { shareAlike: feed.rights.shareAlike },
  });

/** A policy as the grants and duties a reader of the source is shown. */
export function policyRights({ permissions, duties }: SourcePolicy): EffectiveRights {
  const of = (use: DataUse): Grant =>
    permissions[use] === "yes" ? true : permissions[use] === "no" ? false : null;
  return {
    display: of("display"),
    redistribution: of("redistribute"),
    derivedRedistribution: of("derive"),
    commercialUse: of("commercial"),
    retention: of("retain"),
    attributionRequired: duties.attributionRequired,
    changeNotice: duties.changeNotice,
    shareAlike: duties.shareAlike,
  };
}

/**
 * Why a source's policy is what it is: `declared` as its definition stands,
 * tightened by its `terms`, by lost `evidence` or by the `operator`, or
 * `restored` by a review that covers the retained material.
 */
export const POLICY_REASONS = ["declared", "terms", "evidence", "operator", "restored"] as const;
export type PolicyReason = (typeof POLICY_REASONS)[number];

/** What the current definition would allow again and the policy still withholds. */
export interface PolicyHold {
  uses: readonly DataUse[];
  /** The definition no longer asks for share-alike, and retained material still does. */
  shareAlike: boolean;
}

/** A source's policy in force, kept while its definition comes and goes. */
export interface StandingPolicy extends SourcePolicy {
  reason: PolicyReason;
  /** Uses the operator denied; they stay denied until restored, whatever a definition grants. */
  denied: readonly DataUse[];
  /** Null while the definition asks for nothing the policy withholds. */
  hold: PolicyHold | null;
}

export interface PolicyEvent {
  /** The policy in force; undefined for a source seen for the first time. */
  standing?: StandingPolicy | undefined;
  /**
   * Every definition that names the source now, offered or not: its own, a
   * disabled one, a child its catalogue no longer approves. Empty once no
   * layer names it any more.
   */
  declared: readonly RightsDeclaration[];
  /** Whether the source was ever approved or material of it is retained. */
  history: boolean;
  /** Uses the operator denies now. */
  deny?: readonly DataUse[];
  /** The current review entry covers retained material, at the exact epoch and definition. */
  restore?: boolean;
}

export interface PolicyTransition {
  policy: StandingPolicy;
  /** What may be done with the source changed, either way; also true for a first policy. */
  changed: boolean;
  /** A use was reduced or share-alike added: public output of it has to go at once. */
  tightened: boolean;
  /** Whether outstanding reviews are spent: a use was reduced, or another hold began. */
  advances: boolean;
}

/**
 * The policy that follows `standing`: the one rule a preview foretells and a
 * commit applies. A source without history follows its definition. Material
 * already obtained keeps the stricter permission for each use and every duty,
 * so a definition that disappears, is disabled, rolled back or replaced can
 * tighten the policy and never widen it. What the definition would allow beyond
 * that is held until a review says its evidence covers the retained material.
 * Applying the same event again changes nothing.
 */
export function transitionPolicy(event: PolicyEvent): PolicyTransition {
  const { standing, declared, history } = event;
  const [first, ...rest] = declared;
  const definition =
    first === undefined
      ? undefined
      : rest.map(declaredPolicy).reduce(strictest, declaredPolicy(first));
  const denied = DATA_USES.filter(
    (use) => standing?.denied.includes(use) || event.deny?.includes(use),
  );
  const followed =
    definition === undefined
      ? (standing ?? UNDEFINED_POLICY)
      : standing !== undefined && history
        ? strictest(standing, definition)
        : definition;
  const next: SourcePolicy = {
    permissions: permissionsBy((use) => (denied.includes(use) ? "no" : followed.permissions[use])),
    duties: followed.duties,
  };
  const uses = definition ? widerUses(definition, next) : [];
  const shareAlike =
    definition !== undefined && next.duties.shareAlike && !definition.duties.shareAlike;
  // A definition that is gone asks for nothing, so what it was refused stands as it was.
  const hold = definition
    ? uses.length > 0 || shareAlike
      ? { uses, shareAlike }
      : null
    : (standing?.hold ?? null);

  if (event.restore && definition && hold) {
    return {
      policy: { ...definition, reason: "restored", denied: [], hold: null },
      changed: true,
      tightened: standing !== undefined && reduced(standing, definition).length > 0,
      advances: false,
    };
  }

  const lost = standing ? reduced(standing, next) : [];
  const changed = standing === undefined || lost.length > 0 || reduced(next, standing).length > 0;
  const bound = history || denied.length > 0;
  const reason = (): PolicyReason => {
    if (standing === undefined || !changed) {
      return event.deny?.length ? "operator" : (standing?.reason ?? "declared");
    }
    if (event.deny?.some((use) => lost.includes(use))) return "operator";
    if (lost.length === 0 || !bound) return "declared";
    const unproven = (use: DataUse | "shareAlike") =>
      use !== "shareAlike" &&
      next.permissions[use] === "unknown" &&
      declared.every(({ rights }) => rights[RIGHT_OF[use]] !== null);
    return lost.every(unproven) ? "evidence" : "terms";
  };
  return {
    policy: { ...next, reason: reason(), denied, hold },
    changed,
    tightened: lost.length > 0,
    advances: bound && (lost.length > 0 || (hold !== null && !sameHold(hold, standing?.hold))),
  };
}

/** The policy of a source no definition ever described: nothing is known to be allowed. */
const UNDEFINED_POLICY: SourcePolicy = {
  permissions: permissionsBy(() => "unknown"),
  duties: { attributionRequired: null, changeNotice: null, shareAlike: false, notices: [] },
};

const RIGHT_OF = {
  display: "display",
  redistribute: "redistribution",
  derive: "derivedRedistribution",
  retain: "retention",
  commercial: "commercialUse",
} as const satisfies Record<DataUse, keyof EffectiveRights>;

/** What `after` allows less of than `before`; taking on share-alike counts as one. */
const reduced = (before: SourcePolicy, after: SourcePolicy): (DataUse | "shareAlike")[] => [
  ...widerUses(before, after),
  ...(after.duties.shareAlike && !before.duties.shareAlike ? (["shareAlike"] as const) : []),
];

/** Whether two states hold back the same, nothing included. */
export const sameHold = (
  a: PolicyHold | null | undefined,
  b: PolicyHold | null | undefined,
): boolean =>
  a == null || b == null
    ? a == null && b == null
    : a.shareAlike === b.shareAlike &&
      a.uses.length === b.uses.length &&
      a.uses.every((use) => b.uses.includes(use));
