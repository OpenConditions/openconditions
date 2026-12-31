import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { planSmn, smnMessageNames } from "../cap/smn-plan.js";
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
    const names = smnMessageNames(fixture("ar-rss.xml"), "ar", at);
    expect(names.length).toBeGreaterThan(10);
    expect(new Set(names).size).toBe(names.length);
    expect(names.every((name) => /^CAP_\w+$/.test(name))).toBe(true);
  });

  it("accounts the ACP sentinel as zero without following its HTML link", () => {
    expect(smnMessageNames(fixture("acp-rss.xml"), "acp", at)).toEqual([]);
    expect(() => smnMessageNames(fixture("acp-rss.xml"), "ar", at)).toThrow();
    expect(() => smnMessageNames(fixture("ar-rss.xml"), "acp", at)).toThrow("qualification");
  });

  it("refuses frozen, HTML, malformed and escaped-path indexes", () => {
    expect(() => smnMessageNames(fixture("ar-rss.xml"), "ar", at + 3 * 86400000)).toThrow("stale");
    for (const text of [
      "<html>maintenance</html>",
      "<rss>",
      fixture("ar-rss.xml").toString().replaceAll("/feeds/CAP/xml_generados/", "/private/"),
      fixture("ar-rss.xml").toString().replaceAll("https://ssl.smn", "http://ssl.smn"),
      fixture("ar-rss.xml").toString().replaceAll(".xml</link>", ".xml?a=1</link>"),
    ]) {
      expect(() => smnMessageNames(Buffer.from(text), "ar", at)).toThrow("SMN");
    }
  });
});

describe("SMN's plan", () => {
  const feed = catalogFeed("ar-smn-alerts");

  it("asks for the index, then for every message it lists, and ends", () => {
    expect(planSmn(feed, [], ctx)).toEqual({ operations: [{ operation: "index", arguments: {} }] });
    const index = planSmn(feed, [answer("index", fixture("ar-rss.xml"))], ctx);
    expect(index).toEqual({
      operations: smnMessageNames(fixture("ar-rss.xml"), "ar", at).map((name) => ({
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
