import { type AddressInfo, connect, type Socket } from "node:net";
import Fastify from "fastify";
import type postgres from "postgres";
import { expect, it, onTestFinished, vi } from "vitest";
import { registerApiRoutes } from "../api/routes.js";
import * as snapshot from "../api/traff.js";
import { registry, situationDraft } from "./helpers/situations.js";

const local = '<filter bbox="51 6 52 7"/>';
const east = '<filter bbox="51 7 52 8"/>';
const request = (operation: string, id?: string, filters?: string) =>
  `<request operation="${operation}"${id ? ` subscription_id="${id}"` : ""}>${
    filters === undefined ? "" : `<filter_list>${filters}</filter_list>`
  }</request>`;

function closure(name: string, lon: number, roadClass?: string) {
  const draft = situationDraft(name);
  return {
    ...draft,
    location: {
      ...(draft["location"] as object),
      roads: [{ ref: name, class: roadClass }],
      geometry: {
        type: "LineString",
        coordinates: [
          [lon, 51.25],
          [lon + 0.01, 51.26],
        ],
      },
    },
  };
}

function fixture() {
  const app = Fastify();
  let time = Date.parse("2026-09-06T10:00:00Z");
  const read = vi.spyOn(snapshot, "readCompletePublicSnapshot").mockResolvedValue({ records: [] });
  registerApiRoutes(app, {} as postgres.Sql, { registry, now: () => new Date(time) });
  onTestFinished(async () => {
    read.mockRestore();
    await app.close();
  });
  const post = (payload: string, url = "/traff.xml", remoteAddress = "192.0.2.1") =>
    app.inject({
      method: "POST",
      url,
      remoteAddress,
      headers: { "content-type": "application/xml; charset=UTF-8" },
      payload,
    });
  async function send(operation: string, id?: string, filters?: string, from?: string) {
    const res = await post(request(operation, id, filters), undefined, from);
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toContain("no-store");
    expect(res.headers["content-type"]).toContain("application/xml");
    return res.body;
  }
  return {
    app,
    read,
    send,
    post,
    advance: (seconds: number) => {
      time += seconds * 1000;
    },
  };
}

function subscription(xml: string) {
  expect(xml).toContain('status="OK"');
  expect(xml).toContain('timeout="3600"');
  const id = xml.match(/subscription_id="([^"]+)"/)?.[1];
  if (!id) throw new Error("Missing subscription ID");
  return id;
}

it("sends a complete public feed, then only changes and one cancellation per lost wire ID", async () => {
  const { read, send, post, advance } = fixture();
  const a = closure("a#&", 6.8);
  const b = closure("b", 6.85);
  const restricted = situationDraft("private", {
    provenance: { attribution: { license: "unknown" } },
  });
  read.mockResolvedValue({ records: [a, b, restricted] });
  const response = await post(request("SUBSCRIBE", undefined, local + local));
  expect(response.headers["x-data-license"]).toBe("DL-DE-BY-2.0");
  const id = subscription(response.body);
  expect(response.body.match(/<message /g)).toHaveLength(2);
  expect(response.body).toContain('a%23&amp;"');
  expect(response.body).toContain('expiration_time="2026-09-06T11:00:00Z"');
  expect(response.body).not.toContain("private");
  advance(60);
  expect(await send("POLL", id)).toContain("<feed/>");
  read.mockResolvedValue({ records: [closure("b", 6.87), restricted] });
  const delta = await send("POLL", id);
  expect(delta).toContain(`subscription_id="${id}"`);
  expect(delta).toContain("+51.25 +6.87");
  expect(delta).toMatch(/<message id="[^"]+a%23&amp;"[^>]+cancellation="true"[^>]*\/>/);
  expect(delta.match(/<message /g)).toHaveLength(2);
  expect(await send("POLL", id)).toContain("<feed/>");
  advance(2000);
  expect(await send("POLL", id)).toContain('expiration_time="2026-09-06T11:34:20Z"');
});

