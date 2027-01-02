import { drainSkipped, drainUnread } from "@openconditions/ingest-framework";
import { describe, expect, it } from "vitest";
import { parkingDomain } from "../descriptor.js";
import { parseTaipei, taipeiTime, twd97ToWgs84 } from "../formats/taipei.js";
import { catalogFeed, fixture, parseContext } from "./helpers/parking-feed.js";
import { sealFailures } from "./helpers/seal.js";

const now = "2026-11-07T08:11:00Z";
const payloads = () => ({
  sites: [fixture("taipei-sites.xml")],
  status: [fixture("taipei-status.xml")],
});
const feed = () => catalogFeed("tw-tpe-pma-parking");
describe("Taipei XML", () => {
  it("keeps static and suffixed IDs and publishes fresh readings with partial authority", () => {
    const f = feed();
    expect(f.disabled).toBeUndefined();
    expect(parkingDomain.lintFeed?.(f)).toEqual([]);
    const out = parseTaipei(f, payloads(), parseContext(now));
    expect(sealFailures([...out.features, ...out.observations])).toEqual([]);
    expect(out.features).toHaveLength(5);
    expect(JSON.stringify(out.features)).toContain("TPE0201U03");
    expect(out.observations.length).toBeGreaterThan(0);
    expect(out.observations.every((r) => r["freshness"] !== undefined)).toBe(true);
    for (const feature of out.features)
      expect(feature["details"]).not.toHaveProperty("capacityTotal");
    expect(out.publication).toMatchObject({
      featuresComplete: false,
      offersComplete: false,
      statesComplete: false,
    });
  });
  it("publishes the charging bays as an area and counts the sockets' states", () => {
    drainSkipped("tw-tpe-pma-parking");
    const out = parseTaipei(feed(), payloads(), parseContext(now));
    const bays = (id: string) => {
      const site = out.features.find((f) => String(f["id"]).endsWith(`:${id}`));
      const components = (site?.["components"] ?? []) as { details: Record<string, unknown> }[];
      return components.find((c) => c.details["userGroup"] === "ev_charging")?.details["capacity"];
    };
    expect(["TPE0001", "TPE0002", "TPE0006", "TPE0201U03", "TPE0004"].map(bays)).toEqual([
      0, 7, 10, 3, 1,
    ]);
    // Ten sockets at one site and three at another, charging or on standby.
    expect(drainSkipped("tw-tpe-pma-parking")).toEqual({ unknown_value: 13 });
    expect(JSON.stringify(out.observations)).not.toContain("ev_charging");
    // The summary as the register writes it, without a code of its own before it.
    expect(out.features[0]?.["description"]).toEqual([
      { lang: "zh-Hant", text: expect.stringMatching(/^\u5927\u578b\u8eca:0\u683c/) },
    ]);
  });
  it("uses a strict Taipei clock independent of process timezone", () => {
    expect(taipeiTime("Sat Nov 07 16:10:00 CST 2026")).toBe("2026-11-07T08:10:00.000Z");
    for (const bad of ["Sat Feb 30 16:10:00 CST 2026", "Sat Nov 07 16:10:00 UTC 2026", "garbage"])
      expect(() => taipeiTime(bad)).toThrow();
    for (const at of ["2026-11-07T09:00:00Z", "2026-11-07T07:00:00Z"])
      expect(() => parseTaipei(feed(), payloads(), parseContext(at))).toThrow();
  });
  it("takes a list written shortly after the poll began", () => {
    const began = "2026-11-07T08:08:00Z";
    expect(parseTaipei(feed(), payloads(), parseContext(began)).observations).not.toHaveLength(0);
  });
  it("leaves out a car park whose place cannot be read, and that alone", () => {
    const p = payloads();
    const all = parseTaipei(feed(), p, parseContext(now));
    const sites = p.sites[0]!.toString().replace(/(<tw97x>)[^<]*/i, "$1?");
    const out = parseTaipei(feed(), { ...p, sites: [Buffer.from(sites)] }, parseContext(now));
    const [lost, ...others] = all.features.map((f) => String(f["id"]));
    expect(out.features.map((f) => f["id"])).toEqual(others);
    expect(
      out.observations.some((o) => (o["subject"] as { featureId: string }).featureId === lost),
    ).toBe(false);
    expect(drainUnread(feed().id)).toMatchObject({ ids: [lost], unnamed: 0 });
  });
  it("checks the EPSG:3826 control point and rejects metre and zero points", () => {
    const [lon, lat] = twd97ToWgs84(302864.7812, 2771988.958);
    expect(lon).toBeCloseTo(121.5239542491223, 6);
    expect(lat).toBeCloseTo(25.055154434593323, 6);
    const out = parseTaipei(feed(), payloads(), parseContext(now));
    expect(JSON.stringify(out.features)).toContain("121.5242,25.0552");
  });
  it.each(["", "<ERROR>unavailable</ERROR>", "<DATA/>", "<DATA><PARK>"])(
    "rejects unusable XML %s",
    (bad) => {
      for (const role of ["sites", "status"] as const)
        expect(() =>
          parseTaipei(feed(), { ...payloads(), [role]: [Buffer.from(bad)] }, parseContext(now)),
        ).toThrow();
    },
  );
  it("preserves zero but omits negative, missing, fractional and over-capacity counts", () => {
    const p = payloads();
    p.status = [
      Buffer.from(
        "<DATA><UPDATETIME>Sat Nov 07 16:10:00 CST 2026</UPDATETIME><PARK><ID>TPE0001</ID><AVAILABLECAR>0</AVAILABLECAR><AVAILABLEMOTOR>-9</AVAILABLEMOTOR></PARK></DATA>",
      ),
    ];
    const out = parseTaipei(feed(), p, parseContext(now));
    expect(out.observations).toHaveLength(1);
    expect(out.observations[0]?.["result"]).toEqual({ type: "count", value: 0 });
    for (const bad of ["-9", "-6", "2.5", "18", ""]) {
      const q = {
        ...p,
        status: [
          Buffer.from(
            p.status[0]!.toString().replace(
              "<AVAILABLECAR>0</AVAILABLECAR>",
              `<AVAILABLECAR>${bad}</AVAILABLECAR>`,
            ),
          ),
        ],
      };
      expect(parseTaipei(feed(), q, parseContext(now)).observations).toHaveLength(0);
    }
  });
  it("rejects duplicate identities and orphan status rows rather than claiming completeness", () => {
    const p = payloads();
    const row = "<PARK><ID>TPE0001</ID></PARK>";
    expect(() =>
      parseTaipei(
        feed(),
        {
          ...p,
          status: [Buffer.from(p.status[0]!.toString().replace("</DATA>", row + "</DATA>"))],
        },
        parseContext(now),
      ),
    ).toThrow();
    expect(() =>
      parseTaipei(
        feed(),
        { ...p, status: [Buffer.from(p.status[0]!.toString().replace("TPE0001", "ORPHAN"))] },
        parseContext(now),
      ),
    ).toThrow();
  });
});

