import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { planSmn, smnIndex } from "../cap/smn-plan.js";
import { readCapXml } from "../cap/xml.js";
import { catalogFeed } from "./helpers/hazards-feed.js";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/smn/${name}`, import.meta.url));
const AT = "2026-11-07T15:48:00Z";
const at = Date.parse(AT);
const ctx = { fetchedAt: AT, reference: {} };
const answer = (operation: string, body: Buffer) => ({
  operation,
  arguments: {},
  status: 200,
  fetchedAt: AT,
  body,
});

describe("SMN RSS discovery", () => {
  it("validates the ordinary index and names each official message once", () => {
    const { names, lacks } = smnIndex(fixture("ar-rss.xml"), "ar", at);
    expect(lacks).toBeUndefined();
    expect(names.length).toBeGreaterThan(10);
    expect(new Set(names).size).toBe(names.length);
    expect(names.every((name) => /^CAP_\w+$/.test(name))).toBe(true);
  });

  it("accounts the ACP sentinel as zero without following its HTML link", () => {
    expect(smnIndex(fixture("acp-rss.xml"), "acp", at)).toEqual({ names: [] });
    expect(() => smnIndex(fixture("acp-rss.xml"), "ar", at)).toThrow();
    expect(() => smnIndex(fixture("ar-rss.xml"), "acp", at)).toThrow("qualification");
  });

  it("refuses frozen, HTML, malformed and escaped-path indexes", () => {
    expect(() => smnIndex(fixture("ar-rss.xml"), "ar", at + 3 * 86400000)).toThrow("stale");
    for (const text of [
      "<html>maintenance</html>",
      "<rss>",
      fixture("ar-rss.xml").toString().replaceAll("/feeds/CAP/xml_generados/", "/private/"),
      fixture("ar-rss.xml").toString().replaceAll("https://ssl.smn", "http://ssl.smn"),
      fixture("ar-rss.xml").toString().replaceAll(".xml</link>", ".xml?a=1</link>"),
    ]) {
      expect(() => smnIndex(Buffer.from(text), "ar", at)).toThrow("SMN");
    }
  });
});

// The capture of 2 January 2027, when SMN listed warnings of three kinds at once.
describe("an SMN index that lists more than was reviewed", () => {
  const CAPTURED = "2027-01-02T02:01:24Z";
  const captured = Date.parse(CAPTURED);
  const capture = (name: string) => fixture(`generation-20270102/${name}`);
  const index = capture("ar.xml");
  const MESSAGE = "https://ssl.smn.gob.ar/feeds/CAP/xml_generados/CAP_";
  const withLinks = (change: (link: string, i: number) => string) => {
    let i = 0;
    return Buffer.from(
      index
        .toString()
        .replace(
          /(<item>.*?<link>)(.*?)(<\/link>)/gs,
          (_, a, link, b) => a + change(link, i++) + b,
        ),
    );
  };

  it("names the reviewed messages, and counts and names what it leaves out", () => {
    const { names, lacks } = smnIndex(index, "ar", captured);
    expect(names).toHaveLength(3);
    expect(names.every((name) => /^CAP_\w+$/.test(name))).toBe(true);
    expect(lacks).toBe(
      "9 of 12 listed warnings are left out: 7 heat warnings, 2 short-term warnings",
    );
  });

  it("reads the list as well when SMN names its other host, and asks the reviewed one all the same", () => {
    const moved = withLinks((was) => was.replace("//ssl.smn.gob.ar/", "//www3.smn.gob.ar/"));
    expect(moved.toString()).toContain("https://www3.smn.gob.ar/feeds/CAP/xml_generados/CAP_");
    expect(smnIndex(moved, "ar", captured)).toEqual(smnIndex(index, "ar", captured));
  });

  it("asks for the reviewed messages alone, and says at the end what it left out", () => {
    const feed = catalogFeed("ar-smn-alerts");
    const first = planSmn(feed, [answer("index", index)], { ...ctx, fetchedAt: CAPTURED });
    if (!("operations" in first)) throw new Error("no operations");
    const { names, lacks } = smnIndex(index, "ar", captured);
    expect(first.operations.map(({ arguments: { name } }) => name)).toEqual(names);
    const last = planSmn(feed, [answer("message", fixture("cap-1.xml"))], {
      ...ctx,
      fetchedAt: CAPTURED,
      progress: first.progress,
    });
    expect(last).toMatchObject({ finish: true, lacks });
  });

  it("goes on where nothing but what it knows and leaves out is listed", () => {
    const others = Buffer.from(
      index.toString().replace(/<item>(?:(?!<\/item>).)*xml_generados.*?<\/item>/gs, ""),
    );
    expect(smnIndex(others, "ar", captured)).toEqual({
      names: [],
      lacks: "9 of 9 listed warnings are left out: 7 heat warnings, 2 short-term warnings",
    });
    expect(
      planSmn(catalogFeed("ar-smn-alerts"), [answer("index", others)], {
        ...ctx,
        fetchedAt: CAPTURED,
      }),
    ).toMatchObject({ finish: true, lacks: expect.stringContaining("9 of 9") });
  });

  it.each([
    [
      "http://ssl.smn.gob.ar/feeds/CAP/xml_generados/CAP_1.xml",
      "under ssl.smn.gob.ar/feeds/CAP/xml_generados",
    ],
    [
      "https://ssl.smn.gob.ar/feeds/CAP/xml_generados/CAP_1.xml?a=1",
      "under ssl.smn.gob.ar/feeds/CAP/xml_generados",
    ],
    [
      "https://ssl.smn.gob.ar/feeds/CAP/xml_generados/../CAP_1.xml",
      "under ssl.smn.gob.ar/feeds/CAP",
    ],
    [
      "https://ssl.smn.gob.ar.example.org/feeds/CAP/xml_generados/CAP_1.xml",
      "under ssl.smn.gob.ar.example.org/feeds/CAP/xml_generados",
    ],
    ["https://someone:secret@example.org/a/CAP_1.xml", "under example.org/a"],
    ["file:///etc/passwd", "at no web address"],
    ["CAP_1.xml", "at no web address"],
    ["", "at no web address"],
  ])("never follows %s, and keeps the others", (link, where) => {
    const { names, lacks } = smnIndex(
      withLinks((was) => (was.startsWith(MESSAGE) ? was : link)),
      "ar",
      captured,
    );
    expect(names).toHaveLength(3);
    expect(lacks).toBe(`9 of 12 listed warnings are left out: 9 unreviewed ${where}`);
  });

  it("names a few unreviewed addresses in full and counts the rest", () => {
    const { lacks } = smnIndex(
      withLinks((was, i) =>
        was.startsWith(MESSAGE) ? was : `https://example.org/${i}${"x".repeat(300)}/CAP_1.xml`,
      ),
      "ar",
      captured,
    );
    expect(lacks).toMatch(/^9 of 12 .*, 6 unreviewed elsewhere$/);
    expect(lacks!.length).toBeLessThan(600);
  });

  it("refuses an index of which it can read nothing and does not know the rest", () => {
    const moved = withLinks((was) => was.replace("xml_generados", "nuevo"));
    expect(() => smnIndex(moved, "ar", captured)).toThrow(
      "SMN: unreviewed CAP link: 12 of 12 listed warnings are left out",
    );
  });

  /**
   * Why neither kind is read: each says it was sent hours after SMN's server had
   * the file, for it writes UTC digits with Argentina's offset. Read as they are,
   * a short-term warning of two hours would begin when it is over, and one message
   * dated ahead of its poll refuses the whole bulletin. SMN states no update and no
   * cancellation in them, gives every heat warning of a day the same identifier,
   * and some of those name no area.
   */
  it("leaves out kinds whose clocks run three hours ahead", () => {
    const { captures } = JSON.parse(capture("provenance.json").toString()) as {
      captures: { file: string; headers?: Record<"Date" | "Last-Modified", string> }[];
    };
    const ids: string[] = [];
    for (const { file, headers } of captures) {
      if (headers === undefined) continue;
      const alert = readCapXml(capture(file), true);
      const sent = Date.parse(alert.sent);
      const written = Date.parse(headers["Last-Modified"]);
      expect(sent - written, file).toBeGreaterThan(2 * 3_600_000);
      expect(Math.abs(sent - 3 * 3_600_000 - written), file).toBeLessThan(3_600_000);
      expect([alert.msgType, alert.references], file).toEqual(["Alert", undefined]);
      ids.push(alert.identifier);
      if (file === "heat-without-area.xml")
        expect(alert.info?.flatMap((info) => info.area ?? [])).toEqual([]);
    }
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(2);
  });
});

