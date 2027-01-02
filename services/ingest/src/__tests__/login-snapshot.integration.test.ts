import { StaleRevisionError } from "@openconditions/storage";
import { TEST_SECRETS_KEY } from "@openconditions/test-database";
import { afterEach, expect, it } from "vitest";
import { readApprovals } from "../acquisition/stored.js";
import { runInstanceCommand } from "../ops/instance.js";
import { type TestInstance, testInstance, testRelease, WHO } from "./helpers/instance.js";
import { keyedFiles, LOGGED_IN, LOGIN, TOKEN_URL } from "./helpers/keyed.js";

let t: TestInstance;
afterEach(async () => t?.close());

async function install(scope: string) {
  const files = keyedFiles();
  const path = "feeds/fuel/pt.jsonc";
  files[path] = files[path]!.replaceAll('"clientId":', `"scope":"${scope}","clientId":`);
  const bundle = await t.publisher.publish(testRelease(2, { files }));
  const { release } = await t.operations.import(bundle, WHO);
  expect((await t.apply({ release: { digest: release!.digest } })).outcome).toBe("committed");
}

const granted = () => Response.json({ access_token: "access", refresh_token: "refresh" });
const current = async () => ({
  revision: (await t.operations.status()).revision,
  approval: (await readApprovals(t.sql)).get(LOGGED_IN),
  grants: [...(await t.sql`SELECT * FROM conditions.oauth_grant`)],
});

it.each(["login", "import"])(
  "the %s command cannot replace a login changed during its prompt",
  async (command) => {
    t = await testInstance();
    await install("read");
    await t.approve(LOGGED_IN);
    t.ctx.fetch = async () => granted();
    const errors: string[] = [];
    let before: Awaited<ReturnType<typeof current>> | undefined;
    let exchanged = 0;
    const code = await runInstanceCommand(
      [
        "login",
        ...(command === "import" ? ["import"] : []),
        LOGIN,
        "--access",
        "same",
        "--reason",
        "renew",
      ],
      {
        env: {
          ...t.ctx.env,
          DATABASE_URL: t.db.url,
          OPENCONDITIONS_INSTANCE_ID: t.ctx.instanceId,
          OPENCONDITIONS_SECRETS_KEY: TEST_SECRETS_KEY,
          OPENCONDITIONS_STATE_DIR: t.directory,
        },
        err: (line) => errors.push(line),
        out: () => {},
        ask: async () => {
          await t.operations.importGrant({
            ...WHO,
            account: LOGIN,
            refreshToken: "another",
            access: "changed",
          });
          await t.approve(LOGGED_IN);
          before = await current();
          return "stale";
        },
        fetch: async () => {
          exchanged++;
          return granted();
        },
      },
    );
    expect(before?.approval?.review).toBeTruthy();
    expect(exchanged).toBe(0);
    expect(code).toBe(1);
    expect(errors.join(" ")).toMatch(/were changed meanwhile/);
    expect(await current()).toEqual(before);
  },
);

it.each(["before", "during"])("refuses a declaration changed %s the exchange", async (when) => {
  t = await testInstance({ image: testRelease(1, { files: keyedFiles() }) });
  const { login } = await t.operations.beginLogin(LOGIN);
  const next = () => install("different");
  let exchanges = 0;
  if (when === "before") await next();
  t.ctx.fetch = async (input) => {
    expect(String(input)).toBe(TOKEN_URL);
    exchanges++;
    if (when === "during") await next();
    return granted();
  };
  await expect(
    t.operations.completeLogin({
      ...WHO,
      account: LOGIN,
      login,
      answer: "code",
      seen: { version: 0, identity: 0 },
    }),
  ).rejects.toThrow(StaleRevisionError);
  expect(exchanges).toBe(when === "before" ? 0 : 1);
  expect((await current()).grants).toEqual([]);
});
