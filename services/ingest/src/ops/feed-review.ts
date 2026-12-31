import { Console } from "node:console";
import { parseArgs } from "node:util";
import { resolveInstanceId, strictCredential, verifyInstanceId } from "@openconditions/core/server";
import { type Catalog, type Env, missingCredentials } from "@openconditions/ingest-framework";
import postgres from "postgres";
import { FEEDS } from "../acquisition/names.js";
import {
  demandOf,
  type HeldUse,
  policySteps,
  requiredReview,
  reviewStanding,
} from "../acquisition/plan.js";
import type { ReviewChange, ReviewDescription } from "../acquisition/review.js";
import {
  type ReviewableFeed,
  requestedFeedsFromEnv,
  reviewableFeeds,
} from "../acquisition/selection.js";
import { NO_STATE, readState, type StoredState } from "../acquisition/stored.js";
import { loadIngestCatalog } from "../domains.js";

const USAGE = `usage: feed-review [--json] [--first-install] [<feed id or pattern>...]
       feed-review [--json] --retained <feed id>

Shows what each feed asks of its publisher and under which terms, and prints
the ${FEEDS} value that approves the feeds shown.
Without a feed it reviews the ones configured now. A pattern such as 'fi-*'
stands for the feeds it matches today; the value names each one.
It contacts no publisher and changes nothing.

A feed whose definition grants again what was withdrawn here is held: no value
is printed while one is among the feeds shown, since leaving it out would drop it.

  --retained       show what one held feed keeps back, and the entry that restores
                   it once you have checked that its evidence covers that material
  --first-install  do not read earlier approvals from a database
  --json           print the review as JSON`;

/** One feed as reviewed. */
export interface FeedReview {
  id: string;
  name: string;
  attribution: string;
  homepage: string;
  /** What else the catalogue notes of the terms and of access, and when they were last read. */
  note?: string;
  termsReadAt?: string;
  /** Whether the current approval still covers it. */
  approved: boolean;
  /** The entry that approves it; absent while a use is held. */
  entry?: string;
  /** What is withheld from the material kept, although the definition grants it again. */
  held?: HeldUse & { since?: string };
  /** Credential variables this environment does not set. */
  missingEnv: string[];
  description: ReviewDescription;
  /** What changed since the last approval, when there was one that no longer covers it. */
  changes?: ReviewChange[];
}

export interface ReviewResult {
  feeds: FeedReview[];
  /** The names that cannot be approved, with why. */
  refused: { id: string; reason: string }[];
}

/** Why a name the review was asked for is no feed that could be approved. */
function refusal(id: string, catalog: Catalog): string {
  const disabled = catalog.disabled.find((feed) => feed.id === id);
  if (disabled) return `disabled: ${disabled.disabled?.reason}`;
  if (catalog.sources.some((feed) => feed.id === id)) {
    return `a registry of feeds; review its approved children: ${catalog.feeds
      .filter((feed) => feed.parentSourceId === id)
      .map((feed) => feed.id)
      .join(", ")}`;
  }
  if (catalog.discovered.some((feed) => feed.id === id)) {
    return "found in a registry, and not approved by the catalogue";
  }
  return "matches no feed of the catalogue";
}

