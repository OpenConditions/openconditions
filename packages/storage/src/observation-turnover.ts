import type { Sql } from "./bulk.js";
import { maxObservationsPerPollFromEnv } from "./caps.js";
import type { EndedSeries, SeriesTurnover } from "./observation-rows.js";
import type { WriteContext } from "./write-records.js";

export interface Population {
  births: number;
  overlap: number;
  revisions: number;
  retired: number;
  active: number;
}

export const productOf = (property: string, channel: boolean) =>
  channel ? `${property}/channel` : property;
const emptyPopulation = (): Population => ({
  births: 0,
  overlap: 0,
  revisions: 0,
  retired: 0,
  active: 0,
});

export function populationFor(products: Record<string, Population>, key: string): Population {
  products[key] ??= emptyPopulation();
  return products[key];
}

interface Sample {
  hour: number;
  bytes: number;
  products: Record<string, Population>;
}

interface Hour extends Omit<Sample, "products"> {
  firstBytes: number;
  products: Record<string, Population & { opening: number; replacements: number }>;
}

export interface TurnoverState {
  /** First complete inventory. Repeating a failed publication cannot raise the limits. */
  population: Record<string, number>;
  metadataBytes?: number;
  hours: Hour[];
}

/** Keep the intersecting UTC hours, including both ends of a rolling day. */
export function checkTurnover(
  prior: TurnoverState | undefined,
  poll: Sample & { stable: boolean; complete: boolean; maxActive: number },
): TurnoverState {
  const hour = Math.max(poll.hour, prior?.hours.at(-1)?.hour ?? poll.hour);
  const hours = prior?.hours.filter((h) => h.hour >= hour - 24) ?? [];
  const previous = hours.at(-1);
  const current: Hour =
    previous?.hour === hour
      ? { ...previous, products: { ...previous.products } }
      : { hour, bytes: 0, firstBytes: poll.bytes, products: {} };
  const population = { ...prior?.population };
  const total = Object.values(poll.products).reduce((sum, p) => sum + p.active, 0);
  for (const [product, p] of Object.entries(poll.products)) {
    const held = Math.max(0, p.active + p.retired - p.births);
    const replacements = poll.complete
      ? Math.min(p.births, Math.max(p.retired, held - p.overlap))
      : 0;
    // Until a complete inventory arrives, don't let each partial batch
    // expand the next batch's allowance. Keep its first observed size.
    const opening = hours.find((h) => h.products[product]?.opening)?.products[product]?.opening;
    const base = population[product] ?? (poll.complete ? undefined : opening) ?? held;
    const fail = (why: string) => {
      throw new Error(
        `Held back ${product} series turnover (${why}), ${p.births} new, ${p.overlap} of ${held} retained, ${poll.bytes} new metadata bytes`,
      );
    };
    if (p.births && total > poll.maxActive) fail(`${total} active`);
    const rolling = (key: "replacements" | "births" | "revisions") =>
      hours.reduce((sum, h) => sum + (h.products[product]?.[key] ?? 0), 0);
    // Initial acquisition is inventory, not turnover. Explicitly renewed IDs
    // have no overlap contract. Expiries and cancellations spend no budget.
    const initial = poll.complete && population[product] === undefined;
    const births = base && poll.stable && !initial ? p.births : 0;
    const revisions = poll.stable ? p.revisions : 0;
    const replaced = poll.stable ? replacements : 0;
    if (replaced) {
      const count = rolling("replacements") + replaced;
      if ((replaced >= 2 && 2 * replaced > held) || (count >= 2 && 2 * count > base))
        fail(`${count} replacements`);
    }
    if (births && rolling("births") + births > Math.max(2, base)) fail("rolling births");
    if (revisions && rolling("revisions") + revisions > 4 * Math.max(1, base))
      fail("rolling revisions");
    if (poll.complete && p.active) population[product] ??= p.active;
    const old = current.products[product];
    current.products[product] = {
      opening: old?.opening || p.active,
      active: p.active,
      overlap: p.overlap,
      births: (old?.births ?? 0) + births,
      revisions: (old?.revisions ?? 0) + revisions,
      retired: (old?.retired ?? 0) + p.retired,
      replacements: (old?.replacements ?? 0) + replaced,
    };
  }
  const metadataBytes =
    prior?.metadataBytes ?? (poll.complete && poll.bytes ? poll.bytes : undefined);
  // A partial acquisition never approves a larger baseline. Account for
  // its additions too, even if the source only ever publishes partial data.
  const bytes = poll.stable && (prior?.metadataBytes || !poll.complete) ? poll.bytes : 0;
  const referenceBytes = metadataBytes ?? hours.find((h) => h.firstBytes)?.firstBytes ?? poll.bytes;
  if (
    bytes &&
    bytes + hours.reduce((sum, h) => sum + h.bytes, 0) > Math.max(1_048_576, 4 * referenceBytes)
  )
    throw new Error(
      `Held back series turnover (rolling metadata bytes), ${poll.bytes} new metadata bytes`,
    );
  current.firstBytes ||= poll.bytes;
  current.bytes += bytes;
  if (previous?.hour === hour) hours.pop();
  hours.push(current);
  return { population, metadataBytes, hours };
}

/** The source publication lock serializes the ledger with the candidate. */
export async function guardTurnover(
  tx: Sql,
  sourceId: string,
  ctx: WriteContext,
  complete: boolean,
  turnover: SeriesTurnover,
  retired: EndedSeries[],
) {
  const { products, bytes } = turnover;
  for (const row of retired) {
    const key = productOf(row.property, true);
    populationFor(products, key).retired++;
  }
  // No growth or membership change: leave the ledger and the source index alone.
  if (!retired.length && (!Object.keys(products).length || (!turnover.births && !bytes))) return;
  const counts = await tx<{ property: string; channel: boolean; active: number }[]>`
    SELECT property, component_key IS NOT NULL AS channel, count(*)::int AS active
    FROM conditions.observation_latest
    WHERE source_id=${sourceId} AND access_mode='bulk' AND subject_kind='feature'
      AND NOT (reading ? 'forecast') AND template #>> '{provenance,origin}'='feed'
      AND (expires_at IS NULL OR expires_at > ${ctx.now}::timestamptz)
      AND (NOT (reading ? 'validUntil') OR (reading->>'validUntil')::timestamptz > ${ctx.now}::timestamptz)
    GROUP BY property, component_key IS NOT NULL`;
  for (const { property, channel, active } of counts)
    populationFor(products, productOf(property, channel)).active = active;
  const [stored] = await tx<{ state: TurnoverState }[]>`
    SELECT state FROM conditions.observation_turnover WHERE source_id=${sourceId}`;
  const state = checkTurnover(stored?.state, {
    hour: Math.floor(Date.parse(ctx.now) / 3_600_000),
    complete,
    stable: ctx.stableSeries === true,
    products,
    bytes,
    maxActive: ctx.maxObservationsPerPoll ?? maxObservationsPerPollFromEnv(),
  });
  await tx`INSERT INTO conditions.observation_turnover (source_id,state)
    VALUES (${sourceId},${JSON.stringify(state)}::text::jsonb)
    ON CONFLICT (source_id) DO UPDATE SET state=excluded.state`;
}
