import type { HeldUse } from "../acquisition/plan.js";
import type { RequestPlan } from "../acquisition/requests.js";
import type { ReviewDescription } from "../acquisition/review.js";
import type { HoldReason } from "../capacity/reservations.js";
import type { CredentialGap } from "../credentials/source.js";
import type { AccountStanding } from "../instance/accounts.js";
import type { Difference } from "../instance/difference.js";
import type { FeedDetail, FeedView } from "../instance/feeds.js";
import type { RetainedImpact, RetainedMaterial } from "../instance/material.js";
import type {
  Blocker,
  FeedPreview,
  OutputsPreview,
  Preview,
  ReleasePreview,
} from "../instance/preview.js";
import type { InstanceStatus } from "../instance/status.js";
import type { SetupNeeds } from "../setup/restore.js";
import { capacityLines } from "./capacity-text.js";

/** What the instance commands say to a terminal. */

const HOLD_REASONS: Record<HeldUse["reason"], string> = {
  declared: "the definition grants more than was established",
  terms: "a definition withdrew it",
  evidence: "its evidence was missing",
  operator: "an operator denied it",
  restored: "a later change withdrew part of what was restored",
};

const text = (value: unknown): string =>
  typeof value === "string" ? value : value === undefined ? "nothing" : JSON.stringify(value);

const line = (label: string, value: string | undefined) =>
  value === undefined || value === "" ? [] : [`  ${label.padEnd(12)} ${value}`];

/** Each request the reader of a feed may ask for by its plan, and what all of them may take. */
const planLines = (plan: RequestPlan | undefined): string[] =>
  plan === undefined
    ? []
    : [
        ...Object.entries(plan.operations).flatMap(([id, { method, url, role: _, ...more }]) => [
          `  ${id.padEnd(12)} ${method} ${url} (planned)`,
          ...Object.entries(more).map(([key, value]) => `  ${"".padEnd(12)} ${key} ${text(value)}`),
        ]),
        ...line("plan", text(plan.limits)),
      ];

/** What a review covers: every part of the description, each on its own line. */
export function reviewLines(description: ReviewDescription, gap?: CredentialGap): string[] {
  const d = description as Record<string, Record<string, unknown> | undefined>;
  const terms = d["terms"] ?? {};
  const access = d["access"] ?? {};
  const permissions = Object.entries((terms["permissions"] ?? {}) as Record<string, string>);
  const credentials = (d["credentials"]?.["names"] ?? []) as {
    name: string;
    addresses?: string[];
  }[];
  const area = access["sendsReaderArea"] as { cellDegrees: number } | undefined;
  const resources = Object.entries(d["resources"] ?? {}) as [
    string,
    { use: string; method: string; from: string[] } & Record<string, unknown>,
  ][];
  return [
    ...line("licence", [terms["licence"], terms["licenceUrl"]].filter(Boolean).join(" ")),
    ...line("terms", [terms["termsUrl"], terms["revision"]].filter(Boolean).join(" revision ")),
    ...line("notice", terms["notice"] as string | undefined),
    ...line("rights", permissions.map(([use, grant]) => `${use} ${grant}`).join(", ")),
    ...line(
      "public API",
      terms["restricted"] ? "restricted by the declaration" : "permitted by the declaration",
    ),
    ...line(
      "access",
      area
        ? `on demand: a read sends its area as a cell of ${area.cellDegrees} degrees`
        : "polled on a schedule",
    ),
    ...line("limits", access["requestLimits"] ? text(access["requestLimits"]) : undefined),
    ...line("contacts", ((description["destinations"] ?? []) as string[]).join(", ")),
    ...resources.flatMap(([role, { use, method, from, ...more }]) => [
      ...from.map((url) => `  ${role.padEnd(12)} ${method} ${url} (${use})`),
      ...Object.entries(more).map(([key, value]) => `  ${"".padEnd(12)} ${key} ${text(value)}`),
    ]),
    ...planLines(description["plan"] as unknown as RequestPlan | undefined),
    ...((description["alsoRequests"] ?? []) as string[]).flatMap((url) =>
      line("also", `GET ${url}`),
    ),
    ...line(
      "credentials",
      credentials
        .filter((c) => !c.addresses)
        .map((c) => (gap?.names.includes(c.name) ? `${c.name} (${gap.reason})` : c.name))
        .join(", "),
    ),
    ...credentials.flatMap(({ name, addresses }) =>
      addresses?.length ? line("addresses", `${name}=${addresses.join(",")}`) : [],
    ),
    ...line("parent", d["parent"] ? text(d["parent"]) : undefined),
  ];
}

