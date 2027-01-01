import type postgres from "postgres";
import type { HeldUse } from "../acquisition/plan.js";
import type { ReviewDescription } from "../acquisition/review.js";
import type {
  Blocker,
  FeedPreview,
  OutputsPreview,
  Preview,
  ReleasePreview,
} from "../instance/preview.js";
import type { InstanceStatus } from "../instance/status.js";
import { capacityLines } from "./capacity-text.js";

/** What the instance commands say to a terminal. */

/** What this instance keeps of a held feed, and what would show it again. */
export interface RetainedMaterial {
  features: number;
  situations: number;
  offers: number;
  readings: number;
  rawFiles: number;
  /** Fused readings the source contributes to. */
  fused: number;
  /** Peers subscribed to records of this instance. */
  subscriptions: number;
}

export async function retainedMaterial(sql: postgres.Sql, id: string): Promise<RetainedMaterial> {
  const [row] = await sql<RetainedMaterial[]>`
    SELECT
      (SELECT count(*)::int FROM conditions.feature WHERE source_id = ${id}) AS features,
      (SELECT count(*)::int FROM conditions.situation WHERE source_id = ${id}) AS situations,
      (SELECT count(*)::int FROM conditions.offer WHERE source_id = ${id}) AS offers,
      (SELECT count(*)::int FROM conditions.observation_latest WHERE source_id = ${id}) AS readings,
      (SELECT count(*)::int FROM conditions.raw_payload
        WHERE source_id = ${id} AND evicted_at IS NULL) AS "rawFiles",
      (SELECT count(*)::int FROM conditions.observation_latest
        WHERE fused_sources @> ARRAY[${id}]::text[]) AS fused,
      (SELECT count(*)::int FROM conditions.federation_subscription
        WHERE expires_at > now()) AS subscriptions`;
  if (row === undefined) throw new Error(`no counts for ${id}`);
  return row;
}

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

