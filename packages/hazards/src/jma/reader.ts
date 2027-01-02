import {
  type AnsweredRequest,
  emptyParseOutput,
  type FeedPayloads,
  latestStated,
  type ParseContext,
  type ParseOutput,
  type PlanContext,
  type PlanDecision,
  type ReadAnswer,
} from "@openconditions/ingest-framework/importer";
import type { HazardsReaderFeed } from "../feed-schema.js";
import {
  JMA_STATE_VERSION,
  readJmaCheckpoint,
  reduceJma,
  writeJmaCheckpoint,
} from "./checkpoint.js";
import { jmaDataUrl, readJmaIndex } from "./index.js";
import { JMA_CHANNELS, JMA_DATA, JMA_GAP_MS, JMA_STATE_BYTES } from "./operations.js";
import { JMA_FAMILIES, type JmaFamily, type JmaReport, readJmaReport } from "./report.js";
import { jmaSituations } from "./situations.js";

/** Reports asked for at a time: an unusable one stops the poll after the rest of its batch. */
const BATCH = 16;
/** The reports one channel may select in a poll. */
const MAX_REPORTS = 1_000;

/** Where a plan stands: the channels still to read, and the reports the current one selected. */
interface Progress {
  channels: string[];
  selected: string[];
}

/** The indexes a poll reads, in order; the long ones first after a gap. */
function channelsOf(feed: HazardsReaderFeed, ctx: ParseContext): string[] {
  const channels = JMA_CHANNELS[feed.product as keyof typeof JMA_CHANNELS];
  if (channels === undefined) throw new Error("JMA: unsupported product");
  const gap =
    ctx.state === undefined || Date.parse(ctx.fetchedAt) - Date.parse(ctx.state.asOf) > JMA_GAP_MS;
  return channels.flatMap((channel) => (gap ? [`${channel}_l`, channel] : [channel]));
}

/** The families a channel is read for: of the volcano and earthquake one, only the feed's own. */
const familiesOf = (feed: HazardsReaderFeed, channel: string): JmaFamily[] =>
  JMA_FAMILIES.filter((family) =>
    feed.product === "quakes"
      ? family.startsWith("VXSE")
      : channel.startsWith("extra")
        ? family.startsWith("VPWW")
        : family === "VFVO50",
  );

const familyOf = (message: string) => jmaDataUrl(`${JMA_DATA}${message}.xml`).family as JmaFamily;

const bodyOf = ({ body }: AnsweredRequest): Buffer => {
  if (body === undefined) throw new Error("JMA: missing response body");
  return body;
};

/**
 * One channel after the other: its indexes, then the reports they select, each
 * read here once, so the host keeps no document that cannot be used.
 */
export function planJma(
  feed: HazardsReaderFeed,
  answers: readonly AnsweredRequest[],
  ctx: PlanContext,
): PlanDecision {
  const progress = (ctx.progress as Progress | undefined) ?? {
    channels: channelsOf(feed, ctx),
    selected: [],
  };
  const read: ReadAnswer[] = [];
  let refuse: string | undefined;
  for (const [receipt, answer] of answers.entries()) {
    const { operation, arguments: asked } = answer;
    try {
      if (operation === "index") {
        const channel = String(asked["channel"]);
        const { updated, urls } = readJmaIndex(bodyOf(answer), familiesOf(feed, channel));
        progress.selected = [
          ...new Set([
            ...progress.selected,
            ...urls.map((url) => url.slice(JMA_DATA.length, -".xml".length)),
          ]),
        ].sort();
        read.push({ receipt, publishedAt: new Date(updated).toISOString() });
      } else {
        readJmaReport(bodyOf(answer), familyOf(String(asked["message"])));
        read.push({ receipt });
      }
    } catch (error) {
      // The answers after it are paid for as well: what of them is sound is kept.
      refuse ??= error instanceof Error ? error.message : String(error);
    }
  }
  if (refuse !== undefined) return { refuse, read };
  if (progress.selected.length > MAX_REPORTS) {
    return { refuse: "JMA: poll payload count ceiling", read };
  }
  const [next, ...rest] = progress.channels;
  // The recent index of a channel follows its long one before any report.
  const [last] = answers.slice(-1);
  const indexing = last?.operation === "index" && String(last.arguments["channel"]) === `${next}_l`;
  if (progress.selected.length > 0 && !indexing) {
    return {
      operations: progress.selected
        .slice(0, BATCH)
        .map((message) => ({ operation: "report", arguments: { message } })),
      read,
      progress: { ...progress, selected: progress.selected.slice(BATCH) },
    };
  }
  if (next === undefined) return { finish: true, read };
  return {
    operations: [{ operation: "index", arguments: { channel: next } }],
    read,
    progress: { ...progress, channels: rest },
  };
}

/** The reports a poll acquired, held against every one before them, as the units in force. */
export function parseJma(
  feed: HazardsReaderFeed,
  _payloads: FeedPayloads,
  ctx: ParseContext,
): ParseOutput {
  const at = Date.parse(ctx.fetchedAt);
  if (ctx.answers === undefined) throw new Error("JMA requires the answers of a planned poll");
  const reports = ctx.answers.flatMap((answer): JmaReport[] => {
    if (answer.operation !== "report") return [];
    const message = String(answer.arguments["message"]);
    return [
      {
        ...readJmaReport(bodyOf(answer), familyOf(message)),
        messageUrl: `${JMA_DATA}${message}.xml`,
        acquiredAt: answer.fetchedAt,
      },
    ];
  });
  if (
    reports.some(
      (report) => Date.parse(report.controlAt) > latestStated(report.acquiredAt ?? ctx.fetchedAt),
    )
  )
    throw new Error("JMA: future report revision clock");
  const lifecycle = reduceJma(ctx.state && readJmaCheckpoint(ctx.state.data), reports, {
    at,
    warnings: feed.product === "alerts",
  });
  return {
    ...emptyParseOutput(),
    situations: jmaSituations(feed, lifecycle.native, ctx.fetchedAt),
    state: { version: JMA_STATE_VERSION, data: writeJmaCheckpoint(lifecycle, JMA_STATE_BYTES) },
  };
}
