import { Console } from "node:console";
import { parseArgs } from "node:util";
import { resolveInstanceId, strictCredential, verifyInstanceId } from "@openconditions/core/server";
import {
  type Catalog,
  type CatalogFeed,
  type Env,
  feedCredentialNames,
  missingCredentials,
  redactUrl,
  resolveSettingValue,
} from "@openconditions/ingest-framework";
import postgres from "postgres";
import { readApprovals } from "../acquisition/approvals.js";
import { type Approval, requiredReview } from "../acquisition/plan.js";
import {
  type ReviewChange,
  type ReviewDescription,
  reviewChanges,
  shownDescription,
} from "../acquisition/review.js";
import {
  FEEDS,
  type ReviewableFeed,
  requestedFeedsFromEnv,
  reviewableFeeds,
} from "../acquisition/selection.js";
import { loadIngestCatalog } from "../domains.js";

const USAGE = `usage: feed-review [--json] [--first-install] [<feed id or pattern>...]

Shows what each feed asks of its publisher and under which terms, and prints
the ${FEEDS} value that approves the feeds shown.
Without a feed it reviews the ones configured now. A pattern such as 'fi-*'
stands for the feeds it matches today; the value names each one.
It contacts no publisher and changes nothing.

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
  /** The entry that approves it. */
  entry: string;
  /** Credential variables this environment does not set. */
  missingEnv: string[];
  /** Addresses this environment sets in place of the catalogue's defaults, by variable. */
  settings: Record<string, string>;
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

/** The instance settings `env` gives another value than the catalogue, such as the operator's own Overpass. */
function ownSettings(feed: CatalogFeed, env: Env): Record<string, string> {
  return Object.fromEntries(
    feedCredentialNames(feed).flatMap(({ ref, env: name, setting, default: fallback }) => {
      const value = setting ? resolveSettingValue(ref, env, fallback) : undefined;
      return value === undefined || value === fallback ? [] : [[name, redactUrl(value)]];
    }),
  );
}

/** Reviews the feeds `names` name, ids or patterns, in the order given; each once. */
export function reviewFeeds(
  names: readonly string[],
  catalog: Catalog,
  reviewable: ReadonlyMap<string, ReviewableFeed>,
  approvals: ReadonlyMap<string, Approval>,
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
  const feeds = [...chosen].map((id): FeedReview => {
    const { feed, description, fingerprint } = reviewable.get(id) as ReviewableFeed;
    const approval = approvals.get(id);
    const shown = shownDescription(description);
    const approved = approval?.review === fingerprint;
    return {
      id,
      name: feed.name,
      attribution: feed.attribution,
      homepage: feed.homepage,
      ...(feed.terms?.note ? { note: feed.terms.note } : {}),
      ...(feed.terms?.reviewedAt ? { termsReadAt: feed.terms.reviewedAt } : {}),
      approved,
      entry: `${id}@${requiredReview(approval, fingerprint)}`,
      missingEnv: missingCredentials(feed, env),
      settings: ownSettings(feed, env),
      description: shown,
      ...(approval && !approved ? { changes: reviewChanges(approval.reviewed, shown) } : {}),
    };
  });
  return { feeds, refused };
}

/** The setting that approves the reviewed feeds. */
export const reviewedValue = (feeds: readonly FeedReview[]) =>
  feeds.map((feed) => feed.entry).join(",");

const text = (value: unknown): string =>
  typeof value === "string" ? value : value === undefined ? "nothing" : JSON.stringify(value);

/** A review as lines for a terminal: every part of the description, each on its own line. */
export function reviewLines(review: FeedReview): string[] {
  const d = review.description as Record<string, Record<string, unknown> | undefined>;
  const terms = d["terms"] ?? {};
  const access = d["access"] ?? {};
  const permissions = Object.entries((terms["permissions"] ?? {}) as Record<string, string>);
  const credentials = ((d["credentials"]?.["names"] ?? []) as { name: string }[]).map((c) =>
    review.missingEnv.includes(c.name) ? `${c.name} (not set here)` : c.name,
  );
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
    ...line("credentials", credentials.join(", ")),
    ...Object.entries(review.settings).flatMap(([name, value]) =>
      line("set here", `${name}=${value}`),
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

/** The approvals of the instance the database belongs to; none before its first start. */
async function storedApprovals(sql: postgres.Sql, instanceId: string) {
  const [table] = await sql<{ found: boolean }[]>`
    SELECT to_regclass('conditions.instance_identity') IS NOT NULL AS found`;
  // Another instance's database would give reviews this one never accepts.
  if (table?.found) await verifyInstanceId(sql, instanceId);
  return readApprovals(sql);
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
  let approvals: ReadonlyMap<string, Approval> = new Map();
  if (url === undefined) {
    deps.err(
      "Earlier approvals were not read. The value works for feeds this instance never approved; for any other, run this with the ingest database connection.",
    );
  } else {
    const sql = (deps.connect ?? readOnly)(url);
    try {
      approvals = await storedApprovals(sql, instanceId);
    } finally {
      await sql.end();
    }
  }

  const { feeds, refused } = reviewFeeds(
    names,
    catalog,
    reviewableFeeds(catalog, instanceId),
    approvals,
    env,
  );
  const left = configured.filter((id) => !feeds.some((feed) => feed.id === id));
  if (positionals.length > 0 && left.length > 0) {
    deps.err(`Configured now and not part of this value: ${left.join(", ")}`);
  }
  for (const { id, reason } of refused) deps.err(`${id}: ${reason}`);
  if (values.json) {
    deps.out(
      JSON.stringify(
        { instanceId, setting: FEEDS, value: reviewedValue(feeds), feeds, refused },
        null,
        2,
      ),
    );
  } else {
    for (const review of feeds) deps.out(`${reviewLines(review).join("\n")}\n`);
    if (feeds.length > 0) {
      deps.out("If you accept these terms and requests, configure this value and restart ingest:");
      deps.out(`${FEEDS}=${reviewedValue(feeds)}`);
    }
  }
  return refused.length > 0 ? 1 : 0;
}

function parse(args: readonly string[]) {
  return parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: {
      json: { type: "boolean" },
      "first-install": { type: "boolean" },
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