it("pairs boxes with road thresholds, includes unknown classes and changes interests without withdrawals", async () => {
  const { send, read } = fixture();
  const a = closure("west", 6.8, "secondary");
  const b = closure("middle", 6.7);
  const c = closure("east", 7.5, "primary");
  read.mockResolvedValue({ records: [a, b, c] });
  const xml = await send(
    "SUBSCRIBE",
    undefined,
    '<filter bbox="+51 +6 +52 +7" min_road_class="PRIMARY"/><filter bbox="51 7 52 8" min_road_class="MOTORWAY"/>',
  );
  const id = subscription(xml);
  expect(xml).toContain(":middle");
  expect(xml).not.toMatch(/:west|:east/);
  expect(await send("SUBSCRIPTION_CHANGE", id, east)).toContain(":east");
  const expanded = await send("CHANGE", id, local + east);
  expect(expanded).toContain(":middle");
  expect(expanded).toContain(":west");
  expect(expanded).not.toMatch(/:east|cancellation/);
  expect(await send("SUBSCRIPTION_CHANGE", id, local)).toContain("<feed/>");
  read.mockResolvedValue({ records: [a, closure("middle", 7.6), c] });
  const moved = await send("POLL", id);
  expect(moved).toContain("+51.25 +7.6");
  expect(moved).not.toMatch(/:east|cancellation/);
  expect(read.mock.lastCall?.[2]).toMatchObject({
    spatialCandidates: {
      boxes: [[6, 51, 7, 52]],
      previousIds: expect.arrayContaining([expect.stringContaining(":middle")]),
    },
  });
});

it("splits wrapping boxes and admits a shared edge", async () => {
  const { read, send } = fixture();
  read.mockResolvedValue({
    records: [closure("left", -177), closure("right", 177), closure("away", 10)],
  });
  const xml = await send("SUBSCRIBE", undefined, '<filter bbox="51.26 1.77e2 52 -177"/>');
  expect(xml).toContain(":left");
  expect(xml).toContain(":right");
  expect(xml).not.toContain(":away");
  expect(read.mock.lastCall?.[2]).toMatchObject({
    spatialCandidates: {
      boxes: [
        [177, 51.26, 180, 52],
        [-180, 51.26, -177, 52],
      ],
    },
  });
});

it("isolates sessions and renews only successful interactions, including heartbeats", async () => {
  const { send, read, advance } = fixture();
  expect(await send("GET_CAPABILITIES")).toContain(
    '<capabilities min_version="8" target_version="8"/>',
  );
  const id = subscription(await send("SUBSCRIBE", undefined, local));
  const other = subscription(await send("SUBSCRIBE", undefined, "<filter/>"));
  expect(id).not.toBe(other);
  advance(3599);
  expect(await send("HEARTBEAT", id)).toContain('status="OK"');
  advance(1);
  expect(await send("POLL", other)).toContain('status="SUBSCRIPTION_UNKNOWN"');
  expect(await send("POLL", id)).toContain("<feed/>");
  for (let i = 0; i < 2; i++) expect(await send("UNSUBSCRIBE", id)).toContain('status="OK"');
  expect(await send("HEARTBEAT", id)).toContain('status="SUBSCRIPTION_UNKNOWN"');
  expect(read).toHaveBeenCalledTimes(3);
});

it("preserves the prior filters and delta on failed changes and reads", async () => {
  const { read, send } = fixture();
  read.mockResolvedValueOnce({ records: [closure("west", 6.5)] });
  const id = subscription(await send("SUBSCRIBE", undefined, local));
  read.mockRejectedValueOnce(new snapshot.CompleteFeedTooLargeError("TraFF"));
  expect(await send("SUBSCRIPTION_CHANGE", id, east)).toContain('status="SUBSCRIPTION_REJECTED"');
  read.mockRejectedValueOnce(new Error("private database detail"));
  const failure = await send("POLL", id);
  expect(failure).toContain('status="INTERNAL_ERROR"');
  expect(failure).not.toContain("private database");
  read.mockResolvedValue({ records: [closure("east", 7.5)] });
  const xml = await send("POLL", id);
  expect(xml).toContain('cancellation="true"');
  expect(xml).not.toContain(":east");
});