/** Reviews the feeds `names` name, ids or patterns, in the order given; each once. */
export function reviewFeeds(
  names: readonly string[],
  catalog: Catalog,
  reviewable: ReadonlyMap<string, ReviewableFeed>,
  stored: StoredState,
  env: Env = process.env,
): ReviewResult {
  const refused: ReviewResult["refused"] = [];
  const chosen = new Set<string>();
  for (const name of names) {
    if (reviewable.has(name)) {
      chosen.add(name);
      continue;
    }
    if (!name.includes("*")) {
      refused.push({ id: name, reason: refusal(name, catalog) });
      continue;
    }
    const parts = name.split("*").map((part) => part.replace(/[^a-z0-9-]/g, "\\$&"));
    const pattern = new RegExp(`^${parts.join(".*")}$`);
    const matches = [...reviewable.keys()].filter((id) => pattern.test(id)).sort();
    if (matches.length === 0) refused.push({ id: name, reason: refusal(name, catalog) });
    for (const id of matches) chosen.add(id);
  }
  const steps = policySteps(catalog, stored);
  const feeds = [...chosen].map((id): FeedReview => {
    const candidate = reviewable.get(id) as ReviewableFeed;
    const { feed, fingerprint } = candidate;
    const approval = stored.approvals.get(id);
    const step = steps.get(id);
    const demand = step && demandOf(step);
    const { required, held, description, changes } = reviewStanding(
      id,
      candidate,
      approval,
      step?.policy,
      demand,
    );
    const since = stored.policies.get(id)?.since;
    return {
      id,
      name: feed.name,
      attribution: feed.attribution,
      homepage: feed.homepage,
      ...(feed.terms?.note ? { note: feed.terms.note } : {}),
      ...(feed.terms?.reviewedAt ? { termsReadAt: feed.terms.reviewedAt } : {}),
      approved: approval?.review === fingerprint && !demand?.advances && !held,
      ...(required === undefined ? {} : { entry: required }),
      ...(held
        ? {
            held: {
              ...held,
              ...(since ? { since: since.toISOString() } : {}),
            },
          }
        : {}),
      missingEnv: missingCredentials(feed, env),
      description,
      ...(changes ? { changes } : {}),
    };
  });
  return { feeds, refused };
}

/**
 * The setting that approves the reviewed feeds; none while one of them is held,
 * which the value could only leave out.
 */
export const reviewedValue = (feeds: readonly FeedReview[]): string | undefined =>
  feeds.some((feed) => feed.held) ? undefined : feeds.flatMap((feed) => feed.entry ?? []).join(",");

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

