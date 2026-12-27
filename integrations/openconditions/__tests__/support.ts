import type {
  createMockIntegrationContext,
  FakeHttpRequest,
} from "@openmapx/integration-sdk/testing";
import { assert, expect } from "vitest";
import { createOpenConditionsClient } from "../src/backend/client.js";
import type { LatestReading, Rec } from "../src/backend/features/record.js";
import { createLiveSources, type LiveSources } from "../src/backend/sources.js";

/** A value the fixture is known to hold; the test fails if it is missing. */
export function found<T>(value: T | null | undefined, what = "fixture value"): T {
  assert.exists(value, `${what} is missing`);
  return value;
}

export { nth } from "@openmapx/integration-sdk/testing";

/** Expected host registration and domain pairs, independent of the manifest and setup. */
export const PROVIDERS = [
  ["roadConditions", "road-conditions"],
  ["fuelStations", "fuel-stations"],
  ["parkingSites", "parking-sites"],
  ["chargingSites", "charging-sites"],
  ["cameras", "cameras"],
  ["messageSigns", "message-signs"],
  ["roadWeather", "road-weather"],
  ["serviceVehicles", "service-vehicles"],
  ["borderCrossings", "border-crossings"],
  ["hazards", "hazards"],
] as const;

export function expectProviders(
  registered: ReturnType<typeof createMockIntegrationContext>["registered"],
  mode: "configured" | "bare",
) {
  for (const [key, domain] of PROVIDERS) {
    expect(
      registered[key].map((provider) => provider.id),
      `${mode} ${domain}`,
    ).toEqual(mode === "configured" ? [`${domain}-openconditions`] : []);
  }
}

export const BASE_URL = "http://openconditions.test:4100";
export type Responder = (req: FakeHttpRequest) => unknown;
export type SiteBody = {
  records: Rec[];
  latest: Record<string, LatestReading[]>;
  offers: Record<string, Rec[]>;
};

export const listing =
  (answer: unknown): Responder =>
  (req) =>
    req.url === `${BASE_URL}/features` ? answer : undefined;

export const NOT_FOUND = { status: 404, headers: {}, body: { error: "no such feature" } };

export function cursorOf(req: FakeHttpRequest): string | undefined {
  const cursor = req.options?.params?.cursor;
  return typeof cursor === "string" ? cursor : undefined;
}

/** Stateless defaults for tests independent of the source list. */
export const EVERY_SOURCE: Readonly<LiveSources> = Object.freeze({
  ready: true,
  has: () => true,
  link: () => undefined,
  noticeOf: () => undefined,
  fireSources: () => [],
});

/** A fresh list populated just as the source sync would populate it. */
export function listed(...ids: string[]) {
  const live = createLiveSources();
  live.update(ids.map((sourceId) => ({ sourceId, url: `https://${sourceId}.example` })));
  return live;
}

/** A configured OpenConditions client; the test fails if the arguments configure none. */
export function connectedClient(...args: Parameters<typeof createOpenConditionsClient>) {
  return found(createOpenConditionsClient(...args), "the OpenConditions client");
}

/** The licensing an attribution carries; the test fails without one. */
export function licensingOf<L>(
  attribution: { readonly sourceId?: string; readonly licensing?: L } | undefined,
): L {
  assert.isDefined(attribution, "the attribution is missing");
  assert.isDefined(
    attribution.licensing,
    `${attribution.sourceId ?? "the attribution"} carries no licensing`,
  );
  return attribution.licensing;
}

/** The first record of a `/features` answer; the test fails if it has none. */
export function recordOf<R>(answer: { readonly records: readonly R[] }): R {
  return found(answer.records[0], "the answer's record");
}

/** The latest readings a `/features` answer expands for one feature; the test fails without them. */
export function latestOf<R>(
  answer: { readonly latest: Readonly<Record<string, R[]>> },
  featureId: string,
): R[] {
  return found(answer.latest[featureId], `the readings of ${featureId}`);
}

/** The offers a `/features` answer expands for one feature; the test fails without them. */
export function offersOf<R>(
  answer: { readonly offers: Readonly<Record<string, R[]>> },
  featureId: string,
): R[] {
  return found(answer.offers[featureId], `the offers of ${featureId}`);
}
