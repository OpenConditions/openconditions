import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { parseNswRfs } from "../formats/nsw-rfs.js";
import { catalogFeed, parseContext } from "./helpers/hazards-feed.js";
import { malformedInfo, revisionCycle } from "./helpers/nsw-rfs.js";
import { sealFailures } from "./helpers/seal.js";

const body = readFileSync(new URL("./fixtures/nsw-rfs-current.xml", import.meta.url));
const at = "2026-11-07T17:13:00Z";
const parse = (b = body, fetchedAt = at) =>
  parseNswRfs(catalogFeed("au-nsw-rfs-alerts"), { alerts: [b] }, parseContext(fetchedAt));
describe("NSW RFS current incidents", () => {
  test("accounts official records, seals and publishes only wildfire anchors with full instructions", () => {
    const out = parse();
    expect(out.situations.length).toBeGreaterThan(0);
    expect(sealFailures(out.situations)).toEqual([]);
    expect(out.records!.inputCount).toBe(
      out.records!.accepted + out.records!.terminal + out.records!.duplicates,
    );
    for (const s of out.situations) {
      expect(s).toMatchObject({
        kind: "alert",
        type: "fire",
        subtype: "wildfire",
        effects: [],
        location: { extent: "point", fuzziness: "extent_unknown", geometry: { type: "Point" } },
      });
      expect(s["instruction"]).toBeDefined();
      expect(s["validity"]).toMatchObject({ status: "active" });
    }
  });
  test.each([
    "<html>error</html>",
    body.toString().slice(0, -80),
    body.toString().replace("<info>", '<info xmlns="urn:foreign">'),
    '<!DOCTYPE x [<!ENTITY x "boom">]>' + body.toString(),
  ])("rejects whole malformed document", (text) =>
    expect(() => parse(Buffer.from(text))).toThrow(),
  );
  test("rejects stale source publication regardless of retrieval", () =>
    expect(() => parse(body, "2026-11-09T00:00:00Z")).toThrow(/fresh/));
  test("preserves publisher-qualified incident grouping across message identities", () => {
    const a = parse();
    const b = parse(
      Buffer.from(
        body.toString().replaceAll("2026-11-07T20:51:00.0000000:", "2026-11-07T21:51:00.0000000:"),
      ),
    );
    expect(a.situations.map((s) => s["groupId"])).toEqual(b.situations.map((s) => s["groupId"]));
  });
});

test.each([
  ["missing fire semantics", "<valueName>IsFire</valueName>", "<valueName>Absent</valueName>"],
  ["unknown fire semantics", "<value>Yes</value>", "<value>Unknown</value>"],
  ["unknown native code", "<value>bushFire</value>", "<value>unknownFire</value>"],
  ["missing native code", "https://govshare.gov.au/xmlui/handle/10772/6495", "urn:unknown"],
  ["unknown incident type", "<value>Bush Fire</value>", "<value>Unknown Fire</value>"],
  [
    "contradiction",
    "<valueName>IsFire</valueName>\r\n\t\t\t\t\t\t\t<value>Yes</value>",
    "<valueName>IsFire</valueName><value>No</value>",
  ],
  ["constructed Update", "<msgType>Alert</msgType>", "<msgType>Update</msgType>"],
  ["constructed Cancel", "<msgType>Alert</msgType>", "<msgType>Cancel</msgType>"],
])("fails the whole snapshot for %s", (_name, from, to) => {
  expect(body.toString()).toContain(from);
  expect(() => parse(Buffer.from(body.toString().replace(from, to)))).toThrow();
});

test("unmapped LGA anchor is coarse and still has unknown fire extent", () => {
  const out = parse(
    Buffer.from(body.toString().replace("<headline>", "<headline>(Unmapped Incident) ")),
  );
  expect(out.situations[0]).toMatchObject({ location: { fuzziness: "low_res", extent: "point" } });
  expect(sealFailures(out.situations)).toEqual([]);
});

test("prefixes are resolved by namespace, including inherited CAP declarations", () => {
  const xml = body
    .toString()
    .replaceAll(
      'xmlns="urn:oasis:names:tc:emergency:cap:1.2"',
      'xmlns="urn:oasis:names:tc:emergency:cap:1.2" xmlns:c="urn:oasis:names:tc:emergency:cap:1.2"',
    )
    .replaceAll("<info>", "<c:info>")
    .replaceAll("</info>", "</c:info>");
  expect(parse(Buffer.from(xml)).situations).toEqual(parse().situations);
});

