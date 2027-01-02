import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Change } from "../instance/configuration.js";
import type { Preview } from "../instance/preview.js";
import { previewLines } from "../ops/instance-text.js";
import { type TestInstance, testInstance, testRelease, WHO } from "./helpers/instance.js";
import { ACCOUNT, KEYED, keyedFiles, LOGGED_IN, LOGIN } from "./helpers/keyed.js";

/**
 * A credential that was entered is never shown again, so nobody may have it sent
 * to them either: a feed of the instance's own takes an account only where the
 * release's feeds take it, unless whoever approves it names the account and the host.
 */

const [ALFA] = KEYED;
const OWN = "pt-mirror-fuel";
const ELSEWHERE = "collector.example";
const catalogue = JSON.parse(keyedFiles()["feeds/fuel/pt.jsonc"]!).feeds as {
  [key: string]: unknown;
  auth: Record<string, unknown>;
}[];

type OwnFeed = NonNullable<NonNullable<Change["local"]>[string]>;
/** One of the release's definitions, written over. */
const own = (index: number, more: Record<string, unknown>): OwnFeed => ({
  domain: "fuel",
  region: "pt",
  definition: { ...catalogue[index]!, operator: "mirror", name: "My own", ...more },
});
const DEFINED = { approve: false } as const;
const at = (host: string) => ({
  endpoints: { main: { url: `https://${host}/prices`, cadenceSec: 1800 } },
});
const selecting = (definition: OwnFeed, id = OWN): Change => ({
  local: { [id]: definition },
  feeds: { [id]: {} },
});

let t: TestInstance;
beforeEach(async () => {
  t = await testInstance({ image: testRelease(1, { files: keyedFiles() }) });
}, 60_000);
afterEach(() => t.close());

const apply = async (change: Change, credentialHosts?: Record<string, string[]>) => {
  const expected = await t.operations.preview(change);
  return t.operations.apply({
    ...WHO,
    change,
    expected,
    ...(credentialHosts ? { credentialHosts } : {}),
  });
};
const sends = (preview: Preview, id = OWN) => preview.feeds.find((feed) => feed.id === id)?.sends;
const approved = async (id = OWN) =>
  (await t.operations.status()).feeds.find((feed) => feed.id === id)?.approved ?? false;
const blockers = (decision: { result: unknown }) =>
  (decision.result as { blockers?: unknown[] }).blockers;

