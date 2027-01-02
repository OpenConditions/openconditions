import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SecretsKey, sealInstanceId } from "@openconditions/core/server";
import {
  createTestDatabase,
  TEST_SECRETS_KEY,
  type TestDatabase,
} from "@openconditions/test-database";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { roomReader, StorageGuard } from "../capacity/guard.js";
import { heldPoll } from "../capacity/held-polls.js";
import { openInstance } from "../instance/context.js";
import { settleInstance } from "../instance/settle.js";
import { readRoleView } from "../instance/view.js";
import { runInstanceCommand } from "../ops/instance.js";
import { encodeBundle } from "../releases/bundle.js";
import { TRUST_ROOT } from "../releases/trust.js";
import { INSTANCE, tryingRunner } from "./helpers/instance.js";
import { derived } from "./helpers/live-service.js";
import { TestPublisher } from "./helpers/releases.js";

const IRVE = "fr-irve-charging";

let db: TestDatabase;
let directory: string;
let env: NodeJS.ProcessEnv;
const publisher = new TestPublisher();

beforeAll(async () => {
  db = await createTestDatabase({ pool: { max: 4 } });
  directory = await mkdtemp(join(tmpdir(), "oc-command-"));
  const root = join(directory, "root.json");
  await writeFile(root, publisher.trustRoot);
  env = {
    NODE_ENV: "test",
    DATABASE_URL: db.url,
    OPENCONDITIONS_INSTANCE_ID: INSTANCE,
    OPENCONDITIONS_SECRETS_KEY: TEST_SECRETS_KEY,
    OPENCONDITIONS_STATE_DIR: directory,
    [TRUST_ROOT]: root,
  };
}, 120_000);
beforeEach(async () => {
  await db.sql`TRUNCATE conditions.instance_state, conditions.source_approval, conditions.source,
    conditions.feed_setting, conditions.local_feed, conditions.instance_decision, conditions.instance_request,
    conditions.importer_trust, conditions.importer_withdrawal CASCADE`;
  await sealInstanceId(db.sql, INSTANCE);
  // The release of the working tree, as the image would carry it.
  await settleInstance(
    await openInstance(db.sql, INSTANCE, SecretsKey.parse(TEST_SECRETS_KEY), env),
  );
}, 60_000);
afterAll(async () => {
  await db?.close();
  await rm(directory, { recursive: true, force: true });
}, 30_000);

/** What the operator answers, in order, and what each was asked. */
let answers: string[] = [];
let asked: { question: string; secret: boolean }[] = [];