it("rejects malformed or oversized requests before reading data", async () => {
  const { send, post, read } = fixture();
  for (const payload of [
    request("UNKNOWN"),
    request("POLL"),
    request("SUBSCRIBE", "existing", local),
    request("SUBSCRIBE", undefined, ""),
    request("HEARTBEAT", "id", local),
    request("SUBSCRIBE", undefined, '<filter min_road_class="NO"/>'),
    ...[
      "52 6 51 7",
      "51 6 91 7",
      "-91 6 51 7",
      "51 -181 52 7",
      "0 0 1",
      "1 2 3 NaN",
      "1 2 3 0x4",
    ].map((box) => request("SUBSCRIBE", undefined, `<filter bbox="${box}"/>`)),
    '<!DOCTYPE request [<!ENTITY x "SUBSCRIBE">]><request operation="&x;"/>',
    '<request operation="SUBSCRIBE" operation="POLL"/>',
    '<request operation="SUBSCRIBE">',
    request("SUBSCRIBE", undefined, '<filter bogus="x"/>'),
    request("SUBSCRIBE", undefined, "<filter/>text"),
    request("SUBSCRIBE", undefined, "<filter_list><filter/></filter_list>"),
    request("GET_CAPABILITIES").repeat(2),
  ])
    expect((await post(payload)).body, payload).toContain('status="INVALID"');
  expect(await send("SUBSCRIBE", undefined, "<filter/>".repeat(129))).toContain(
    "SUBSCRIPTION_REJECTED",
  );
  expect((await post(request("SUBSCRIBE", undefined, local), "/traff.xml?at=2026")).body).toContain(
    'status="INVALID"',
  );
  expect((await post("x".repeat(65537))).statusCode).toBe(413);
  expect(read).not.toHaveBeenCalled();
});

it("filters split effects by their own place and cancels just the ended phase", async () => {
  const { read, send, advance } = fixture();
  const work = situationDraft("work", {
    kind: "roadworks",
    type: "works",
    subtype: undefined,
    details: { kind: "roadworks", v: 1 },
    effects: [
      {
        id: "ramp#1",
        kind: "closure",
        v: 1,
        scope: "road",
        applicability: { kind: "all" },
        compliance: "mandatory",
        normalization: "complete",
        validity: { status: "active", start: "2026-09-06T09:00:00Z", end: "2026-09-06T10:01:00Z" },
        location: {
          geometry: { type: "Point", coordinates: [7.2, 51.25] },
          extent: "point",
          geometryOrigin: "source",
        },
      },
    ],
  });
  read.mockResolvedValue({ records: [work] });
  const xml = await send("SUBSCRIBE", undefined, local);
  const id = subscription(xml);
  expect(xml).not.toContain("ramp");
  expect(xml).toContain('work"');
  const added = await send("SUBSCRIPTION_CHANGE", id, local + east);
  expect(added).toContain('work#ramp%231"');
  expect(added.match(/<message /g)).toHaveLength(1);
  advance(61);
  const gone = await send("POLL", id);
  expect(gone).toContain('work#ramp%231"');
  expect(gone).toContain('cancellation="true"');
  expect(gone.match(/<message /g)).toHaveLength(1);
  expect(await send("POLL", id)).toContain("<feed/>");
});

it("keeps overlapping polls from racing a filter change", async () => {
  const { read, send } = fixture();
  const id = subscription(await send("SUBSCRIBE", undefined, local));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  read.mockImplementationOnce(async () => {
    await gate;
    return { records: [] };
  });
  const changing = send("SUBSCRIPTION_CHANGE", id, east);
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  try {
    expect(await send("POLL", id)).toContain('status="INTERNAL_ERROR"');
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    release();
  }
  expect(await changing).toContain('status="OK"');
  await send("POLL", id);
  expect(read.mock.lastCall?.[2]).toMatchObject({ spatialCandidates: { boxes: [[7, 51, 8, 52]] } });
});

it("keeps the previous cursor when an HTTP write fails", async () => {
  const { app, read, send, post } = fixture();
  let fail = false;
  app.addHook("onSend", async (_req, reply, payload) => {
    if (!fail) return payload;
    reply.code(503);
    return "unavailable";
  });
  const id = subscription(await send("SUBSCRIBE", undefined, local));
  read.mockResolvedValue({ records: [closure("new", 6.5)] });
  fail = true;
  expect((await post(request("POLL", id))).statusCode).toBe(503);
  fail = false;
  expect(await send("POLL", id)).toContain(":new");
  expect(await send("POLL", id)).toContain("<feed/>");
});

it("accepts libtraff's empty filter_list on operations without filters", async () => {
  const { read, send } = fixture();
  expect(await send("GET_CAPABILITIES", undefined, "")).toContain("<capabilities ");
  const id = subscription(await send("SUBSCRIBE", undefined, local));
  expect(await send("POLL", id, "")).toContain("<feed/>");
  expect(await send("POLL", id, east)).toContain('status="INVALID"');
  expect(await send("HEARTBEAT", id, "")).toContain('status="OK"');
  expect(await send("UNSUBSCRIBE", id, "")).toContain('status="OK"');
  expect(read).toHaveBeenCalledTimes(2);
});