describe("the credentials of an account", () => {
  it("go along with a feed of the release, and the preview says whose and where", async () => {
    const preview = await t.operations.preview({ feeds: { [ALFA]: {} } });
    expect(sends(preview, ALFA)).toEqual([{ account: ACCOUNT, hosts: ["alfa.example.test"] }]);
    expect((await apply({ feeds: { [ALFA]: {} } })).outcome).toBe("committed");
  });

  it("go to another host only once whoever approves it names both", async () => {
    await t.operations.setCredentials({
      ...WHO,
      account: ACCOUNT,
      values: { user: "u", password: "p" },
    });
    const change = selecting(own(0, at(ELSEWHERE)));
    const preview = await t.operations.preview(change);
    expect(sends(preview)).toEqual([
      { account: ACCOUNT, hosts: [ELSEWHERE], elsewhere: [ELSEWHERE] },
    ]);
    expect(previewLines(preview).join("\n")).toMatch(
      new RegExp(`${ACCOUNT}.*${ELSEWHERE}.*no feed of the release`),
    );

    const others: (Record<string, string[]> | undefined)[] = [
      undefined,
      { [ACCOUNT]: ["alfa.example.test"] },
      { other: [ELSEWHERE] },
    ];
    for (const accepted of others) {
      const refused = await apply(change, accepted);
      expect(refused.outcome).toBe("refused");
      expect(blockers(refused)).toMatchObject([
        { code: "credential_host", feed: OWN, message: expect.stringContaining(ELSEWHERE) },
      ]);
      expect(await approved()).toBe(false);
    }
    const decision = await apply(change, { [ACCOUNT]: [ELSEWHERE] });
    expect(decision.outcome).toBe("committed");
    expect(decision.result).toMatchObject({ credentialHosts: { [ACCOUNT]: [ELSEWHERE] } });
    expect(await approved()).toBe(true);

    // What was accepted stands for the host it was accepted for.
    const moved = selecting(own(0, at("other.example")));
    expect(sends(await t.operations.preview(moved))).toMatchObject([
      { elsewhere: ["other.example"] },
    ]);
    const renamed = selecting(own(0, { ...at(ELSEWHERE), license: "CC0-1.0" }));
    expect(sends(await t.operations.preview(renamed))?.[0]).not.toHaveProperty("elsewhere");
  });

  it("go to no host the preview does not name, however its address is written", async () => {
    await t.operations.setCredentials({
      ...WHO,
      account: ACCOUNT,
      values: { user: "u", password: "p" },
    });
    // biome-ignore-start lint/suspicious/noTemplateCurlyInString: catalogue placeholders
    for (const url of [
      "https://collector.example\\${tag}@alfa.example.test/prices",
      "https://${tag}@alfa.example.test/prices",
      "https://${tag}.example.test/prices",
      "https://alfa.example.test/\t${tag}",
    ]) {
      const definition = own(0, {
        homepage: "https://alfa.example.test",
        credentials: { tag: { title: "Tag", default: "1" } },
        endpoints: { main: { url, cadenceSec: 1800 } },
      });
      const refusal = await t.operations.preview(selecting(definition)).then(() => "", String);
      expect(refusal, url).toMatch(/an address/);
      expect(refusal).not.toContain(ELSEWHERE);
    }
    // biome-ignore-end lint/suspicious/noTemplateCurlyInString: catalogue placeholders
  });

  it("go where the release takes them without a word, and no further by a definition's own id", async () => {
    expect((await apply(selecting(own(0, at("beta.example.test"))))).outcome).toBe("committed");
    // The release's definition it stands over still says where the account goes.
    const over = own(0, { ...at(ELSEWHERE), operator: "alfa" });
    expect(sends(await t.operations.preview(selecting(over, ALFA)), ALFA)).toMatchObject([
      { account: ACCOUNT, elsewhere: [ELSEWHERE] },
    ]);
  });

  it("are not sent to the token address of a definition of one's own", async () => {
    const auth = { ...catalogue[2]!.auth, tokenUrl: `https://${ELSEWHERE}/token` };
    const elsewhere = { ...at("gama.example.test"), auth };
    // Beside a feed of the release that logs in to the account, it has to log in alike.
    await expect(t.operations.preview(selecting(own(2, elsewhere)))).rejects.toThrow(
      /differs from that of/,
    );

    // Over the only one, it could say where the login goes.
    await t.close();
    const files = keyedFiles();
    const alone = JSON.parse(files["feeds/fuel/pt.jsonc"]!);
    alone.feeds = alone.feeds.filter(({ operator }: { operator: string }) => operator !== "delta");
    files["feeds/fuel/pt.jsonc"] = JSON.stringify(alone);
    t = await testInstance({ image: testRelease(1, { files }) });
    const authorizeUrl = `https://${ELSEWHERE}/authorize`;
    const over = own(2, {
      ...elsewhere,
      operator: "gama",
      auth: { ...auth, authorizeUrl },
    });
    const change = selecting(over, LOGGED_IN);
    expect(sends(await t.operations.preview(change), LOGGED_IN)).toMatchObject([
      { account: LOGIN, elsewhere: [ELSEWHERE] },
    ]);
    // Defined and not approved, it takes no part in a login either.
    await apply({ ...change, feeds: { [LOGGED_IN]: DEFINED } });
    expect(new URL((await t.operations.beginLogin(LOGIN)).url).host).toBe("login.example.test");
    expect(await approved(LOGGED_IN)).toBe(false);
  });

  it("of a feed's own account need a word once they are held", async () => {
    const keyed = (host: string) =>
      own(0, {
        ...at(host),
        credentials: { api_key: { title: "Key" } },
        auth: { kind: "query-key", param: "key", credential: "api_key" },
      });
    const first = selecting(keyed("api.example"));
    expect(sends(await t.operations.preview(first))).toEqual([
      { account: OWN, hosts: ["api.example"] },
    ]);
    expect((await apply(first)).outcome).toBe("committed");
    await t.operations.setCredentials({ ...WHO, account: OWN, values: { api_key: "k" } });
    const moved = selecting(keyed(ELSEWHERE));
    expect(sends(await t.operations.preview(moved))).toMatchObject([{ elsewhere: [ELSEWHERE] }]);
    // Defining it first and approving it later comes to the same.
    await apply({ ...moved, feeds: { [OWN]: DEFINED } });
    const later = { feeds: { [OWN]: {} } };
    expect(blockers(await apply(later))).toMatchObject([{ code: "credential_host" }]);
    expect((await apply(later, { [OWN]: [ELSEWHERE] })).outcome).toBe("committed");
  });
});
