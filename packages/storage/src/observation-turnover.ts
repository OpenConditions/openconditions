import { createHash } from "node:crypto";
import type { Sql } from "./bulk.js";
import { maxObservationsPerPollFromEnv } from "./caps.js";
import type { EndedSeries, SeriesTurnover } from "./observation-rows.js";
import { SHRINK_CONFIRM_ANSWERS, SHRINK_CONFIRM_SEC } from "./shrink.js";
import type { WriteContext } from "./write-records.js";

/**
 * Holds back a flow poll that stores far more new series, or describes far more of them
 * anew, than its network has any reason to: a publisher that renames its stations with
 * every poll would fill a small server. What is real gets in by itself, as a shrink
 * does ({@link noteShrink}): once most of what is new has come in several polls over
 * some minutes. Each such change sets the size that later polls are judged by.
 */

export interface Population {
  /** Series of which nothing was stored before. */
  births: number;
  /** Series stored before that the poll states, also those that had expired. */
  overlap: number;
  /** Of them, the ones it describes anew. */
  revisions: number;
  retired: number;
  /** Series whose reading stands now, those of this poll included. */
  active: number;
  /** Series that were stored before this poll, expired ones included. */
  before: number;
}

export const productOf = (property: string, channel: boolean) =>
  channel ? `${property}/channel` : property;

export function populationFor(products: Record<string, Population>, key: string): Population {
  products[key] ??= { births: 0, overlap: 0, revisions: 0, retired: 0, active: 0, before: 0 };
  return products[key];
}

/** New series, and descriptions, that pass in a day however small a feed is. */
const LEAST_CHANGED = 100;
/** The bytes of new descriptions that do. */
const LEAST_BYTES = 2 ** 20;
/** How many times a day a network may be described anew. */
const DESCRIBED_DAILY = 4;
/** How many changes a day get in by having lasted, so that ids renewed by the hour stay bounded too. */
const CONFIRMED_DAILY = 4;
const DAY_HOURS = 24;
const HOUR_MS = 3_600_000;

/** How much of what is new a poll is compared by, and how much of earlier polls is remembered. */
const SAMPLED = 50;
const REMEMBERED = 1000;

/**
 * Adds something new to the sample of its poll: the digests that sort first, so that
 * polls with the same news keep the same ones. No id is stored.
 */
export function noteNews(sample: string[], item: string): void {
  const digest = createHash("sha256").update(item).digest("base64url").slice(0, 16);
  const last = sample[SAMPLED - 1];
  if ((last !== undefined && digest >= last) || sample.includes(digest)) return;
  sample.push(digest);
  sample.sort();
  if (sample.length > SAMPLED) sample.pop();
}

interface Hour {
  hour: number;
  /** Of the descriptions written in it. */
  bytes: number;
  /** The changes that got in by having lasted. What they brought counts nowhere else. */
  confirmed: number;
  products: Record<
    string,
    { opening: number; births: number; revisions: number; replacements: number }
  >;
}

/** Something new that polls brought which were held back: its digest, since when and in how many. */
type Seen = [digest: string, since: number, polls: number];

export interface TurnoverState {
  /** How many series stood when a poll last listed them all, or when a change had lasted. */
  population: Record<string, number>;
  /** The bytes one series' description took at first. */
  seriesBytes?: number | undefined;
  /** The UTC hours that the last day touches. */
  hours: Hour[];
  /** What was new in the polls held back, the latest first. */
  held?: Seen[] | undefined;
}

export interface TurnoverPoll {
  /** When it was, in ms. */
  at: number;
  bytes: number;
  products: Record<string, Population>;
  /** The sample of what is new in it ({@link noteNews}). */
  news: readonly string[];
  /** Whether its source's ids stand for the same things from poll to poll. */
  stable: boolean;
  complete: boolean;
  /** The same change of its places was found to last already. */
  confirmed?: boolean | undefined;
  maxActive: number;
}

/** A poll that is not published, with what the next one has to be compared with. */
export class SeriesHeldBack extends Error {
  constructor(
    why: string,
    readonly state: TurnoverState,
  ) {
    super(`held back: ${why}. What is stored stands until it expires`);
  }
}

/** Notes what is new in a poll that trips, and whether most of it has lasted. */
function lasting(held: readonly Seen[], { at, news }: TurnoverPoll) {
  const before = new Map(held.map((seen) => [seen[0], seen]));
  const now = news.map((digest): Seen => {
    const [, since, polls] = before.get(digest) ?? [digest, at, 0];
    return [digest, Math.min(since, at), polls + 1];
  });
  const lasts = ([, since, polls]: Seen) =>
    polls >= SHRINK_CONFIRM_ANSWERS && at - since >= SHRINK_CONFIRM_SEC * 1000;
  const rest = held.filter(([digest]) => !news.includes(digest));
  // More than half of it came in as many polls as this one, or in more.
  const middle = [...now].sort((a, b) => a[2] - b[2] || b[1] - a[1])[Math.ceil(now.length / 2) - 1];
  return {
    confirmed: 2 * now.filter(lasts).length > now.length,
    held: [...now, ...rest].slice(0, REMEMBERED),
    polls: middle?.[2] ?? 0,
    since: middle?.[1] ?? at,
  };
}