it("accepts UTF-8 XML only and refuses push without ingesting data", async () => {
  const { post, app, read } = fixture();
  const xml = '<request operation="GET_CAPABILITIES"/>';
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/traff.xml",
        headers: { "content-type": "text/xml" },
        payload: xml,
      })
    ).body,
  ).toContain("<capabilities ");
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/traff.xml",
        payload: { operation: "GET_CAPABILITIES" },
      })
    ).statusCode,
  ).toBe(415);
  expect((await post(`<?xml version="1.0" encoding="ISO-8859-1"?>${xml}`)).body).toContain(
    'status="INVALID"',
  );
  expect((await post('<request operation="FEED"><feed/></request>')).body).toContain(
    'status="PUSH_REJECTED"',
  );
  expect(read).not.toHaveBeenCalled();
});

it("releases capacity on unsubscribe and expiry without evicting other clients", async () => {
  const { send, advance, read } = fixture();
  const first = subscription(await send("SUBSCRIBE", undefined, local));
  // A client has 32 of them, and what another asks for is not refused for it.
  for (let i = 1; i < 1024; i++) {
    await send("SUBSCRIBE", undefined, local, `198.51.100.${Math.floor(i / 32)}`);
  }
  expect(read).toHaveBeenCalledTimes(1024);
  expect(await send("SUBSCRIBE", undefined, local)).toContain("SUBSCRIPTION_REJECTED");
  expect(read).toHaveBeenCalledTimes(1024);
  expect(await send("UNSUBSCRIBE", first)).toContain('status="OK"');
  const held = subscription(await send("SUBSCRIBE", undefined, local));
  advance(3599);
  expect(await send("HEARTBEAT", held)).toContain('status="OK"');
  advance(1);
  subscription(await send("SUBSCRIBE", undefined, local));
  expect(await send("POLL", held)).toContain("<feed/>");
});

it("distinguishes known minor roads from an unknown class", async () => {
  const { read, send } = fixture();
  read.mockResolvedValue({
    records: [
      closure("minor", 6.4, "local"),
      closure("drive", 6.5, "service"),
      closure("alley", 6.6, "other"),
      closure("unknown", 6.7),
    ],
  });
  const xml = await send("SUBSCRIBE", undefined, '<filter min_road_class="TERTIARY"/>');
  expect(xml).toContain(":unknown");
  expect(xml).not.toMatch(/:minor|:drive|:alley/);
  const expanded = await send(
    "SUBSCRIPTION_CHANGE",
    subscription(xml),
    '<filter min_road_class="OTHER"/>',
  );
  expect(expanded.match(/road_class="OTHER"/g)).toHaveLength(3);
  expect(expanded).not.toContain(":unknown");
});

function updated(xml: string) {
  const value = xml.match(/ update_time="([^"]+)"/)?.[1];
  if (!value) throw new Error("Missing update_time");
  return Date.parse(value);
}

it("orders changes, withdrawals and returns per ID even in a single wire second", async () => {
  const { read, send, advance } = fixture();
  const a = closure("a", 6.4);
  read.mockResolvedValue({ records: [a] });
  const first = await send("SUBSCRIBE", undefined, local);
  const id = subscription(first);
  const poll = () => send("POLL", id);
  advance(0.1);
  read.mockResolvedValue({ records: [closure("a", 6.6)] });
  const changed = await poll();
  expect(updated(changed)).toBeGreaterThan(updated(first));
  expect(await poll()).toContain("<feed/>");
  read.mockResolvedValue({ records: [] });
  const gone = await poll();
  expect(gone).toContain('cancellation="true"');
  expect(updated(gone)).toBeGreaterThan(updated(changed));
  expect(await poll()).toContain("<feed/>");
  read.mockResolvedValue({ records: [a] });
  const back = await poll();
  expect(updated(back)).toBeGreaterThan(updated(gone));
  expect(back).not.toContain("cancellation");
  expect(await poll()).toContain("<feed/>");
  expect(await send("CHANGE", id, east)).toContain("<feed/>");
  const moved = closure("a", 6.7);
  read.mockResolvedValue({ records: [moved] });
  const again = await send("CHANGE", id, local);
  expect(updated(again)).toBeGreaterThan(updated(back));
  read.mockResolvedValue({ records: [moved, closure("b", 6.3)] });
  expect(updated(await poll())).toBe(updated(first));
});