describe("SMN's plan", () => {
  const feed = catalogFeed("ar-smn-alerts");

  it("asks for the index, then for every message it lists, and ends", () => {
    expect(planSmn(feed, [], ctx)).toEqual({ operations: [{ operation: "index", arguments: {} }] });
    const index = planSmn(feed, [answer("index", fixture("ar-rss.xml"))], ctx);
    expect(index).toEqual({
      operations: smnIndex(fixture("ar-rss.xml"), "ar", at).names.map((name) => ({
        operation: "message",
        arguments: { name },
      })),
    });
    expect(planSmn(feed, [answer("message", fixture("cap-1.xml"))], ctx)).toEqual({
      finish: true,
      read: [
        {
          receipt: 0,
          id: /<identifier>(.*?)</.exec(fixture("cap-1.xml").toString())![1],
          publishedAt: new Date(
            /<sent>(.*?)</.exec(fixture("cap-1.xml").toString())![1]!,
          ).toISOString(),
          expiresAt: new Date(
            /<expires>(.*?)</.exec(fixture("cap-1.xml").toString())![1]!,
          ).toISOString(),
        },
      ],
    });
  });

  it("ends with the index where it lists nothing, and refuses a message without its clocks", () => {
    const acp = catalogFeed("ar-smn-acp-alerts");
    expect(planSmn(acp, [answer("index", fixture("acp-rss.xml"))], ctx)).toEqual({ finish: true });
    const cap = fixture("cap-1.xml").toString();
    const without = (tag: string) =>
      Buffer.from(cap.replace(new RegExp(`<${tag}>.*?</${tag}>`), ""));
    expect(() => planSmn(feed, [answer("message", without("sent"))], ctx)).toThrow("CAP sent");
    expect(() => planSmn(feed, [answer("message", without("expires"))], ctx)).toThrow("expiry");
    expect(() => planSmn(feed, [answer("message", Buffer.from("<alert/>"))], ctx)).toThrow("CAP");
  });
});
