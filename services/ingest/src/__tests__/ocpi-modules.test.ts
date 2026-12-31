import { afterAll, describe, expect, it, vi } from "vitest";
import {
  type DiscoveryRequest,
  discoverOcpiModules,
  discoveryApproval,
  runOcpiModulesCommand,
} from "../ops/ocpi-modules.js";
import { repoFeed } from "./helpers/catalog.js";
import { testImporters } from "./helpers/importers.js";

const runner = testImporters();
afterAll(() => runner.close());

const feed = repoFeed("lt-vialietuva-charging");
const PARTY = "https://party.example/ocpi";
const REQUEST: DiscoveryRequest = {
  versionsUrl: `${PARTY}/versions`,
  version: "2.2.1",
  modules: ["locations", "tariffs"],
};
const envelope = (data: unknown, status_code = 1000) =>
  Response.json({ data, status_code, timestamp: "2026-12-30T00:00:00Z" });
const VERSIONS = [
  { version: "2.1.1", url: `${PARTY}/2.1.1` },
  { version: "2.2.1", url: `${PARTY}/2.2.1` },
];
const ENDPOINTS = [
  { identifier: "credentials", role: "SENDER", url: `${PARTY}/2.2.1/credentials` },
  { identifier: "locations", role: "RECEIVER", url: `${PARTY}/2.2.1/receiver/locations` },
  { identifier: "locations", role: "SENDER", url: `${PARTY}/2.2.1/locations` },
  { identifier: "tariffs", role: "SENDER", url: `${PARTY}/2.2.1/tariffs` },
];

/** A party's two answers, each replaceable. */
function party(
  versions: () => Response = () => envelope(VERSIONS),
  details: () => Response = () => envelope({ version: "2.2.1", endpoints: ENDPOINTS }),
) {
  const asked: string[] = [];
  const redirects: unknown[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    asked.push(String(input));
    redirects.push(init?.redirect);
    return asked.length === 1 ? versions() : details();
  }) as typeof globalThis.fetch;
  return { asked, redirects, find: () => discoverOcpiModules(feed, REQUEST, { fetch, runner }) };
}

describe("an OCPI party's modules", () => {
  it("are found in the approved version, on the side that serves them", async () => {
    const { asked, redirects, find } = party();
    expect(await find()).toEqual([ENDPOINTS[2], ENDPOINTS[3]]);
    expect(asked).toEqual([`${PARTY}/versions`, `${PARTY}/2.2.1`]);
    expect(redirects).toEqual(["error", "error"]);
  });

  it.each([
    [
      "another origin",
      [{ version: "2.2.1", url: "https://elsewhere.example/2.2.1" }],
      /another origin/,
    ],
    ["no such version", [VERSIONS[0]], /exactly once/],
    ["the version twice", [VERSIONS[1], VERSIONS[1]], /exactly once/],
    ["an address that is none", [{ version: "2.2.1", url: "ftp://party.example" }], /is none/],
  ])("are not asked for when the versions name %s", async (_what, versions, why) => {
    const { asked, find } = party(() => envelope(versions));
    await expect(find()).rejects.toThrow(why);
    expect(asked).toHaveLength(1);
  });

  it.each([
    ["of another version", { version: "2.1.1", endpoints: ENDPOINTS }, /not 2\.2\.1/],
    ["without a module", { version: "2.2.1", endpoints: ENDPOINTS.slice(0, 3) }, /tariffs exactly/],
    [
      "with a module twice",
      { version: "2.2.1", endpoints: [...ENDPOINTS, ENDPOINTS[3]] },
      /tariffs exactly/,
    ],
    [
      "with a module elsewhere",
      {
        version: "2.2.1",
        endpoints: [
          ...ENDPOINTS.slice(0, 3),
          { ...ENDPOINTS[3], url: "https://elsewhere.example/tariffs" },
        ],
      },
      /another origin/,
    ],
  ])("are refused from details %s", async (_what, details, why) => {
    await expect(party(undefined, () => envelope(details)).find()).rejects.toThrow(why);
  });

  it("are refused where the party refuses or fails", async () => {
    await expect(party(() => envelope([], 2001)).find()).rejects.toThrow(/status 2001/);
    await expect(
      party(undefined, () => new Response("busy", { status: 429 })).find(),
    ).rejects.toThrow(/HTTP 429/);
  });
});

describe("the ocpi-modules command", () => {
  const args = [
    feed.id,
    "--versions-url",
    REQUEST.versionsUrl,
    "--version",
    REQUEST.version,
    ...REQUEST.modules.flatMap((module) => ["--module", module]),
  ];
  const run = async (more: string[]) => {
    const lines: string[] = [];
    const discover = vi.fn(async () => [ENDPOINTS[2]!] as never);
    const code = await runOcpiModulesCommand([...args, ...more], (l) => lines.push(l), discover);
    return { code, text: lines.join("\n"), discover };
  };

  it("asks nobody before exactly this discovery is approved, whatever the feed's approval", async () => {
    const approval = discoveryApproval(feed, REQUEST);
    const first = await run([]);
    expect(first).toMatchObject({ code: 1 });
    expect(first.text).toContain(`--approve ${approval}`);
    expect(first.discover).not.toHaveBeenCalled();
    // One more module is another discovery.
    const wider = await run(["--module", "sessions", "--approve", approval]);
    expect(wider.discover).not.toHaveBeenCalled();
    const approved = await run(["--approve", approval]);
    expect(approved).toMatchObject({ code: 0 });
    expect(approved.text).toContain(`locations (SENDER): ${PARTY}/2.2.1/locations`);
  });
});