const HEADLINES: Record<FeedPreview["actions"][number], string> = {
  approve: "approve",
  end: "end its approval",
  wait: "wait for a review",
  pause: "pause",
  resume: "resume",
  assign: "move to the other process",
  reschedule: "change its interval",
  replace: "read it another way",
  select: "keep another part of it",
};

/** One feed of a preview with everything its operator decides on. */
function feedLines(feed: FeedPreview): string[] {
  const { interval, held, state_version: state } = feed;
  const heading = (action: FeedPreview["actions"][number]) =>
    action === "end" && held && feed.state === "not_selected"
      ? "deselect, keep the restriction"
      : HEADLINES[action];
  return [
    `${feed.id}: ${feed.actions.map(heading).join(", ")}`,
    ...line("polled by", feed.role),
    ...line("review", feed.review),
    ...(feed.changes ?? []).flatMap(({ field, was, now }) =>
      line("changed", `${field}: ${text(was)} -> ${text(now)}`),
    ),
    ...(interval
      ? line(
          "interval",
          `${interval.was === undefined ? "" : `${interval.was} s -> `}${interval.now} s` +
            (interval.gapSec ? ` (${interval.gapSec} s beyond the health window)` : ""),
        )
      : []),
    ...(interval?.coverage ?? []).flatMap(
      ({ part, endpoint, until, expired, requestFrom, gapSec }) =>
        line(
          part,
          [
            until ? `${expired ? "expired" : "valid until"} ${until}` : "no accepted deadline",
            requestFrom
              ? `earliest request for ${endpoint} ${requestFrom}`
              : `request time of ${endpoint} unknown`,
            ...(gapSec ? [`possible gap of ${gapSec} s`] : []),
          ].join(", "),
        ),
    ),
    ...(interval?.coverage
      ? [
          "  These are source deadlines. Individual records can expire sooner and the next poll can run later.",
        ]
      : []),
    ...(feed.waits ?? []).flatMap(({ endpoint, requestFrom }) =>
      line(
        "waits for",
        `${endpoint}, which the ${feed.role} process may ask for from ${requestFrom} unless it still has it`,
      ),
    ),
    ...line("not asked", feed.unused),
    ...(feed.outputs ? outputLines(feed.outputs) : []),
    ...(state
      ? line(
          "state",
          `version ${state.kept} is kept; the importer reads ${state.reads.join(", ")} and writes ${state.writes}`,
        )
      : []),
    ...(feed.description ? reviewLines(feed.description, feed.credentials) : []),
    ...(feed.sends ?? []).flatMap(({ account, hosts, elsewhere }) => [
      ...line("sends", `the credentials of ${account} to ${hosts.join(", ")}`),
      ...(elsewhere
        ? line(
            "new host",
            `${account} to ${elsewhere.join(", ")}: no feed of the release does that`,
          )
        : []),
    ]),
    ...line("waits", feed.credentials?.message),
    ...(held ? heldLines(held, feed.retained?.kept, feed.retained) : []),
  ];
}

/** What is kept of a feed, and what becomes of the rest. */
function outputLines({ kept, adds, removes, ends, peers, stored }: OutputsPreview): string[] {
  return [
    ...line("keeps", kept.join(", ")),
    ...line("adds", adds.length > 0 ? `${adds.join(", ")}, from its next poll on` : undefined),
    ...line(
      "removes",
      removes.length > 0
        ? `${removes.join(", ")}: out of the API, history, later exports and peers` +
            (stored
              ? ` (${stored.readings} latest readings, ${stored.situations} derived situations)`
              : "")
        : undefined,
    ),
    ...ends.flatMap((what) => line("ends", what)),
    ...peers.flatMap(({ audience, gains, loses }) => [
      ...(gains.length > 0
        ? line("hands on", `${gains.join(", ")} to ${audience}, under the grant it has`)
        : []),
      ...(loses.length > 0 ? line("withdraws", `${loses.join(", ")} from ${audience}`) : []),
    ]),
  ];
}