const iso = (ms: number) => new Date(ms).toISOString();

/**
 * What a poll leaves of the limits of its source, or {@link SeriesHeldBack} where it is
 * past one and what is new in it has not lasted.
 */
export function checkTurnover(prior: TurnoverState | undefined, poll: TurnoverPoll): TurnoverState {
  const { at, products, stable, complete } = poll;
  // A clock set back a little stays in the hour it was in. One that ran far ahead says nothing.
  const near = prior?.hours.filter((h) => h.hour * HOUR_MS <= at + DAY_HOURS * HOUR_MS) ?? [];
  const hour = Math.max(Math.floor(at / HOUR_MS), near.at(-1)?.hour ?? 0);
  const hours = near.filter((h) => h.hour >= hour - DAY_HOURS);
  const population = { ...prior?.population };
  const current: Hour = { hour, bytes: 0, confirmed: 0, products: {} };
  const entries = Object.entries(products);
  const total = entries.reduce((sum, [, p]) => sum + p.active, 0);
  let tripped: string | undefined;
  let size = 0;
  let changed = 0;
  let inventory = true;
  for (const [product, p] of entries) {
    const held = Math.max(0, p.active + p.retired - p.births);
    const known = Math.max(held, p.overlap);
    // The first list is an inventory, and so is that of an output there was nothing of.
    const initial = p.before === 0 || (complete && population[product] === undefined);
    // A part of the list does not raise what the next part is measured by.
    const opening = hours.find((h) => h.products[product])?.products[product]?.opening;
    const base = population[product] ?? (complete ? undefined : opening) ?? held;
    const missing = Math.max(held, population[product] ?? 0) - p.overlap;
    const counted = {
      opening: p.active,
      births: stable && !initial ? p.births : 0,
      revisions: stable ? p.revisions : 0,
      replacements:
        stable && !initial && complete ? Math.min(p.births, Math.max(p.retired, missing)) : 0,
    };
    current.products[product] = counted;
    size += base || p.active;
    changed += p.births + p.revisions;
    if (!initial || p.revisions) inventory = false;
    const day = (key: "births" | "revisions" | "replacements") =>
      hours.reduce((sum, h) => sum + (h.products[product]?.[key] ?? 0), counted[key]);
    const here = `This poll brings ${p.births} new ones and has ${p.overlap} of the ${Math.max(known, population[product] ?? 0)} known before`;
    if (p.births && total > poll.maxActive)
      throw new SeriesHeldBack(
        `it would have ${total} series in all, and a source may have ${poll.maxActive}. ` +
          "It waits until enough of them have expired, or you keep fewer outputs of it or raise OPENCONDITIONS_MAX_OBSERVATIONS_PER_POLL",
        { population: {}, hours: [], ...prior },
      );
    const { replacements } = counted;
    const births = Math.max(LEAST_CHANGED, base);
    const revisions = DESCRIBED_DAILY * births;
    if (
      (replacements >= 2 && 2 * replacements > known) ||
      (replacements && day("replacements") >= 2 && 2 * day("replacements") > base)
    )
      tripped ??= `${day("replacements")} of ${base} series of ${product} replaced within a day. ${here}`;
    else if (counted.births && day("births") > births)
      tripped ??= `${day("births")} new series of ${product} within a day, and up to ${births} pass at once. ${here}`;
    else if (counted.revisions && day("revisions") > revisions)
      tripped ??= `${day("revisions")} series of ${product} described anew within a day, and up to ${revisions} pass at once. ${here}`;
  }
  const perSeries = changed ? poll.bytes / changed : undefined;
  const seriesBytes = prior?.seriesBytes ?? perSeries;
  current.bytes = stable && !inventory ? poll.bytes : 0;
  const bytes = hours.reduce((sum, h) => sum + h.bytes, current.bytes);
  const mostBytes = Math.max(LEAST_BYTES, DESCRIBED_DAILY * size * (seriesBytes ?? 0));
  if (current.bytes && poll.news.length && bytes > mostBytes)
    tripped ??= `${Math.round(bytes)} bytes of new descriptions within a day, and up to ${Math.round(mostBytes)} pass at once`;

  if (tripped === undefined) {
    if (complete) for (const [product, p] of entries) population[product] = p.active;
    // Parts of a list take turns. Only a whole one says that what it lacks is gone.
    return {
      population,
      seriesBytes,
      hours: joined(hours, current),
      held: complete ? undefined : prior?.held,
    };
  }
  const seen = lasting(prior?.held ?? [], poll);
  const earlier = hours.filter((h) => h.confirmed > 0);
  const today = earlier.reduce((sum, h) => sum + h.confirmed, 0);
  if ((poll.confirmed || seen.confirmed) && today < CONFIRMED_DAILY) {
    for (const [product, p] of entries) if (p.active) population[product] = p.active;
    for (const counted of Object.values(current.products))
      Object.assign(counted, { births: 0, revisions: 0, replacements: 0 });
    // What was counted before says nothing of the network as it is from now on.
    const since = earlier.map((h) => ({ ...h, bytes: 0, products: {} }));
    return {
      population,
      seriesBytes: perSeries ?? seriesBytes,
      hours: joined(since, { ...current, bytes: 0, confirmed: 1 }),
    };
  }
  const next = ((earlier[0]?.hour ?? hour) + DAY_HOURS + 1) * HOUR_MS;
  const goesOn =
    today >= CONFIRMED_DAILY
      ? `${today} such changes were published within a day. The next can follow after ${iso(next)}`
      : `It is published by itself once most of what is new came in ${SHRINK_CONFIRM_ANSWERS} polls over at least ${SHRINK_CONFIRM_SEC / 60} minutes. ` +
        (seen.polls === 1 && prior?.held?.length
          ? "Each poll so far brought other ones. Set renewsIds for a publisher that always gives new ids"
          : `So far it came in ${seen.polls}, the first at ${iso(seen.since)}`);
  throw new SeriesHeldBack(`${tripped}. ${goesOn}`, {
    population: {},
    hours: [],
    ...prior,
    held: seen.held,
  });
}