test("duplicates have an explicit disposition; conflicting versions reject", () => {
  const xml = body.toString();
  const object = xml.match(/<contentObject>[\s\S]*?<\/contentObject>/)![0];
  const repeated = xml.replace("</EDXLDistribution>", `${object}</EDXLDistribution>`);
  const out = parse(Buffer.from(repeated));
  expect(out.records!.duplicates).toBe(1);
  expect(out.situations).toEqual(parse().situations);
  expect(() =>
    parse(
      Buffer.from(
        xml.replace(
          "</EDXLDistribution>",
          `${object.replace("Under control", "Responding")}</EDXLDistribution>`,
        ),
      ),
    ),
  ).toThrow(/conflicting/);
});

test("rejects unaccounted wrapper content rather than accepting an apparent empty/subset", () => {
  const xml = body
    .toString()
    .replace("<contentObject>", "<unexpected><contentObject>")
    .replace("</contentObject>", "</contentObject></unexpected>");
  expect(() => parse(Buffer.from(xml))).toThrow(/unaccounted/);
});
test("rejects expressly restricted instructions instead of publishing them", () => {
  const xml = body.toString().replace("<instruction>", "<instruction>No redistribution. ");
  expect(() => parse(Buffer.from(xml))).toThrow(/restricted/);
});

test("rejects duplicate singleton instructions instead of losing warning text", () => {
  const xml = body
    .toString()
    .replace("</instruction>", "</instruction><instruction>Second instruction</instruction>");
  expect(() => parse(Buffer.from(xml))).toThrow();
});

function revisionPair() {
  const xml = body.toString();
  const object = xml.match(/<contentObject>[\s\S]*?<\/contentObject>/)?.[0];
  const id = object?.match(/<identifier>(.*?)<\/identifier>/)?.[1];
  const sent = object?.match(/<sent>(.*?)<\/sent>/)?.[1];
  if (object === undefined || id === undefined || sent === undefined) {
    throw new Error("expected CAP contentObject with identifier and sent");
  }
  const refs = `<references>webmaster@rfs.nsw.gov.au,${id},${sent}</references>`;
  const updated = object
    .replace(`<identifier>${id}</identifier>`, "<identifier>constructed-update</identifier>")
    .replace("<msgType>Alert</msgType>", "<msgType>Update</msgType>")
    .replace("<incidents>", `${refs}<incidents>`);
  const cancelled = updated
    .replace("constructed-update", "constructed-cancel")
    .replace("<msgType>Update</msgType>", "<msgType>Cancel</msgType>");
  const append = (revision: string) =>
    Buffer.from(xml.replace("</EDXLDistribution>", `${revision}</EDXLDistribution>`));
  return { id, sent, updated, cancelled, append };
}

test("rejects a blank native identifier before publishing a wildfire", () => {
  const blank = body.toString().replace(/<identifier>[^<]+/, "<identifier>   ");
  expect(() => parse(Buffer.from(blank))).toThrow("RFS: invalid CAP identity/header");
});

test("a blank-id no-info cancellation cannot suppress a verified parent", () => {
  const { cancelled, append } = revisionPair();
  const noInfo = cancelled.replace(/<info>[\s\S]*?<\/info>/, "");
  expect(parse(append(noInfo)).situations).toHaveLength(parse().situations.length - 1);
  expect(() => parse(append(noInfo.replace("constructed-cancel", "")))).toThrow(
    "RFS: invalid CAP identity/header",
  );
});

test("constructed CAP Update/Cancel references supersede only the same publisher incident", () => {
  const { id, sent, updated, cancelled, append } = revisionPair();
  const out = parse(append(updated));
  expect(out.situations).toHaveLength(parse().situations.length);
  const update = out.situations.find((s) =>
    JSON.stringify(s["externalIds"]).includes("constructed-update"),
  )!;
  expect(update["groupId"]).toBe(parse().situations[0]!["groupId"]);
  expect(update).toMatchObject({
    details: { cap: { msgType: "update", references: [{ identifier: id, sent }] } },
  });
  expect(sealFailures(out.situations)).toEqual([]);
  const result = parse(append(cancelled));
  expect(
    result.situations.find((s) => JSON.stringify(s["externalIds"]).includes("constructed-cancel")),
  ).toMatchObject({ validity: { status: "cancelled" } });
  expect(sealFailures(result.situations)).toEqual([]);
  expect(() => parse(append(updated.replace(sent, "2020-01-01T00:00:00Z")))).toThrow();
});