function heldLines(held: HeldUse, material?: RetainedMaterial, impact?: RetainedImpact): string[] {
  const uses = [...held.uses, ...(held.shareAlike ? ["use without share-alike"] : [])].join(", ");
  return [
    ...line("held back", `${uses}: ${HOLD_REASONS[held.reason]}`),
    ...line("since", held.since),
    ...(material
      ? [
          ...line(
            "kept here",
            `${material.features} features, ${material.situations} situations, ` +
              `${material.offers} offers, ${material.readings} latest readings, ${material.rawFiles} raw files, ${material.fused} fused readings`,
          ),
        ]
      : []),
    ...(impact
      ? [
          ...line("restore", `${uses} for stored material under the reviewed terms`),
          ...line(
            "policy",
            "record counts before -> after approval, excluding raw files and fused readings",
          ),
          ...line("operator", `${impact.before.read} -> ${impact.after.read}`),
          ...line("public", `${impact.before.share} -> ${impact.after.share}`),
          ...line(
            "copies",
            `${impact.before.copy} -> ${impact.after.copy} for archives and federation`,
          ),
          ...line(
            "limits",
            "record rights, validity and peer grants still apply. Peer delivery is unknown.",
          ),
        ]
      : line("restore", "only if its evidence covers this material as well: --retained <feed>")),
  ];
}

const KINDS: Record<ReleasePreview["kind"], string> = {
  data: "the catalogue alone changes",
  code: "importers alone change",
  both: "importers and the catalogue change",
  same: "the same contents",
};

function releaseLines({
  from,
  to,
  kind,
  code,
  families,
  retired,
  trust,
}: ReleasePreview): string[] {
  const named = (release: ReleasePreview["to"]) =>
    `${release.sequence} (${release.digest.slice(0, 12)}, ${release.publisher ?? "this image"})`;
  return [
    `Release ${from ? `${named(from)} -> ` : ""}${named(to)}`,
    ...line("contents", KINDS[kind]),
    ...line("importers", families.join(", ")),
    ...retired.flatMap(({ id, reason, replacement }) =>
      line("retires", `${id}: ${reason}${replacement ? `; see ${replacement}` : ""}`),
    ),
    ...line("trust", trust?.currentUntil && `known to be offered until ${trust.currentUntil}`),
    ...code.map(
      ({ family, platform, digest }) =>
        `  new code     ${family}${platform ? ` for ${platform}` : ""} ${digest}`,
    ),
  ];
}

const blockerLines = (blockers: readonly Blocker[]): string[] =>
  blockers.flatMap(({ message, remedy }) => [`  - ${message}`, `    ${remedy}`]);

/** One thing that is stored otherwise, as `es-minetur-fuel options.uses: nothing -> ["display"]`. */
const differenceLine = ({ part, feed, setting, was, now }: Difference): string =>
  `  - ${[feed ?? part, feed && part === "definition" ? "definition" : "", setting ?? ""]
    .filter(Boolean)
    .join(" ")}: ${text(was)} -> ${text(now)}`;

/** A preview in full, without how to apply it. */
export function previewLines(
  preview: Preview,
  options: { feeds: boolean } = { feeds: false },
): string[] {
  const { release, feeds, restricts, blockers, pin, capacity, differences, unchanged } = preview;
  const cost = capacity ? capacityLines(capacity, options) : [];
  const untried = new Set(
    capacity?.feeds.flatMap(({ id, qualification }) => (qualification === "required" ? [id] : [])),
  );
  return [
    ...(differences.length > 0
      ? ["Stored otherwise afterwards:", ...differences.map(differenceLine), ""]
      : []),
    ...(release ? [...releaseLines(release), ""] : []),
    ...(pin === undefined
      ? []
      : [`A newer image ${pin ? "leaves the release alone" : "installs its release"}.`, ""]),
    ...feeds.flatMap((feed) => [
      ...feedLines(feed),
      ...line("trial", untried.has(feed.id) ? "its next poll measures what it takes" : undefined),
      "",
    ]),
    ...(restricts.length > 0
      ? [
          "Taken away first, and kept so even where the rest fails:",
          ...restricts.map(({ id, what }) => `  - ${id}: ${what}`),
          "",
        ]
      : []),
    ...(cost.length > 0 ? [...cost, ""] : []),
    ...(blockers.length > 0 ? ["It cannot be applied:", ...blockerLines(blockers), ""] : []),
    ...(unchanged ? ["Nothing would change.", ""] : []),
  ];
}

/** One decision on one line. */
const decisionLine = ({
  at,
  actor,
  action,
  outcome,
  reason,
  revision,
}: InstanceStatus["decisions"][number]): string =>
  `${at} ${action} by ${actor}: ${outcome}${revision ? ` at ${revision}` : ""}` +
  (reason ? ` (${reason})` : "");

