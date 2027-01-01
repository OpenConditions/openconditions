import {
  accountFor,
  defineImporter,
  emptyParseOutput,
  type FeedPayloads,
  type ParseContext,
  recordSkipped,
  type StatusIndex,
} from "@openconditions/ingest-framework/importer";
import { occupancyDrafts, type ParkingReaderFeed, siteDraft } from "@openconditions/parking";

/**
 * A format nobody has: car parks as lines of `id|lon|lat|name|spaces`, and
 * their free spaces as lines of `id|free`. It is written as any reader package
 * of the domain is, for a test that the service needs no change to run it.
 */

const lines = (bodies: readonly Buffer[] = []) =>
  bodies.flatMap((body) => {
    const text = body.toString("utf8");
    // Each list ends in a line break, the one way to tell a cut one.
    if (!text.endsWith("\n")) throw new Error("the list of car parks is cut");
    accountFor(body);
    return text.split("\n").filter(Boolean);
  });

function states(
  feed: ParkingReaderFeed,
  payloads: FeedPayloads,
  ctx: ParseContext,
  index: StatusIndex,
) {
  const observations = [];
  let rejected = 0;
  for (const line of lines(payloads["status"])) {
    const [stationId = "", free = ""] = line.split("|");
    const point = index.get(stationId)?.[0]?.point;
    if (point === undefined || !/^\d+$/.test(free)) {
      rejected++;
      continue;
    }
    observations.push(
      ...occupancyDrafts(
        feed,
        { stationId, at: ctx.fetchedAt, point: [point[0], point[1]] },
        { available: Number(free) },
        ctx,
      ),
    );
  }
  return { observations, rejected };
}

export default defineImporter<ParkingReaderFeed>({
  family: "parking/boards",
  slots: {
    "parking/boards": {
      full(feed, payloads, ctx) {
        const out = emptyParseOutput();
        const index = new Map<string, { stationId: string; point: [number, number] }[]>();
        for (const line of lines(payloads["main"])) {
          const [stationId = "", lon, lat, name = ""] = line.split("|");
          const point: [number, number] = [Number(lon), Number(lat)];
          if (stationId === "" || !point.every(Number.isFinite)) {
            recordSkipped(feed.id, "malformed");
            continue;
          }
          index.set(stationId, [{ stationId, point }]);
          const site = { stationId, point, lang: "en", name, type: "off_street" } as const;
          out.features.push(siteDraft(feed, site, ctx.fetchedAt));
        }
        const { observations, rejected } = states(feed, payloads, ctx, index);
        return { ...out, observations, rejected, statusIndex: index };
      },
      status: states,
    },
  },
});
