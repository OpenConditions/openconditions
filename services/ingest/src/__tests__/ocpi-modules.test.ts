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
  const credentials = async () => ({});
  return {
    asked,
    redirects,
    find: () => discoverOcpiModules(feed, REQUEST, { fetch, runner, credentials }),
  };
}

describe("an OCPI party's modules", () => {
  it("are found in the approved version, on the side that serves them", async () => {
    const { asked, redirects, find } = party();
    expect(await find()).toEqual([ENDPOINTS[2], ENDPOINTS[3]]);
    expect(asked).toEqual([`${PARTY}/versions`, `${PARTY}/2.2.1`]);
    expect(redirects).toEqual(["error", "error"]);
  });

  it("are not asked for after a refusal, whose body is given up", async () => {
    const cancel = vi.fn();
    const refusal = () => new Response(new ReadableStream({ cancel }), { status: 403 });
    await expect(party(refusal).find()).rejects.toThrow(/HTTP 403/);
    expect(cancel).toHaveBeenCalledOnce();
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

describe("the credentials of an OCPI party", () => {
  // PLUG's definition names https://plugcharging.co.uk alone.
  const keyed = repoFeed("gb-plug-charging");
  const own = "https://plugcharging.co.uk/ocpi";
  const ask = (versionsUrl: string) => {
    const sent: { url: string; authorization: string | null }[] = [];
    const credentials = vi.fn(async () => ({ "gb-plug-charging.api_key": "s3cret" }));
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const authorization = new Headers(init?.headers).get("authorization");
      sent.push({ url: String(input), authorization });
      return envelope(
        sent.length === 1
          ? [{ version: "2.2.1", url: `${own}/2.2.1` }]
          : { version: "2.2.1", endpoints: [{ ...ENDPOINTS[2], url: `${own}/2.2.1/locations` }] },
      );
    }) as typeof globalThis.fetch;
    const request = { versionsUrl, version: "2.2.1", modules: ["locations"] };
    return {
      sent,
      credentials,
      found: discoverOcpiModules(keyed, request, { fetch, runner, credentials }),
    };
  };

  it("go to the origin its definition names", async () => {
    const { sent, found } = ask(`${own}/versions`);
    await found;
    expect(sent).toEqual([
      { url: `${own}/versions`, authorization: "Token s3cret" },
      { url: `${own}/2.2.1`, authorization: "Token s3cret" },
    ]);
  });

  it.each([
    "https://elsewhere.example/versions",
    "https://plugcharging.co.uk.elsewhere.example/versions",
    "https://plugcharging.co.uk:8443/versions",
    "http://plugcharging.co.uk/versions",
  ])("go nowhere else: not to %s, which is refused before they are opened", async (url) => {
    const { sent, credentials, found } = ask(url);
    await expect(found).rejects.toThrow(
      /credentials of gb-plug-charging are for https:\/\/plugcharging/,
    );
    expect(credentials).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });

  it("are asked for by nobody's word: the command offers no approval of another origin", async () => {
    const lines: string[] = [];
    const argsFor = (url: string) =>
      [keyed.id, "--versions-url", url, "--version", "2.2.1", "--module", "locations"] as const;
    const discover = vi.fn();
    const run = (url: string) =>
      runOcpiModulesCommand(argsFor(url), (l) => lines.push(l), discover);
    await expect(run("https://elsewhere.example/versions")).rejects.toThrow(/are for/);
    expect(lines).toEqual([]);
    expect(await run(`${own}/versions`)).toBe(1);
    expect(lines.join("\n")).toContain("the credentials of gb-plug-charging");
    expect(discover).not.toHaveBeenCalled();
  });
});

describe("an answer of an OCPI party", () => {
  it("is given up once it outgrows what a directory may take", async () => {
    let pulled = 0;
    const endless = () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            pulled += 1;
            controller.enqueue(new Uint8Array(64 * 1024));
          },
        }),
      );
    await expect(party(endless).find()).rejects.toThrow(/larger than 1048576 bytes/);
    expect(pulled).toBeLessThan(20);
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
    const approval = discoveryApproval("test.example.org", feed, REQUEST);
    expect(discoveryApproval("other.example.org", feed, REQUEST)).not.toBe(approval);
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