it("keeps the subscription clock across eligibility loss without leaking withheld crowd credits", async () => {
  const { app, read, send, advance } = fixture();
  const crowd = (routingEligible: boolean, license = "CC0-1.0") => ({
    ...closure("claim", 6.5),
    provenance: { origin: "crowd", attribution: { license } },
    evidence: { routingEligible },
  });
  read.mockResolvedValue({ records: [crowd(false)] });
  for (const url of ["/traff.xml", "/traff.xml?dedupe=1", "/traff/comaps.xml?bbox=51,6,52,7"]) {
    const res = await app.inject(url);
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain(":claim");
    expect(res.headers["x-data-license"]).toBe("none");
  }
  const first = await send("SUBSCRIBE", undefined, local);
  expect(first).toContain("<feed/>");
  const id = subscription(first);
  const poll = () => send("POLL", id);
  read.mockResolvedValue({ records: [crowd(true, "ODbL-1.0")] });
  expect(await poll()).toContain("<feed/>");
  read.mockResolvedValue({ records: [crowd(true)] });
  expect(await poll()).toContain(":claim");
  advance(300);
  read.mockResolvedValue({ records: [crowd(false)] });
  const gone = await poll();
  expect(gone).toContain('cancellation="true"');
  expect(await poll()).toContain("<feed/>");
  advance(60);
  read.mockResolvedValue({
    records: [
      {
        ...crowd(true),
        freshness: { fetchedAt: "2026-09-06T10:01:00Z", expiresAt: "2026-09-06T10:10:00Z" },
      },
    ],
  });
  const restored = await poll();
  expect(updated(restored)).toBeGreaterThan(updated(gone));
  expect(restored).toContain('receive_time="2026-09-06T10:00:00Z"');
  expect(restored).toContain('expiration_time="2026-09-06T11:00:00Z"');
  expect(restored).toContain('end_time="2026-09-06T10:10:00Z"');
  expect(await poll()).toContain("<feed/>");
});

it("serves a latitude-first bare feed and subscriptions at one CoMaps URL", async () => {
  const { app, read, post, send } = fixture();
  read.mockResolvedValue({
    records: [
      closure("minor", 6.4, "secondary"),
      closure("major", 6.5, "motorway"),
      closure("unknown", 6.6),
      closure("outside", 7.3),
    ],
  });
  const path = "/traff/comaps.xml";
  const download = await app.inject(`${path}?bbox=51,6,52,7&min_road_class=PRIMARY`);
  expect(download.statusCode).toBe(200);
  expect(download.headers["content-type"]).toContain("application/xml");
  expect(download.headers["cache-control"]).toContain("no-store");
  expect(download.headers["x-data-license"]).toBe("DL-DE-BY-2.0");
  expect(download.body).toContain("<feed>");
  expect(download.body).not.toMatch(/<response|:minor|:outside/);
  expect(download.body).toContain(":unknown");
  expect(download.body).toContain('road_class="MOTORWAY"');
  expect(download.body).toContain('expiration_time="2026-09-06T11:00:00Z"');
  expect(read.mock.lastCall?.[2]).toMatchObject({ spatialCandidates: { boxes: [[6, 51, 7, 52]] } });
  const response = await post(
    request("SUBSCRIBE", undefined, '<filter bbox="51 6 52 7" min_road_class="PRIMARY"/>'),
    path,
  );
  const feed = (xml: string) => xml.match(/<feed>.*<\/feed>/s)?.[0].replace(/>\s+</g, "><");
  expect(feed(response.body)).toEqual(feed(download.body));
  expect(await send("POLL", subscription(response.body))).toContain("<feed/>");
  await app.inject("/traff.xml?bbox=51,6,52,7");
  expect(read.mock.lastCall?.[2]).toMatchObject({ bbox: [51, 6, 52, 7] });
  await app.inject(`${path}?bbox=51,177,52,-177`);
  expect(read.mock.lastCall?.[2]).toMatchObject({
    spatialCandidates: {
      boxes: [
        [177, 51, 180, 52],
        [-180, 51, -177, 52],
      ],
    },
  });
});