/** What a review covers: every part of the description, each on its own line. */
function descriptionLines(
  description: ReviewDescription,
  missing: readonly string[] = [],
): string[] {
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
    ...line("public API", terms["restricted"] ? "withholds its records" : "serves its records"),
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
    ...((description["alsoRequests"] ?? []) as string[]).flatMap((url) =>
      line("also", `GET ${url}`),
    ),
    ...line(
      "credentials",
      credentials
        .filter((c) => !c.addresses)
        .map((c) => (missing.includes(c.name) ? `${c.name} (not set here)` : c.name))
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
function feedLines(feed: FeedPreview, material?: RetainedMaterial): string[] {
  const { interval, held, state_version: state } = feed;
  return [
    `${feed.id}: ${feed.actions.map((action) => HEADLINES[action]).join(", ")}`,
    ...line("polled by", feed.role),
    ...line("review", feed.review),
    ...(feed.changes ?? []).flatMap(({ field, was, now }) =>
      line("changed", `${field}: ${text(was)} -> ${text(now)}`),
    ),
    ...(interval
      ? line(
          "interval",
          `${interval.was === undefined ? "" : `${interval.was} s -> `}${interval.now} s` +
            (interval.gapSec ? `; its data lapses ${interval.gapSec} s before the next poll` : ""),
        )
      : []),
    ...line("not asked", feed.unused),
    ...(feed.outputs ? outputLines(feed.outputs) : []),
    ...(state
      ? line(
          "state",
          `version ${state.kept} is kept; the importer reads ${state.reads.join(", ")} and writes ${state.writes}`,
        )
      : []),
    ...(feed.description ? descriptionLines(feed.description, feed.missingCredentials) : []),
    ...(feed.missingCredentials && !feed.description
      ? line("credentials", `${feed.missingCredentials.join(", ")} (not set here)`)
      : []),
    ...(held ? heldLines(held, material) : []),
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
            (stored ? ` (${stored.readings} readings, ${stored.situations} situations)` : "")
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

function heldLines(held: HeldUse, material?: RetainedMaterial): string[] {
  const uses = [...held.uses, ...(held.shareAlike ? ["use without share-alike"] : [])].join(", ");
  return [
    ...line("held back", `${uses}: ${HOLD_REASONS[held.reason]}`),
    ...(material
      ? [
          ...line(
            "kept here",
            `${material.features} features, ${material.situations} situations, ` +
              `${material.offers} offers, ${material.readings} readings, ${material.rawFiles} raw files`,
          ),
          ...line(
            "would show",
            `those records again in the public API and exports, ${material.fused} fused readings` +
              (material.subscriptions > 0
                ? `, and a copy at each of ${material.subscriptions} subscribed peers`
                : ""),
          ),
        ]
      : []),
    ...line("restore", "only if its evidence covers this material as well: --retained <feed>"),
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

export const changesNothing = ({ change, release, feeds, blockers, pin }: Preview): boolean =>
  release === undefined &&
  pin === undefined &&
  change.capacity === undefined &&
  feeds.length + blockers.length === 0;

/** A preview in full, without how to apply it. */
export function previewLines(
  preview: Preview,
  material: ReadonlyMap<string, RetainedMaterial> = new Map(),
  options: { feeds: boolean } = { feeds: false },
): string[] {
  const { release, feeds, restricts, blockers, pin, capacity } = preview;
  const cost = capacity ? capacityLines(capacity, options) : [];
  return [
    ...(release ? [...releaseLines(release), ""] : []),
    ...(pin === undefined
      ? []
      : [`A newer image ${pin ? "leaves the release alone" : "installs its release"}.`, ""]),
    ...feeds.flatMap((feed) => [...feedLines(feed, material.get(feed.id)), ""]),
    ...(restricts.length > 0
      ? [
          "Taken away first, and kept so even where the rest fails:",
          ...restricts.map(({ id, what }) => `  - ${id}: ${what}`),
          "",
        ]
      : []),
    ...(cost.length > 0 ? [...cost, ""] : []),
    ...(blockers.length > 0 ? ["It cannot be applied:", ...blockerLines(blockers), ""] : []),
    ...(changesNothing(preview) ? ["Nothing would change.", ""] : []),
  ];
}

/** The instance's status: what is committed, what each process took up, what runs. */
export function statusLines(status: InstanceStatus): string[] {
  const { release, previous, staged, image, trust } = status;
  const named = (known: InstanceStatus["image"]) =>
    `${known.sequence} (${known.digest.slice(0, 12)}, ${known.publisher ?? "from an image"})`;
  return [
    `${status.instance}, revision ${status.revision}`,
    ...line("release", release ? named(release) + (release.pinned ? ", pinned" : "") : "none"),
    ...line("unreadable", status.unreadable),
    ...line("previous", previous && named(previous)),
    ...line("staged", staged && named(staged)),
    ...line("this image", named(image)),
    ...line(
      "trust",
      trust && `${trust.current ? "current" : "outdated"} (until ${trust.currentUntil})`,
    ),
    ...status.withdrawn.flatMap(({ digest, reason }) =>
      line("withdrawn", `${digest.slice(0, 12)}: ${reason}`),
    ),
    "",
    ...status.roles.flatMap(({ role, live, current, adoptedRevision, problems, halted }) => [
      `${role}: ${live ? "running" : "not running"}, ` +
        (current ? "up to date" : `at revision ${adoptedRevision}`),
      ...line("halted", halted),
      ...Object.entries(problems).flatMap(([id, problem]) => line("problem", `${id}: ${problem}`)),
    ]),
    "",
    ...status.feeds.map(({ id, role, approved, blocked, running }) => {
      const state = blocked ?? (approved ? "approved" : "waits for a review");
      const work = running
        ? `, polling since ${running.since}${running.current ? "" : " (ends without effect)"}`
        : "";
      return `${id}: ${state}, ${role}${work}`;
    }),
    "",
    ...status.decisions.map(
      ({ at, actor, action, outcome, reason, revision }) =>
        `${at} ${action} by ${actor}: ${outcome}${revision ? ` at ${revision}` : ""}` +
        (reason ? ` (${reason})` : ""),
    ),
  ];
}