/** The same, and what kept the rest of it from being in force. */
export const decisionLines = (decision: InstanceStatus["decisions"][number]): string[] => {
  const { blockers = [] } = decision.result as { blockers?: readonly Blocker[] };
  return [decisionLine(decision), ...blockerLines(blockers)];
};

/** One feed of the list: how it stands, and what it waits for. */
export const feedLine = ({ id, state, role, credentials, disabled }: FeedView): string =>
  `${id}: ${state}${state === "approved" ? `, ${role}` : ""}` +
  (credentials ? `; ${credentials.message}` : "") +
  (disabled ? `; ${disabled}` : "");

/** One feed in full: how it stands and what its review covers. */
export const feedDetailLines = (feed: FeedDetail): string[] => [
  feedLine(feed),
  ...line("name", feed.name),
  ...line("version", feed.version),
  ...line("review", feed.review),
  ...(feed.changes ?? []).flatMap(({ field, was, now }) =>
    line("changed", `${field}: ${text(was)} -> ${text(now)}`),
  ),
  ...(feed.description ? reviewLines(feed.description, feed.credentials) : []),
  ...(feed.held ? heldLines(feed.held, feed.kept) : []),
];

const ORIGINS: Record<NonNullable<InstanceStatus["recovery"]>["origin"], string> = {
  setup: "an export",
  database: "a backup",
};
const HOLDS: Record<NonNullable<InstanceStatus["recovery"]>["holds"][number], string> = {
  release: "a release this service can run: import and apply one",
  restrictions_current: "your word that later denials, revocations, erasures and blocks are in",
  previous_stopped: "your word that nothing of the earlier installation runs any more",
};

/** What a restored instance has to be given again, since nothing it was restored from holds it. */
export const needLines = (needs: SetupNeeds | undefined): string[] =>
  needs === undefined
    ? []
    : [
        ...needs.logins.map((account) => `  log in again: ${account}`),
        ...needs.credentials.map((name) => `  the deployment provisioned ${name}: give it again`),
        ...needs.settings.map(({ name, was }) => `  the deployment had ${name}=${was}`),
        ...(needs.peers.length > 0
          ? [`  give the federation service its peers again: ${needs.peers.join(", ")}`]
          : []),
      ];

/** How each product of a restored instance stands, and which feeds wait for what. */
export const productLines = ({
  products,
}: Pick<NonNullable<InstanceStatus["recovery"]>, "products">): string[] =>
  products.flatMap(({ product, state, rebuilding, waiting }) => [
    `  ${product}: ${state}${rebuilding.length > 0 ? ` (${rebuilding.join(", ")})` : ""}`,
    ...waiting.map(({ id, why }) => `    ${id}: ${why}`),
  ]);

/** The last setup export, and how far a restored instance is. */
export const recoveryLines = ({
  setup,
  recovery,
}: Pick<InstanceStatus, "setup" | "recovery">): string[] => [
  ...line(
    "setup",
    setup === undefined
      ? "never exported"
      : `replay from ${setup.exportedAt}, revision ${setup.revision}${setup.current ? " still matches. Check trust, blocks and erasures separately." : " has changed. Export again."}`,
  ),
  ...(recovery
    ? [
        `Restored ${recovery.restoredAt} from ${ORIGINS[recovery.origin]} of ${recovery.exportedAt}: ${recovery.state}`,
        ...recovery.holds.flatMap((hold) => line("waits for", HOLDS[hold])),
        ...needLines(recovery.needs),
        ...productLines(recovery),
        ...recovery.lost.flatMap(({ what, until }) =>
          line("lost", until ? `${what}, by about ${until}` : what),
        ),
      ]
    : []),
];

const AUTHORITIES: Record<AccountStanding["authority"], string> = {
  entered: "entered here",
  deployment: "provisioned by the deployment",
  both: "entered here and provisioned by the deployment: neither is used",
  none: "nothing held",
};

