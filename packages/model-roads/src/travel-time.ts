import { CARRIAGEWAYS, defineKind, defineProperty, quantityIn } from "@openconditions/model";
import { z } from "zod";
import { TRAFFIC_EQUIPMENT } from "./infrastructure.js";

const DOMAIN = "roads";
const MINUTE = 60;

/** DATEX II `TravelTimeTypeEnum`: how a publisher arrived at a journey time. */
export const TRAVEL_TIME_METHODS = ["best", "estimated", "instantaneous", "reconstituted"] as const;
const score = z.number().min(0).max(100).optional();

/**
 * Travel-time routes: stretches between two named points an authority
 * publishes a journey time for (DATEX II predefined itineraries, the
 * signs' "Seattle to Bellevue 22 min"). A route is not a measurement site:
 * it is defined for the time it reports, whatever measures it.
 */
export const ROADS_TRAVEL_TIME_KINDS = [
  defineKind({
    class: "feature",
    code: "travel_time_route",
    domain: DOMAIN,
    version: "1.1",
    description: "A route between two named points with a published journey time.",
    details: (k) => ({
      length: quantityIn("m").optional(),
      /** The journey time at free flow, as the publisher defines it for the route. */
      freeFlowTravelTime: quantityIn("s").optional(),
      fromName: k.Text.optional(),
      toName: k.Text.optional(),
      /** What observes the traffic the time is made from; vehicles reporting their position are `probe`. */
      equipment: z.enum(TRAFFIC_EQUIPMENT).optional(),
      /** The carriageways the route starts and ends on, as the publisher states them. */
      startCarriageway: z.enum(CARRIAGEWAYS).optional(),
      endCarriageway: z.enum(CARRIAGEWAYS).optional(),
    }),
  }),
];

export const ROADS_TRAVEL_TIME_PROPERTIES = [
  defineProperty({
    code: "traffic.travel_time",
    domain: DOMAIN,
    version: "1.1",
    description: "The journey time along a route.",
    result: { type: "quantity", unit: "s" },
    measurement: () => ({
      /** How the publisher arrived at the time; `reconstituted` adds up the times of shorter stretches. */
      method: z.enum(TRAVEL_TIME_METHODS).optional(),
      /**
       * The length of the route the time is for. The route's own `length` is
       * its present one, which a publisher can correct after the reading.
       */
      routeLength: quantityIn("m").optional(),
      /** The time the publisher normally expects now. It says nothing about free flow. */
      expected: quantityIn("s").optional(),
      /** Share of the route's length the publisher had data for. */
      availabilityPct: score,
      /** The publisher's score for how well vehicles covered the route. It is not a vehicle count. */
      coveragePct: score,
      /** The publisher's score for how recent the data behind the time are; 100 is the most recent. */
      timelinessPct: score,
    }),
    subjects: [{ kind: "feature", featureKinds: ["travel_time_route"] }],
    freshnessWindowSec: 15 * MINUTE,
    retention: { latestOnly: true },
    routingRelevant: true,
  }),
];