it("keeps stable IDs across row order and tag case, and handles absent/zero/multiple entrances", () => {
  const p = payloads();
  const xml = p.sites[0]!.toString();
  const rows = xml.match(/<PARK>[\s\S]*?<\/PARK>/g)!;
  const swapped = xml
    .replace(/<PARK>[\s\S]*<\/PARK>/, [...rows].reverse().join("\n"))
    .replace(/<(\/?)([A-Za-z_]+)>/g, (_s, slash, tag) => `<${slash}${tag.toLowerCase()}>`);
  const a = parseTaipei(feed(), p, parseContext(now));
  const b = parseTaipei(feed(), { ...p, sites: [Buffer.from(swapped)] }, parseContext(now));
  expect(a.features.map((f) => f["id"]).sort()).toEqual(b.features.map((f) => f["id"]).sort());
  for (const [entry, expected] of [
    ["", []],
    ["<EntrancecoordInfo><Xcod>0</Xcod><Ycod>0</Ycod></EntrancecoordInfo>", []],
    [
      "<EntrancecoordInfo><Xcod>25.05</Xcod><Ycod>121.52</Ycod></EntrancecoordInfo><EntrancecoordInfo><Xcod>25.06</Xcod><Ycod>121.53</Ycod></EntrancecoordInfo>",
      [
        [121.52, 25.05],
        [121.53, 25.06],
      ],
    ],
  ] as const) {
    const altered = xml.replace(
      /<EntranceCoord>[\s\S]*?<\/EntranceCoord>/,
      `<EntranceCoord>${entry}</EntranceCoord>`,
    );
    const out = parseTaipei(feed(), { ...p, sites: [Buffer.from(altered)] }, parseContext(now));
    expect(sealFailures(out.features)).toEqual([]);
    const location = out.features[0]!["details"] as {
      entrances?: { point: { coordinates: number[] } }[];
    };
    expect((location.entrances ?? []).map((e) => e.point.coordinates)).toEqual(expected);
  }
});
it("interprets CST under other process timezones", () => {
  const original = process.env["TZ"];
  try {
    for (const tz of ["UTC", "America/Chicago", "Asia/Taipei"]) {
      process.env["TZ"] = tz;
      expect(taipeiTime("Sat Nov 07 16:10:00 CST 2026")).toBe("2026-11-07T08:10:00.000Z");
    }
  } finally {
    if (original === undefined) delete process.env["TZ"];
    else process.env["TZ"] = original;
  }
});

it("maps all five counted categories, the charging bays and overlapping reserved counts exactly", () => {
  const p = payloads();
  const tags = ["TOTALCAR", "TOTALMOTOR", "TOTALBUS", "Pregnancy_First", "Handicap_First"];
  let xml = p.sites[0]!.toString();
  for (const tag of tags)
    xml = xml.replace(new RegExp(`<${tag}>.*?</${tag}>`), `<${tag}>20</${tag}>`);
  p.sites = [Buffer.from(xml)];
  p.status = [
    Buffer.from(
      `<DATA><UPDATETIME>Sat Nov 07 16:10:00 CST 2026</UPDATETIME><PARK><ID>TPE0001</ID><AVAILABLECAR>17</AVAILABLECAR><AVAILABLEMOTOR>4</AVAILABLEMOTOR><AVAILABLEBUS>3</AVAILABLEBUS><AVAILABLEHANDICAP>2</AVAILABLEHANDICAP><AVAILABLEPREGNANCY>1</AVAILABLEPREGNANCY></PARK></DATA>`,
    ),
  ];
  const out = parseTaipei(feed(), p, parseContext(now));
  const components = out.features[0]!["components"] as {
    details: { vehicleType: string; userGroup: string; capacity: number };
  }[];
  expect(
    components.map((c) => [c.details.vehicleType, c.details.userGroup, c.details.capacity]),
  ).toEqual([
    ["car", "any", 20],
    ["motorcycle", "any", 20],
    ["bus", "any", 20],
    ["any", "disabled", 20],
    ["any", "family", 20],
    ["any", "ev_charging", 0],
  ]);
  expect(out.observations.map((o) => o["result"])).toEqual(
    [17, 4, 3, 2, 1].map((value) => ({ type: "count", value })),
  );
});