/** The provider accounts, each with what it needs and what is held; never a value. */
export function accountLines(accounts: readonly AccountStanding[]): string[] {
  return accounts.flatMap((account) => [
    `${account.account}: ${account.revokedAt ? `revoked at ${account.revokedAt}` : AUTHORITIES[account.authority]}`,
    ...account.fields.map(
      ({ field, title, optional, held, variable }) =>
        `  ${field.padEnd(12)} ${title}${optional ? " (optional)" : ""}: ${held ? "held" : "not held"}` +
        (variable ? `; deployment variable ${variable}` : ""),
    ),
    ...(account.login
      ? line(
          "login",
          account.login.state +
            (account.login.refreshedAt ? `, renewed ${account.login.refreshedAt}` : "") +
            (account.login.error ? `, last error ${account.login.error}` : ""),
        )
      : []),
    ...line("feeds", account.feeds.join(", ")),
    ...account.waiting.flatMap(({ id, gap }) => line("waits", `${id}: ${gap.message}`)),
  ]);
}

/** What is worth saying of who works for a feed: a live process that does is the rule. */
const ADOPTIONS: Record<InstanceStatus["feeds"][number]["adoption"], string> = {
  taken_up: "",
  behind: " (which has not followed the last change yet)",
  refused: " (which cannot work for it)",
  absent: " (which does not run)",
  none: "",
};

/** What an operator can do about a feed that waits, by what it waits for. */
const WAITS: Record<HoldReason, string> = {
  no_limit: "Set one with --limit database=<size>",
  no_room: "Free storage or raise its limit; it goes on by itself once there is room",
  unmeasured: "Check the database and the volumes; it goes on once they answer",
  rollups:
    "It goes on by itself once they have caught up; if they do not, check the log of the primary",
  budget: "Compare `instance costs` with the limits that are set",
  allowance: "See `instance costs` for what one poll of it may take",
  trial: "See `instance costs` for how far its trial is",
  interval: "It goes on by itself",
  interrupted: "It is tried again by itself",
};
const waitLines = ({ approved, blocked, data }: InstanceStatus["feeds"][number]) =>
  approved && !blocked && data?.held
    ? line("held", `${data.held.message.replace(/^held: /, "")}. ${WAITS[data.held.reason]}.`)
    : [];

const OVERDUE: Record<NonNullable<InstanceStatus["overdue"]>[number]["work"], string> = {
  hourly_summaries: "past readings are not summarised by the hour",
  daily_summaries: "past readings are not summarised by the day",
  expired_readings: "raw readings are kept beyond their day",
};

/** The instance's status: what is committed, what each process took up, what runs. */
export function statusLines(status: InstanceStatus): string[] {
  const { release, previous, staged, image, trust } = status;
  const named = (known: NonNullable<InstanceStatus["image"]>) =>
    `${known.sequence} (${known.digest.slice(0, 12)}, ${known.publisher ?? "from an image"})`;
  return [
    `${status.instance}, revision ${status.revision}`,
    ...line("release", release ? named(release) + (release.pinned ? ", pinned" : "") : "none"),
    ...line("unreadable", status.unreadable),
    ...line("previous", previous && named(previous)),
    ...line("staged", staged && named(staged)),
    ...line("this image", image && named(image)),
    ...line(
      "trust",
      trust && `${trust.current ? "current" : "outdated"} (until ${trust.currentUntil})`,
    ),
    ...recoveryLines(status),
    ...(status.overdue ?? []).flatMap(({ work, since }) =>
      line("overdue", `${OVERDUE[work]}, due since ${since}`),
    ),
    ...status.withdrawn.flatMap(({ digest, reason }) =>
      line("withdrawn", `${digest.slice(0, 12)}: ${reason}`),
    ),
    "",
    ...status.roles.flatMap(({ role, live, current, adoptedRevision, problems, halted }) => [
      `${role}: ${live ? "running" : "not running"}, ` +
        (current ? "up to date" : `at revision ${adoptedRevision}`),
      ...line("halted", halted),
      ...Object.entries(problems).flatMap(([id, problem]) =>
        line("problem", `${id}: ${problem.message}`),
      ),
    ]),
    "",
    ...status.feeds.flatMap((feed) => {
      const { id, role, approved, adoption, blocked, unused, running, waiting } = feed;
      const stands = blocked && (unused === undefined ? blocked : `${blocked}: ${unused}`);
      const state = stands ?? (approved ? (waiting?.message ?? "approved") : "waits for a review");
      const work = running
        ? `, polling since ${running.since}${running.current ? "" : " (ends without effect)"}`
        : "";
      return [`${id}: ${state}, ${role}${ADOPTIONS[adoption]}${work}`, ...waitLines(feed)];
    }),
    "",
    ...status.decisions.flatMap(decisionLines),
  ];
}