async function instance(...args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  asked = [];
  const code = await runInstanceCommand(args, {
    ask: async (question, { secret }) => {
      asked.push({ question, secret });
      return answers.shift() ?? "";
    },
    env,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}
/** The command a preview prints, as a shell would split it, with a reason filled in. */
const printed = (out: string): string[] =>
  [...out.slice(out.indexOf("  instance apply")).matchAll(/'((?:[^'])*)'|"([^"]*)"|([^\s\\]+)/g)]
    .map(([, single, double, plain]) => single ?? double ?? plain ?? "")
    .slice(1)
    .map((word) => (word === "<why>" ? "read and accepted" : word));

describe("instance", () => {
  it("leaves every feed the guide has a reader approve free to poll", async () => {
    const guide = await readFile(new URL("../../../../docs/feeds.md", import.meta.url), "utf8");
    const command = /^instance (preview --approve .+)$/m.exec(guide)![1]!.split(" ");
    /** Approves as the command says, and returns what holds each feed then. */
    const held = async (args: string[]) => {
      expect(await instance(...printed((await instance(...args)).out))).toMatchObject({ code: 0 });
      const ctx = await openInstance(db.sql, INSTANCE, SecretsKey.parse(TEST_SECRETS_KEY), env);
      const view = await readRoleView({ ...ctx, importers: tryingRunner() }, "primary");
      const guard = new StorageGuard(roomReader(db.sql, () => view.capacity, { raw: directory }));
      await guard.look();
      return Object.fromEntries(
        view.plan.bulk.map((feed) => [feed.id, heldPoll(feed, guard)?.reason]),
      );
    };
    const [events, flow] = ["fi-digitraffic-events", "fi-fintraffic-flow"] as const;
    const limit = command.indexOf("--limit");
    const without = limit < 0 ? command : command.toSpliced(limit, 2);
    expect(await held(without)).toEqual({ [events]: undefined, [flow]: "no_limit" });
    expect(await held(command)).toEqual({ [events]: undefined, [flow]: undefined });
  });

  it("shows what a feed asks and under which terms, and prints the command that accepts it", async () => {
    const shown = await instance("preview", "--approve", IRVE, "--cadence", `${IRVE}.status=900`);
    expect(shown.code).toBe(0);
    expect(shown.out).toMatch(/^fr-irve-charging: approve$/m);
    expect(shown.out).toMatch(/^ {2}licence +etalab-2\.0 https:/m);
    expect(shown.out).toMatch(/^ {2}contacts +proxy\.transport\.data\.gouv\.fr, www\.data\.gouv/m);
    expect(await db.sql`SELECT 1 FROM conditions.source_approval`).toHaveLength(0);

    const applied = await instance(...printed(shown.out));
    expect(applied).toMatchObject({ code: 0, err: "" });
    expect(applied.out).toMatch(/^Committed at revision 2\./);
    const status = await instance("status");
    expect(status.out).toMatch(/^test\.example\.org, revision 2$/m);
    // No process runs here, so nothing has taken the approval up.
    expect(status.out).toMatch(/^fr-irve-charging: approved, primary \(which does not run\)$/m);
    expect(status.out).toMatch(/configure by cli:.+: committed at 2 \(read and accepted\)$/m);
    // The same command again finds its decision, and a later one does not take it for its own.
    expect((await instance(...printed(shown.out))).out).toBe(applied.out);
    const opposite = printed(shown.out).map((arg) => (arg === "--approve" ? "--deselect" : arg));
    expect((await instance(...opposite)).code).toBe(1);
    expect((await instance(...printed(shown.out), "--actor", "someone-else")).code).toBe(1);
    const wrongRevision = printed(shown.out).map((arg) => arg.replace(/^1\./, "7."));
    expect((await instance(...wrongRevision)).code).toBe(1);
    expect((await instance(...printed(shown.out).slice(0, -1), "different reason")).code).toBe(1);
    const late = await instance("preview", "--deselect", IRVE);
    await instance("pause", IRVE, "--reason", "a look at it");
    const refused = await instance(...printed(late.out));
    expect(refused.code).toBe(1);
    expect(refused.err).toMatch(/is at revision 3, not 2[\s\S]*Nothing was changed/);
  });

  it("compares the file bytes again on retry, even after the configuration changed", async () => {
    const file = join(directory, "apply.json");
    const contents = JSON.stringify({
      format: "openconditions-configuration/1",
      feeds: { [IRVE]: {} },
    });
    await writeFile(file, contents);
    const args = printed((await instance("preview", "--file", file)).out);
    const first = await instance(...args);
    expect(first.code, first.err).toBe(0);
    await instance("pause", IRVE, "--reason", "maintenance");
    expect(await instance(...args)).toEqual(first);
    await writeFile(file, `${contents}\n`);
    expect((await instance(...args)).code).toBe(1);
    await rm(file);
    expect((await instance(...args)).code).toBe(1);
    expect((await instance("decision", args[args.indexOf("--preview") + 1]!)).code).toBe(0);
  }, 60_000);

  it("requires the observed version to resume and leaves a subsequent pause in place", async () => {
    const why = ["--reason", "maintenance"];
    const approve = await instance(...printed((await instance("preview", "--approve", IRVE)).out));
    expect(approve.code, approve.err).toBe(0);
    await instance("pause", IRVE, ...why);
    const listing = await instance("feeds", IRVE);
    const seen = /version\s+(\d+\.\d+)/.exec(listing.out)?.[1];
    expect(seen).toBeDefined();
    expect((await instance("resume", IRVE, ...why)).code).toBe(2);
    const again = ["resume", `${IRVE}=${seen}`, ...why];
    expect((await instance(...again)).code).toBe(0);
    await instance("pause", IRVE, ...why);
    expect((await instance(...again)).code).toBe(1);
    expect((await instance("feeds", IRVE)).out).toContain("paused");
  }, 60_000);

  it("names the feeds a pattern stands for, so that nothing else can slip in", async () => {
    const { out } = await instance("preview", "--approve", "fi-digitraffic-*");
    const args = printed(out);
    expect(args.join(" ")).not.toContain("*");
    expect(args.filter((arg) => arg === "--approve").length).toBeGreaterThan(2);
    expect((await instance("preview", "--approve", "xx-*")).err).toMatch(/matches no feed/);
  });

  it("takes one literal retained feed, even when a pattern would match only one", async () => {
    const file = join(directory, "retained.json");
    await writeFile(
      file,
      JSON.stringify({
        format: "openconditions-configuration/1",
        feeds: { [IRVE]: {}, "es-minetur-fuel": {} },
      }),
    );
    for (const args of [
      ["--retained", "*"],
      ["--retained", "fr-irve-*"],
      ["--retained", IRVE, "--retained", IRVE],
      ["--retained", IRVE, "es-minetur-fuel"],
      ["--file", file, "--retained", IRVE, "--retained", "es-minetur-fuel"],
      ["--retained", IRVE, "--deselect", IRVE],
    ]) {
      const { code, err, out } = await instance("preview", ...args);
      expect({ code, err, out: out.slice(0, 40) }, args.join(" ")).toMatchObject({
        code: 2,
        err: expect.stringMatching(/--retained/),
        out: "",
      });
    }
  });

  it("preserves the restriction and compares retained outputs on the printed approval", async () => {
    expect((await instance("deny", IRVE, "--use", "redistribute", "--reason", "check")).code).toBe(
      0,
    );
    const waiting = await instance("preview", "--approve", IRVE);
    expect(waiting.out).toContain("held back");
    expect(waiting.out).not.toContain("kept here");
    expect(waiting.out).not.toContain("+retained");
    const { out } = await instance("preview", "--retained", IRVE);
    expect(out).toMatch(/held back +redistribute: an operator denied it/);
    expect(out).toMatch(/since +\d{4}-\d\d-\d\dT/);
    expect(out).toMatch(/review +r1\.\d+\.[0-9a-f]{20}\+retained/);
    expect(out).toContain("0 features, 0 situations");
    expect(out).toContain("0 -> 0");
    expect(out).not.toContain("subscribed peers");
    const args = printed(out);
    expect(args).toContain("--retained");
    expect(await instance(...args)).toMatchObject({ code: 0 });
  });

  it("imports a bundle, and runs its code only for who names the publisher and each digest", async () => {
    await instance(...printed((await instance("preview", "--approve", IRVE)).out));
    const { image } = await openInstance(db.sql, INSTANCE, SecretsKey.parse(TEST_SECRETS_KEY), env);
    if (!image) throw new Error("bundle fixture requires the built image release");
    const release = await derived(image, 2, {
      readers: { "charging/irve": (code) => `${code}\n//2` },
    });
    const path = join(directory, "release.bundle");
    const { content, ...signed } = await publisher.publish(release);
    const own = new Set(image.manifest.artifacts.map(({ digest }) => digest));
    await writeFile(
      path,
      await encodeBundle({
        ...signed,
        content: new Map([...content].filter(([digest]) => !own.has(digest))),
      }),
    );
    const imported = await instance("import", path);
    expect(imported.code).toBe(0);
    expect(imported.out).toMatch(/^Test importers: 1 release\(s\) on offer, current until 20/m);
    expect(imported.out).toMatch(/Release 2 is held here and not installed/);

    const shown = await instance("preview", "--release", "staged");
    expect(shown.out).toMatch(
      /^Release 1 \([0-9a-f]{12}, this image\) -> 2 \(.+, Test importers\)$/m,
    );
    expect(shown.out).toMatch(/importers alone change/);
    const args = printed(shown.out);
    const withoutCode = args.slice(0, args.indexOf("--code-publisher"));
    const refused = await instance(...withoutCode, "--reason", "data, surely");
    expect(refused.code).toBe(1);
    expect(refused.out).toMatch(/^Refused; nothing changed\.\n {2}- it brings importers of Test/);
    // A caller can use the original alias. Once the release is installed the
    // alias no longer resolves, but a retry still has the same inputs.
    const staged = args.map((arg, i) => (args[i - 1] === "--release" ? "staged" : arg));
    const done = await instance(...staged);
    expect(done).toMatchObject({ code: 0, err: "" });
    expect(await instance(...staged)).toEqual(done);
    expect((await instance("status")).out).toMatch(/^ {2}release +2 /m);

    const back = await instance("preview", "--release", "previous", "--downgrade");
    expect((await instance(...printed(back.out))).code).toBe(0);
    expect((await instance("status")).out).toMatch(/^ {2}release +1 /m);
    await writeFile(path, "not a bundle");
    expect((await instance("import", path)).err).toMatch(/this is no importer bundle/);
  }, 60_000);

  it("exports the choices without a secret, and brings them back from the file", async () => {
    env["NASA_FIRMS_MAP_KEY"] = "a-secret-nobody-sees";
    const args = ["--approve", IRVE, "--role", `${IRVE}=heavy`, "--pin"];
    await instance(...printed((await instance("preview", ...args)).out));
    const file = await instance("export");
    expect(file.out).not.toContain("a-secret-nobody-sees");
    const path = join(directory, "configuration.json");
    await writeFile(path, file.out);
    const same = await instance("preview", "--file", path);
    expect(same.out).toMatch(/Nothing would change\./);
    await instance(...printed((await instance("preview", "--deselect", IRVE, "--unpin")).out));
    const back = await instance("preview", "--file", path);
    // The approval ended, so the file's review no longer gives it: it has to be read again.
    expect(back.out).toMatch(/^fr-irve-charging: wait for a review$/m);
  });

  it("says what it does not understand, and needs a reason for the record", async () => {
    for (const [args, message] of [
      [[], /^usage: instance status/],
      [["destroy"], /there is no command "destroy"/],
      [["preview"], /name a change/],
      [["preview", "--cadence", "x=1"], /takes <feed>\.<endpoint>=<seconds>/],
      [["preview", "--role", `${IRVE}=boss`], /is no process role/],
      [["preview", "--release", "77"], /no release 77 is held here/],
      [["apply", "--approve", IRVE, "--preview", "1", "--reason", "x"], /the token a preview/],
      [["pause", IRVE], /--reason says why/],
      [["deny", "--reason", "x"], /name the feeds to deny/],
      [["status", "--frobnicate"], /frobnicate/],
    ] as const) {
      const { code, err } = await instance(...args);
      expect([code, err]).toEqual([2, expect.stringMatching(message)]);
    }
    const { DATABASE_URL: _, ...without } = env;
    const err: string[] = [];
    expect(
      await runInstanceCommand(["status"], {
        env: without,
        out: () => {},
        err: (line) => err.push(line),
      }),
    ).toBe(2);
    expect(err.join()).toContain("DATABASE_URL is not set");
  });
});

describe("what a selection keeps and costs", () => {
  it("applies an acknowledged cold start with the declared headroom and daily budgets", async () => {
    const shown = await instance(
      "preview",
      "--approve",
      "fi-fintraffic-flow",
      "--costs",
      "--limit",
      "database=200GB",
      "--limit",
      "maintenance=4GB",
      "--limit",
      "peak-memory=3GB",
      "--limit",
      "cpu-ms=7200000",
      "--limit",
      "peer-egress=1GB",
    );
    expect(shown.code).toBe(0);
    expect(shown.out).toMatch(/^ {2}qualification +required$/m);
    expect(shown.out).toContain("4.0 GB maintenance");
    expect(shown.out).toContain("--accept-uncertain-cost");
    const result = await instance(...printed(shown.out));
    expect(result.out + result.err).toContain("Committed");
    expect(JSON.parse((await instance("export")).out).capacity).toEqual({
      databaseBytes: 2e11,
      maintenanceBytes: 4e9,
      peakMemoryBytes: 3e9,
      cpuMsPerDay: 7200000,
      peerEgressPerDay: 1e9,
    });
    expect((await instance("costs")).out).toMatch(/^ {2}qualification +required$/m);
    expect(await db.sql`SELECT 1 FROM conditions.storage_qualification`).toHaveLength(0);
  }, 60000);

  it("is set by name, declared in amounts and shown in ranges", async () => {
    const TMS = "fi-fintraffic-flow";
    const args = [
      "--approve",
      TMS,
      "--outputs",
      `${TMS}=speeds,history`,
      "--uses",
      `${TMS}=display`,
    ];
    const limits = [
      "--limit",
      "database=200GB",
      "--limit",
      "device-factor=2.5",
      "--area",
      "24,60,26,61",
    ];
    const shown = await instance("preview", ...args, ...limits, "--costs");
    expect(shown.code).toBe(0);
    expect(shown.out).toMatch(/^ {2}keeps +speeds, history$/m);
    expect(shown.out).toMatch(
      /^ {2}stored +unknown \(1 unknown\); the database is .* limit 200 GB$/m,
    );
    expect(shown.out).toMatch(
      /^ {2}fetches +all of it \(FI\), extent relative to the requested area unknown, local share unknown$/m,
    );
    const applied = await instance(...printed(shown.out));
    expect(applied.out + applied.err).toContain("Committed");
    const exported = JSON.parse((await instance("export")).out);
    expect(exported.feeds[TMS].options).toEqual({
      outputs: ["history", "speeds"],
      uses: ["display"],
    });
    expect(exported.capacity).toEqual({
      databaseBytes: 2e11,
      deviceWriteFactor: 2.5,
      area: [24, 60, 26, 61],
    });
    expect((await instance("costs")).out).toMatch(/^To run 1 feed/);
    const preset = JSON.parse((await instance("preset", "publisher")).out);
    expect(preset.feeds[TMS].options.outputs).toEqual(["speeds", "volumes", "overlays"]);
    const back = await instance("preview", "--outputs", `${TMS}=all`);
    expect(back.out).toMatch(/^ {2}adds +volumes, overlays, from its next poll on$/m);
  }, 60_000);

  it("refuses an amount, a use or an area it does not understand", async () => {
    for (const args of [
      ["--limit", "database=lots"],
      ["--limit", "disk=1GB"],
      ["--uses", "fi-fintraffic-flow=sale"],
      ["--area", "here"],
    ]) {
      expect((await instance("preview", ...args)).code).not.toBe(0);
    }
  }, 60_000);
});

describe("instance credentials", () => {
  const GROUP = "hr-hc";
  const why = ["--reason", "a test"];
  const SECRETS = ["someone-51a9", "password-8c32"];

  it("asks for each value without showing it, and never prints one", async () => {
    answers = [...SECRETS];
    const entered = await instance("credentials", "set", GROUP, ...why);
    expect([entered.code, entered.err]).toEqual([0, ""]);
    expect(asked).toEqual([
      { question: "Hrvatske ceste (Croatia) B2B username: ", secret: true },
      { question: "Hrvatske ceste (Croatia) B2B password: ", secret: true },
    ]);
    const shown = await instance("credentials", GROUP);
    expect(shown.out).toContain("hr-hc: entered here");
    expect(shown.out).toContain("deployment variable HR_HC_PASSWORD");
    const all = [entered.out, shown.out, (await instance("status", "--json")).out].join("\n");
    for (const secret of SECRETS) expect(all).not.toContain(secret);
  });

  it("takes values from files, and asks whose they are before it replaces others", async () => {
    await writeFile(join(directory, "user"), `${SECRETS[0]}\n`);
    await writeFile(join(directory, "password"), `${SECRETS[1]}\n`);
    const files = ["user", "password"].flatMap((f) => ["--value", `${f}=${join(directory, f)}`]);
    const refused = await instance("credentials", "set", GROUP, ...files, ...why);
    expect([refused.code, asked]).toEqual([1, []]);
    expect(refused.err).toMatch(/was entered before: say whether/);
    const taken = await instance("credentials", "set", GROUP, ...files, "--access", "same", ...why);
    expect(taken.code).toBe(0);
    expect((await instance("credentials", "set", GROUP, "--access", "mine", ...why)).code).toBe(2);
    expect((await instance("credentials", "nobody")).code).toBe(2);
  });

  it("says that nothing was entered where neither a terminal nor the deployment gave any", async () => {
    answers = [""];
    const before = (await instance("credentials", "sg-lta")).out;
    const empty = await instance("credentials", "set", "sg-lta", ...why);
    expect(asked).toHaveLength(1);
    expect([empty.code, empty.out]).toEqual([1, ""]);
    expect(empty.err).toMatch(
      /no credential of sg-lta was given, and the deployment provides none/,
    );
    expect((await instance("credentials", "sg-lta")).out).toBe(before);
    env["SG_LTA_API_KEY"] = "of the deployment";
    try {
      const provided = await instance("credentials", "set", "sg-lta", "--access", "same", ...why);
      expect([provided.code, asked]).toEqual([0, []]);
    } finally {
      delete env["SG_LTA_API_KEY"];
    }
  });

  it("revokes without a release to read", async () => {
    const revoked = await instance("credentials", "revoke", GROUP, ...why);
    expect(revoked).toMatchObject({ code: 0 });
    expect(revoked.out).toMatch(/Revoked the credentials of hr-hc at revision \d+/);
    expect((await instance("credentials", GROUP)).out).toContain("hr-hc: revoked at");
  });

  it("begins a login with the provider's address and keeps what it was told to itself", async () => {
    answers = ["code=the-code&state=of-another-login"];
    const refused = await instance("login", "eumetsat", ...why);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("https://user.eumetsat.int/cas/");
    expect(refused.err).toContain("the answer belongs to another login");
    expect(asked).toEqual([{ question: "Authorization code: ", secret: false }]);
    answers = ["has a space"];
    const malformed = await instance("login", "import", "eumetsat", ...why);
    expect([malformed.code, asked[0]?.secret]).toEqual([1, true]);
    expect(malformed.err).not.toContain("has a space");
  });
});
