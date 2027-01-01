import { type CatalogFeed, guardOptionsFromEnv } from "@openconditions/ingest-framework";
import { describe, expect, it } from "vitest";
import { factsOf } from "../domains.js";
import { DEFAULT_SETTINGS, withSettings } from "../instance/configuration.js";
import { waitAfterRestore } from "../setup/recovery.js";
import { REPO_CATALOG, repoFeed } from "./helpers/catalog.js";

const ALL = [...REPO_CATALOG.feeds, ...REPO_CATALOG.discovered, ...REPO_CATALOG.disabled];
const data = (feed: CatalogFeed) =>
  Object.values(feed.endpoints).filter(({ decoder }) => decoder === undefined);
/** Until no request of before can be under way, a publisher's minute included. */
const transportSec = (feed: CatalogFeed) =>
  Math.max(
    guardOptionsFromEnv({}).timeoutMs / 1000,
    ...Object.values(feed.endpoints).map(({ timeoutSec = 0 }) => timeoutSec),
  ) + 120;

describe("how long a feed is left alone after a restore", () => {
  it("is never more than an hour or its shortest interval without a declared limit, over the whole catalogue", () => {
    let slow = 0;
    for (const feed of ALL) {
      const { seconds, nextDay } = waitAfterRestore(feed, {});
      const shortest = Math.min(...data(feed).map(({ cadenceSec }) => cadenceSec));
      const polled = feed.accessMode !== "on_demand";
      const limited =
        feed.dailyByAccount !== undefined || (polled && feed.requestLimits?.perDay !== undefined);
      expect(nextDay, feed.id).toBe(limited);
      expect(seconds, feed.id).toBeGreaterThanOrEqual(transportSec(feed));
      // Italy's register comes from a mirror with a budget of its own for a day.
      if (factsOf(feed).delivery === "generation") {
        expect(seconds, feed.id).toBeGreaterThanOrEqual(86_400);
        continue;
      }
      expect(seconds, feed.id).toBe(
        Math.max(transportSec(feed), polled ? Math.min(shortest, 3600) : 0),
      );
      if (polled && Math.max(...data(feed).map((e) => e.cadenceSec)) > seconds) slow++;
    }
    // Many feeds have an endpoint slower than that, and none of them waits for it.
    expect(slow).toBeGreaterThan(20);
  });

  it("brings weather warnings back in minutes, whatever their monthly shapes ask for", () => {
    for (const id of ["de-dwd-alerts", "eu-meteoalarm-alerts"]) {
      const feed = repoFeed(id);
      expect(Math.max(...data(feed).map(({ cadenceSec }) => cadenceSec)), id).toBe(2_592_000);
      expect(waitAfterRestore(feed, {}), id).toEqual({
        seconds: Math.max(transportSec(feed), feed.cadenceSec),
        nextDay: false,
      });
      expect(waitAfterRestore(feed, {}).seconds, id).toBeLessThanOrEqual(600);
    }
  });

  it("keeps an interval the operator lengthened, up to an hour", () => {
    const feed = repoFeed("fr-irve-charging");
    const slower = (status: number) =>
      withSettings(feed, { ...DEFAULT_SETTINGS, cadence: { status } });
    expect(waitAfterRestore(feed, {}).seconds).toBe(600);
    expect(waitAfterRestore(slower(1800), {}).seconds).toBe(1800);
    expect(waitAfterRestore(slower(7200), {}).seconds).toBe(3600);
  });
});
