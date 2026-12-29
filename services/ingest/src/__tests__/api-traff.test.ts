import Fastify from "fastify";
import type postgres from "postgres";
import { expect, it, onTestFinished, vi } from "vitest";
import { registerApiRoutes } from "../api/routes.js";
import * as snapshot from "../api/traff.js";
import { registry, situationDraft } from "./helpers/situations.js";

it("returns a partial speed only on the explicit TraFF opt-in request", async () => {
  const base = situationDraft("partial");
  const work = {
    ...base,
    kind: "roadworks",
    type: "works",
    subtype: undefined,
    details: { kind: "roadworks", v: 1 },
    location: {
      ...(base["location"] as Record<string, unknown>),
      direction: { value: "both", basis: "text" },
    },
    effects: [
      {
        id: "partial/speed_limit",
        kind: "speed_limit",
        v: 1,
        applicability: { kind: "all" },
        compliance: "mandatory",
        normalization: "partial",
        limit: { value: 50, unit: "km/h" },
        partialLength: { value: 100, unit: "m" },
      },
    ],
  };
  const read = vi
    .spyOn(snapshot, "readCompletePublicSnapshot")
    .mockResolvedValue({ records: [work] });
  const app = Fastify();
  onTestFinished(async () => {
    read.mockRestore();
    await app.close();
  });
  registerApiRoutes(app, {} as postgres.Sql, { registry });
  const url = "/traff.xml?at=2026-09-06T10:00:00Z";
  const flag = "&includePartialSpeedLimits=";
  const enabled = await app.inject(`${url}${flag}1`);
  expect(enabled.statusCode).toBe(200);
  expect(enabled.body).toContain('speed="50" length="100"');
  for (const suffix of ["", `${flag}0`]) {
    const res = await app.inject(url + suffix);
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain("<message ");
  }
  expect((await app.inject(`${url}${flag}true`)).statusCode).toBe(400);
  expect(read).toHaveBeenCalledTimes(3);
});