it("never widens an invalid download or returns a partial file", async () => {
  const { app, read } = fixture();
  for (const query of [
    "",
    "bbox=",
    "bbox=51,,52,7",
    "bbox=52,6,51,7",
    "bbox=51,6,91,7",
    "bbox=51,6,52,181",
    "bbox=51,6,52,NaN",
    "bbox=51,6,52,7&bbox=51,6,52,7",
    "bbox=51,6,52,7&min_road_class=minor",
    "bbox=51,6,52,7&includePartialSpeedLimits=1",
  ]) {
    expect((await app.inject(`/traff/comaps.xml?${query}`)).statusCode, query).toBe(400);
  }
  expect(read).not.toHaveBeenCalled();
  read.mockRejectedValueOnce(new snapshot.CompleteFeedTooLargeError("TraFF"));
  const overflow = await app.inject("/traff/comaps.xml?bbox=51,6,52,7");
  expect(overflow.statusCode).toBe(413);
  expect(overflow.headers["cache-control"]).toBe("no-store");
  expect(overflow.body).not.toContain("<feed");
});

it("retires the old receive time once a cancelled ID expires", async () => {
  const { read, send, advance } = fixture();
  const a = closure("a", 6.5);
  read.mockResolvedValue({ records: [a] });
  const id = subscription(await send("SUBSCRIBE", undefined, local));
  read.mockResolvedValue({ records: [] });
  advance(120);
  const gone = await send("POLL", id);
  expect(gone).toContain('cancellation="true"');
  advance(3481);
  read.mockResolvedValue({ records: [{ ...a, freshness: { fetchedAt: "2026-09-06T11:00:01Z" } }] });
  const fresh = await send("POLL", id);
  expect(fresh).toContain('receive_time="2026-09-06T11:00:01Z"');
  expect(fresh).toContain('expiration_time="2026-09-06T12:00:01Z"');
});

it("limits in-flight downloads and subscriptions together and releases the slots", async () => {
  const { app, read, send } = fixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  read.mockImplementation(async () => {
    await gate;
    return { records: [] };
  });
  const url = "/traff/comaps.xml?bbox=51,6,52,7";
  const downloads = Promise.all(
    Array.from({ length: 4 }, (_, i) => app.inject({ url, remoteAddress: `198.51.100.${i}` })),
  );
  try {
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(4));
    expect((await app.inject(url)).statusCode).toBe(503);
    expect(await send("SUBSCRIBE", undefined, local)).toContain('status="INTERNAL_ERROR"');
  } finally {
    release();
  }
  for (const result of await downloads) expect(result.body).toContain("<feed/>");
  subscription(await send("SUBSCRIBE", undefined, local));
});

it("gives one client one slot at a time, and no more than 32 sessions", async () => {
  const { app, read, send } = fixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  read.mockImplementation(async () => {
    await gate;
    return { records: [] };
  });
  const url = "/traff/comaps.xml?bbox=51,6,52,7";
  const own = Array.from({ length: 6 }, () => app.inject({ url, remoteAddress: "192.0.2.1" }));
  const other = app.inject({ url, remoteAddress: "192.0.2.2" });
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  release();
  for (const answer of await Promise.all([...own, other])) expect(answer.statusCode).toBe(200);
  for (let i = 0; i < 32; i++) subscription(await send("SUBSCRIBE", undefined, local));
  expect(await send("SUBSCRIBE", undefined, local)).toContain("SUBSCRIPTION_REJECTED");
  subscription(await send("SUBSCRIBE", undefined, local, "192.0.2.2"));
});