test.each([2, 4])("rejects a constructed %i-node equal-time revision cycle", (count) => {
  expect(() => parse(Buffer.from(revisionCycle(body.toString(), count)))).toThrow(/cycl/i);
});
test.each(["headline", "audience", "senderName", "contact", "areaDesc", "resourceDesc"])(
  "rejects explicit restrictions in %s before projection or exclusion",
  (field) => {
    const xml = body.toString().replace("<info>", `<info><${field}>No redistribution.</${field}>`);
    // Put optional scalar fields into their proper containers, avoiding duplicate singletons.
    const restricted = body.toString().includes(`<${field}>`)
      ? body.toString().replace(`<${field}>`, `<${field}>No redistribution. `)
      : field === "resourceDesc"
        ? body
            .toString()
            .replace(
              "<info>",
              "<info><resource><resourceDesc>No redistribution.</resourceDesc><mimeType>text/html</mimeType><uri>https://www.rfs.nsw.gov.au/fire-information/fires-near-me</uri></resource>",
            )
        : xml;
    expect(() => parse(Buffer.from(restricted))).toThrow(/restricted/);
  },
);
test.each(malformedInfo)(
  "rejects malformed native content mixed with valid records: %s",
  (extra) => {
    expect(() => parse(Buffer.from(body.toString().replace("<info>", `<info>${extra}`)))).toThrow();
  },
);

test.each(["excluded", "expired", "cancelled"])(
  "validates structure and notices before %s disposition",
  (branch) => {
    const { cancelled, append } = revisionPair();
    const target = branch === "cancelled" ? cancelled : body.toString();
    const xml =
      branch === "excluded"
        ? target.replace("<value>Bush Fire</value>", "<value>Planned Event</value>")
        : branch === "expired"
          ? target.replace(/<expires>[^<]+/, "<expires>2026-11-07T00:00:00+11:00")
          : target;
    const run = (message: string) =>
      parse(branch === "cancelled" ? append(message) : Buffer.from(message));
    expect(run(xml).situations).toHaveLength(
      parse().situations.length - (branch === "cancelled" ? 0 : 1),
    );
    expect(() =>
      run(xml.replace("<info>", "<info><parameter><value>lost</value></parameter>")),
    ).toThrow("RFS: expected one valueName");
    expect(() => run(xml.replace("<headline>", "<headline>No redistribution. "))).toThrow(
      /restricted/,
    );
  },
);

test("keeps valid native audience and mixed empty/nonempty parameter values", () => {
  const out = parse(
    Buffer.from(
      body
        .toString()
        .replace(
          "<info>",
          "<info><audience>Residents</audience><parameter><valueName>Extra</valueName><value>Keep this text</value></parameter>",
        ),
    ),
  );
  expect(out.situations[0]).toMatchObject({
    details: {
      cap: {
        audience: [{ lang: "en-AU", text: "Residents" }],
        parameters: expect.arrayContaining([{ valueName: "Extra", value: "Keep this text" }]),
      },
    },
  });
  expect(sealFailures(out.situations)).toEqual([]);
});

test.each([undefined, false, "true", 1, null])(
  "only literal true qualifies a native snapshot (%s)",
  (flag) => {
    expect(
      parseNswRfs(
        { ...catalogFeed("au-nsw-rfs-alerts"), rfsCurrentSnapshotQualified: flag } as never,
        { alerts: [body] },
        parseContext(at),
      ).qualification,
    ).toBe("unqualified");
  },
);

test("accepts a constructed longer acyclic equal-time native revision chain", () => {
  const xml = revisionCycle(body.toString(), 4).replace(
    "webmaster@rfs.nsw.gov.au,cycle-0,",
    "webmaster@rfs.nsw.gov.au,prior-message-outside-snapshot,",
  );
  const out = parse(Buffer.from(xml));
  expect(out.situations).toHaveLength(17);
  expect(
    out.situations.filter((s) => JSON.stringify(s["externalIds"]).includes("cycle-")),
  ).toHaveLength(1);
  expect(
    out.situations.find((s) => JSON.stringify(s["externalIds"]).includes("cycle-0")),
  ).toMatchObject({
    groupId: "nsw-rfs:webmaster@rfs.nsw.gov.au:684655",
  });
  expect(sealFailures(out.situations)).toEqual([]);
});

test("bounded mode uses incident identity and never grants absence authority", () => {
  const out = parse();
  expect(out.situationsComplete).toBe(false);
  for (const s of out.situations)
    expect(s["id"]).toBe(
      `oc:situation:au-nsw-rfs-alerts:${String(s["groupId"]).split(":").at(-1)}`,
    );
});
test("rejects empty generations without asserting withdrawal", () => {
  expect(() =>
    parse(Buffer.from(body.toString().replace(/<contentObject>[\s\S]*?<\/contentObject>/g, ""))),
  ).toThrow(/empty/);
});

test("accounts and seals every in-scope message of the 9 November provider capture", () => {
  const raw = readFileSync(new URL("./fixtures/nsw-rfs-activation.xml", import.meta.url));
  const out = parse(raw, "2026-11-09T09:10:49Z");
  expect(out.records).toMatchObject({ inputCount: 23, accepted: 11, terminal: 12 });
  expect(sealFailures(out.situations)).toEqual([]);
});