/** The hours with what a poll adds to its own. */
function joined(hours: readonly Hour[], add: Hour): Hour[] {
  const last = hours.at(-1);
  if (last?.hour !== add.hour) return [...hours, add];
  const products = { ...last.products };
  for (const [product, p] of Object.entries(add.products)) {
    const old = products[product];
    products[product] = {
      opening: old?.opening || p.opening,
      births: (old?.births ?? 0) + p.births,
      revisions: (old?.revisions ?? 0) + p.revisions,
      replacements: (old?.replacements ?? 0) + p.replacements,
    };
  }
  const sum = { bytes: last.bytes + add.bytes, confirmed: last.confirmed + add.confirmed };
  return [...hours.slice(0, -1), { ...last, ...sum, products }];
}

const store = (tx: Sql, sourceId: string, state: TurnoverState) => tx`
  INSERT INTO conditions.observation_turnover (source_id, state)
  VALUES (${sourceId}, ${JSON.stringify(state)}::text::jsonb)
  ON CONFLICT (source_id) DO UPDATE SET state = excluded.state`;

/** Keeps what a poll held back brought, once what it stored is rolled back. */
export const noteHeldBack = async (tx: Sql, sourceId: string, { state }: SeriesHeldBack) => {
  await store(tx, sourceId, state);
};

/** The source publication lock serializes the ledger with the candidate. */
export async function guardTurnover(
  tx: Sql,
  sourceId: string,
  ctx: WriteContext,
  complete: boolean,
  turnover: SeriesTurnover,
  retired: EndedSeries[],
) {
  const { products, bytes, news } = turnover;
  for (const row of retired) {
    const key = productOf(row.property, true);
    populationFor(products, key).retired++;
  }
  // No growth or membership change: leave the ledger and the source index alone.
  if (!retired.length && (!Object.keys(products).length || (!turnover.births && !bytes))) return;
  const counts = await tx<{ property: string; channel: boolean; active: number; stored: number }[]>`
    SELECT property, component_key IS NOT NULL AS channel, count(*)::int AS stored,
           count(*) FILTER (WHERE (expires_at IS NULL OR expires_at > ${ctx.now}::timestamptz)
             AND (NOT (reading ? 'validUntil') OR (reading->>'validUntil')::timestamptz > ${ctx.now}::timestamptz)
           )::int AS active
    FROM conditions.observation_latest
    WHERE source_id=${sourceId} AND access_mode='bulk' AND subject_kind='feature'
      AND NOT (reading ? 'forecast') AND template #>> '{provenance,origin}'='feed'
    GROUP BY property, component_key IS NOT NULL`;
  for (const { property, channel, active, stored } of counts) {
    const product = populationFor(products, productOf(property, channel));
    product.active = active;
    product.before += stored;
  }
  const [row] = await tx<{ state: TurnoverState }[]>`
    SELECT state FROM conditions.observation_turnover WHERE source_id=${sourceId}`;
  const state = checkTurnover(row?.state, {
    at: Date.parse(ctx.now),
    complete,
    stable: ctx.stableSeries === true,
    confirmed: ctx.confirmedChange,
    products,
    bytes,
    news,
    maxActive: ctx.maxObservationsPerPoll ?? maxObservationsPerPollFromEnv(),
  });
  await store(tx, sourceId, state);
}