it("keeps no slot for a client that does not read what it asked for", async () => {
  const { app, read } = fixture();
  read.mockResolvedValue({
    records: Array.from({ length: 8_000 }, (_, i) => closure(`slow-${i}-${"x".repeat(400)}`, 6.5)),
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.address() as AddressInfo;
  const path = "/traff/comaps.xml?bbox=51,6,52,7";
  // Six of them, all from one address, and not one reads past the first bytes.
  const sockets = await Promise.all(
    Array.from(
      { length: 6 },
      () =>
        new Promise<Socket>((resolve, reject) => {
          const socket = connect(port, "127.0.0.1", () => {
            socket.write(`GET ${path} HTTP/1.1\r\nHost: x\r\n\r\n`);
          });
          socket.on("error", reject);
          socket.once("readable", () => resolve(socket));
        }),
    ),
  );
  try {
    const answer = await fetch(`http://127.0.0.1:${port}${path}`);
    expect(answer.status).toBe(200);
    expect((await answer.text()).length).toBeGreaterThan(4_000_000);
  } finally {
    for (const socket of sockets) socket.destroy();
  }
});

it("orders a return after immediate resubscription or download into the same client cache", async () => {
  const { app, read, send } = fixture();
  const a = closure("a", 6.4);
  read.mockResolvedValue({ records: [a] });
  const first = await send("SUBSCRIBE", undefined, local);
  const id = subscription(first);
  read.mockResolvedValue({ records: [] });
  const gone = await send("POLL", id);
  await send("UNSUBSCRIBE", id);
  read.mockResolvedValue({ records: [a] });
  const download = await app.inject("/traff/comaps.xml?bbox=51,6,52,7");
  expect(updated(download.body)).toBeGreaterThan(updated(gone));
  const other = await send("SUBSCRIBE", undefined, local);
  expect(updated(other)).toBe(updated(download.body));
  expect(await send("POLL", subscription(other))).toContain("<feed/>");
});

it("does not give a slower, older snapshot a newer version than a concurrent withdrawal", async () => {
  const { app, read, send } = fixture();
  const a = closure("a", 6.4);
  read.mockResolvedValueOnce({ records: [a] });
  const id = subscription(await send("SUBSCRIBE", undefined, local));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  read.mockImplementationOnce(async () => {
    await gate;
    return { records: [a] };
  });
  const older = app
    .inject({ url: "/traff/comaps.xml?bbox=51,6,52,7", remoteAddress: "192.0.2.2" })
    .then((res) => res.statusCode);
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  try {
    expect(await send("POLL", id)).toContain('cancellation="true"');
  } finally {
    release();
  }
  expect(await older).toBe(503);
  expect(await send("POLL", id)).toContain("<feed/>");
});

it("cancels a cached closure when only CoMaps-unreadable messages remain", async () => {
  const { app, read, post, send } = fixture();
  const url = "/traff/comaps.xml";
  const a = closure("a", 6.4);
  read.mockResolvedValue({ records: [a] });
  const first = await post(request("SUBSCRIBE", undefined, local), url);
  const id = subscription(first.body);
  expect(first.body).toContain(":a");
  const construction = { ...a, kind: "roadworks", type: "works", subtype: undefined, effects: [] };
  const point = situationDraft("point", {
    location: { geometry: { type: "Point", coordinates: [6.4, 51.2] } },
  });
  read.mockResolvedValue({ records: [construction, point] });
  // ParseTraff rejects a nonempty file if it cannot decode any message.
  const download = await app.inject(`${url}?bbox=51,6,52,7`);
  expect(download.body).toContain("<feed/>");
  const gone = (await post(request("POLL", id), url)).body;
  expect(gone).toContain('cancellation="true"');
  expect(updated(gone)).toBeGreaterThan(updated(first.body));
  expect(await send("POLL", id)).toContain("<feed/>");
  const standard = await send("SUBSCRIBE", undefined, local);
  expect(standard).toContain("CONSTRUCTION_ROADWORKS");
  expect(standard).toContain(":point");
});

it("says so where comparing its reports took too long, and leaves none of them out", async () => {
  const { app, read } = fixture();
  // Lines of 512 vertices that swing across each other, each from another source than the last.
  const records = Array.from({ length: 1_500 }, (_, i) => {
    const report = closure(`r${i}`, 6.5);
    return {
      ...report,
      validity: { status: "active", start: "2026-09-01T00:00:00Z", end: "2026-10-01T00:00:00Z" },
      provenance: {
        ...(situationDraft("r")["provenance"] as object),
        sourceId: `source-${i % 50}`,
      },
      location: {
        ...report.location,
        geometry: {
          type: "LineString",
          coordinates: Array.from({ length: 512 }, (_, k) => [
            6.5 + k * 2e-5,
            51.25 + (i * 40) / 111_320 + (k % 2) * 3e-3,
          ]),
        },
      },
    };
  });
  read.mockResolvedValue({ records });
  const folded = await app.inject("/traff.xml?dedupe=1");
  expect(folded.headers["x-dedupe"]).toBe("partial");
  const plain = await app.inject("/traff.xml");
  expect(plain.headers["x-dedupe"]).toBeUndefined();
  const messages = (xml: string) => xml.match(/<message /g)?.length;
  expect(messages(folded.body)).toBe(messages(plain.body));
  read.mockResolvedValue({ records: records.slice(0, 2) });
  expect((await app.inject("/traff.xml?dedupe=1")).headers["x-dedupe"]).toBe("complete");
});