async function retainedMaterial(sql: postgres.Sql, id: string): Promise<RetainedMaterial> {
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

/** What the operator decides on before a held use is restored, as lines for a terminal. */
export function retainedLines(
  review: FeedReview,
  material: RetainedMaterial,
  repair: string,
): string[] {
  const held = review.held;
  if (!held) return [];
  const uses = [...held.uses, ...(held.shareAlike ? ["use without share-alike"] : [])].join(", ");
  const { features, situations, offers, readings, rawFiles, fused, subscriptions } = material;
  return [
    ...reviewLines(review),
    "",
    `Held back: ${uses}`,
    `Because:   ${HOLD_REASONS[held.reason]}${held.since ? `, since ${held.since}` : ""}`,
    `Kept here: ${features} features, ${situations} situations, ${offers} offers, ` +
      `${readings} readings, ${rawFiles} raw files`,
    `Would show again: those records in the public API and exports, ${fused} fused readings` +
      (subscriptions > 0 ? `, and a copy at each of ${subscriptions} subscribed peers` : ""),
    "",
    "Only if the evidence above covers this material as well as new data, replace the",
    `entry of ${review.id} in ${FEEDS} with this one and restart ingest:`,
    repair,
  ];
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

/** A review as lines for a terminal: every part of the description, each on its own line. */
export function reviewLines(review: FeedReview): string[] {
  const d = review.description as Record<string, Record<string, unknown> | undefined>;
  const terms = d["terms"] ?? {};
  const access = d["access"] ?? {};
  const permissions = Object.entries((terms["permissions"] ?? {}) as Record<string, string>);
  const credentials = (d["credentials"]?.["names"] ?? []) as {
    name: string;
    addresses?: string[];
  }[];
  const area = access["sendsReaderArea"] as { cellDegrees: number } | undefined;
  const line = (label: string, value: string | undefined) =>
    value === undefined || value === "" ? [] : [`  ${label.padEnd(12)} ${value}`];
  const resources = Object.entries(d["resources"] ?? {}) as [
    string,
    { use: string; method: string; from: string[] } & Record<string, unknown>,
  ][];
  return [
    `${review.id}: ${review.name}`,
    ...line("status", review.approved ? "approved" : "not approved"),
    ...line(
      "held",
      review.held && `run feed-review --retained ${review.id}; an ordinary review does not lift it`,
    ),
    ...(review.changes ?? []).flatMap(({ field, was, now }) =>
      line("changed", `${field}: ${text(was)} -> ${text(now)}`),
    ),
    ...(review.changes?.length === 0 ? line("changed", "nothing shown; the approval ended") : []),
    ...line("licence", [terms["licence"], terms["licenceUrl"]].filter(Boolean).join(" ")),
    ...line("terms", [terms["termsUrl"], terms["revision"]].filter(Boolean).join(" revision ")),
    ...line("read", review.termsReadAt),
    ...line("note", review.note),
    ...line("notice", terms["notice"] as string | undefined),
    ...line("credit", review.attribution),
    ...line("rights", permissions.map(([use, grant]) => `${use} ${grant}`).join(", ")),
    ...line("public API", terms["restricted"] ? "withholds its records" : "serves its records"),
    ...line(
      "access",
      area
        ? `on demand: a read sends its area as a cell of ${area.cellDegrees} degrees`
        : "polled on a schedule",
    ),
    ...line("limits", access["requestLimits"] ? text(access["requestLimits"]) : undefined),
    ...line("contacts", ((review.description["destinations"] ?? []) as string[]).join(", ")),
    ...resources.flatMap(([role, { use, method, from, ...more }]) => [
      ...from.map((url) => `  ${role.padEnd(12)} ${method} ${url} (${use})`),
      ...Object.entries(more).map(([key, value]) => `  ${"".padEnd(12)} ${key} ${text(value)}`),
    ]),
    ...((review.description["alsoRequests"] ?? []) as string[]).flatMap((url) =>
      line("also", `GET ${url}`),
    ),
    ...line(
      "credentials",
      credentials
        .filter((c) => !c.addresses)
        .map((c) => (review.missingEnv.includes(c.name) ? `${c.name} (not set here)` : c.name))
        .join(", "),
    ),
    ...credentials.flatMap(({ name, addresses }) =>
      addresses?.length ? line("addresses", `${name}=${addresses.join(",")}`) : [],
    ),
    ...line("parent", d["parent"] ? text(d["parent"]) : undefined),
  ];
}

export interface FeedReviewDeps {
  env?: NodeJS.ProcessEnv;
  out: (line: string) => void;
  /** Diagnostics, kept off the output a script reads. */
  err: (line: string) => void;
  /** Opens the database the approvals are read from; tests pass theirs. */
  connect?: (url: string) => postgres.Sql;
}

/** A connection that cannot write, whatever is run over it. */
const readOnly = (url: string) =>
  postgres(url, {
    max: 1,
    onnotice: () => {},
    connect_timeout: 30,
    connection: { default_transaction_read_only: true },
  });

/** What the instance the database belongs to decided so far; nothing before its first start. */
async function storedState(sql: postgres.Sql, instanceId: string) {
  const [table] = await sql<{ found: boolean }[]>`
    SELECT to_regclass('conditions.instance_identity') IS NOT NULL AS found`;
  // Another instance's database would give reviews this one never accepts.
  if (table?.found) await verifyInstanceId(sql, instanceId);
  return readState(sql);
}

export async function runFeedReviewCommand(
  args: readonly string[],
  deps: FeedReviewDeps,
): Promise<number> {
  const env = deps.env ?? process.env;
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(args);
  } catch (error) {
    deps.err(`${(error as Error).message}\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  if (values.help) {
    deps.out(USAGE);
    return 0;
  }
  const instanceId = resolveInstanceId(env);
  if (values.retained && (positionals.length !== 1 || values["first-install"])) {
    deps.err(`--retained reviews exactly one feed, against the ingest database\n${USAGE}`);
    return 2;
  }
  const configured = requestedFeedsFromEnv(env).map((r) => r.id);
  const names = positionals.length > 0 ? positionals : configured;
  if (names.length === 0) {
    deps.err(`name the feeds to review: ${FEEDS} selects none\n${USAGE}`);
    return 2;
  }
  const bad = names.find((name) => !/^[a-z0-9*-]+$/.test(name));
  if (bad !== undefined) {
    deps.err(`"${bad}" is not a feed id or a pattern of one`);
    return 2;
  }

  const catalog = await loadIngestCatalog(env, { snapshotOnly: true });
  const url = values["first-install"] ? undefined : strictCredential(env, "DATABASE_URL");
  const reviewable = reviewableFeeds(catalog, instanceId, env);
  let stored = NO_STATE;
  let material: RetainedMaterial | undefined;
  if (url === undefined) {
    if (values.retained) {
      deps.err("--retained needs the ingest database connection");
      return 2;
    }
    deps.err(
      "Earlier approvals were not read. The value works for feeds this instance never approved; for any other, run this with the ingest database connection.",
    );
  } else {
    const sql = (deps.connect ?? readOnly)(url);
    try {
      stored = await storedState(sql, instanceId);
      if (values.retained) material = await retainedMaterial(sql, names[0] as string);
    } finally {
      await sql.end();
    }
  }

  const { feeds, refused } = reviewFeeds(names, catalog, reviewable, stored, env);
  if (values.retained && material) {
    const [review] = feeds;
    if (!review?.held) {
      deps.err(
        review
          ? `${review.id}: nothing is held back; review it without --retained`
          : `${names[0]}: ${refused[0]?.reason}`,
      );
      return 1;
    }
    const step = policySteps(catalog, stored).get(review.id);
    const { fingerprint } = reviewable.get(review.id) as ReviewableFeed;
    const repair = `${review.id}@${requiredReview(
      stored.approvals.get(review.id),
      fingerprint,
      step && demandOf(step),
    )}`;
    if (values.json) {
      deps.out(
        JSON.stringify({ instanceId, setting: FEEDS, feed: review, material, repair }, null, 2),
      );
    } else deps.out(retainedLines(review, material, repair).join("\n"));
    return 0;
  }
  const left = configured.filter((id) => !feeds.some((feed) => feed.id === id));
  if (positionals.length > 0 && left.length > 0) {
    deps.err(`Configured now and not part of this value: ${left.join(", ")}`);
  }
  for (const { id, reason } of refused) deps.err(`${id}: ${reason}`);
  const held = feeds.filter((feed) => feed.held).map((feed) => feed.id);
  const value = reviewedValue(feeds);
  if (values.json) {
    deps.out(JSON.stringify({ instanceId, setting: FEEDS, value, feeds, refused, held }, null, 2));
  } else {
    for (const review of feeds) deps.out(`${reviewLines(review).join("\n")}\n`);
    if (feeds.length > 0 && value !== undefined) {
      deps.out("If you accept these terms and requests, configure this value and restart ingest:");
      deps.out(`${FEEDS}=${value}`);
    }
  }
  if (held.length > 0) {
    deps.err(
      `No value: it would drop ${held.join(", ")}, of which a use is held back. ` +
        "Settle each one first with feed-review --retained <feed id>.",
    );
  }
  return refused.length + held.length > 0 ? 1 : 0;
}

function parse(args: readonly string[]) {
  return parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: {
      json: { type: "boolean" },
      "first-install": { type: "boolean" },
      retained: { type: "boolean" },
      help: { type: "boolean" },
    },
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  // The review alone goes to stdout: catalogue warnings go with the diagnostics.
  globalThis.console = new Console({ stdout: process.stderr, stderr: process.stderr });
  runFeedReviewCommand(process.argv.slice(2), {
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  }).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(`${error instanceof Error ? error.message : error}\n`);
      process.exitCode = 1;
    },
  );
}
