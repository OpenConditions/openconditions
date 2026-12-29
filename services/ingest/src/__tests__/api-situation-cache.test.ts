import Fastify from "fastify";
import { expect, it, onTestFinished, vi } from "vitest";
import { cacheFor, type Rec } from "../api/route-context.js";

const at = new Date("2026-09-18T10:00:00Z");
const period = { scheduleTimezone: "UTC", startTime: "10:00:20", duration: "PT1H" };
const record = (window: Rec) => ({
  validity: { status: "active", ...window },
  effects: [{ id: "closure" }],
});

async function header(records: Rec[], now: number, beforeScan = now) {
  const app = Fastify();
  onTestFinished(() => app.close());
  app.get("/", (_, reply) => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(now).mockReturnValueOnce(beforeScan);
    try {
      cacheFor(reply, records, at);
    } finally {
      clock.mockRestore();
    }
    return reply.send();
  });
  return (await app.inject("/")).headers["cache-control"];
}

it("stops after the nearby schedule scan when the cache expires within it", async () => {
  const overlapping = { ...period, duration: "PT25H" };
  const conversions = vi.spyOn(Intl.DateTimeFormat.prototype, "formatToParts");
  try {
    expect(await header([record({ periods: [overlapping] })], at.getTime())).toBe(
      "public, max-age=90",
    );
    expect(conversions.mock.calls.length).toBeLessThan(256);
  } finally {
    conversions.mockRestore();
  }
});

it("expires at the first period or exception relative to response time", async () => {
  const records = [
    record({ periods: [{ ...period, startTime: "10:00:50" }] }),
    record({ exceptions: [period] }),
  ];
  expect(await header(records.slice(0, 1), at.getTime())).toBe("public, max-age=50");
  expect(await header(records, at.getTime() + 500)).toBe("public, max-age=19");
  expect(await header(records, at.getTime() + 19_500)).toBe("no-store");
  expect(await header(records, at.getTime() - 120_000)).toBe("public, max-age=90");
});

it("keeps transitions beyond the first week when a historical query needs them", async () => {
  const records = [record({ periods: [{ ...period, startDate: "2026-09-25" }] })];
  expect(await header(records, Date.parse("2026-09-25T09:59:10Z"))).toBe("public, max-age=70");
  expect(await header(records, Date.parse("2026-09-26T10:00:00Z"))).toBe("no-store");
});

it("rechecks a miss if the clock advances beyond the coverage of the first scan", async () => {
  const records = [record({ periods: [{ ...period, startDate: "2026-09-25" }] })];
  const before = Date.parse("2026-09-25T09:58:30Z");
  const after = Date.parse("2026-09-25T09:59:10Z");
  expect(await header(records, after, before)).toBe("public, max-age=70");
});
