import { SecretsKey } from "@openconditions/core/server";
import { feedGrantRequest, guardedFetch } from "@openconditions/ingest-framework";
import { StaleRevisionError } from "@openconditions/storage";
import { dumpHolds, dumpTable } from "@openconditions/test-database";
import { afterEach, describe, expect, it } from "vitest";
import { requestDigest } from "../acquisition/execution.js";
import { reviewableFeeds } from "../acquisition/selection.js";
import { readApprovals } from "../acquisition/stored.js";
import { assertPermit, type WorkPermit, WorkSuperseded } from "../authority/permit.js";
import { credentialSource } from "../credentials/source.js";
import { readAttention } from "../instance/attention.js";
import { readBasis } from "../instance/basis.js";
import { InvalidChange } from "../instance/configuration.js";
import { readRoleView } from "../instance/view.js";
import { createOAuthGrants, pgOAuthGrantStore } from "../oauth-grants.js";
import { runSource } from "../pipeline/run.js";
import { admitWork, testAuthority } from "./helpers/authority.js";
import { IRVE, type TestInstance, testInstance, testRelease, WHO } from "./helpers/instance.js";
import { ACCOUNT, KEYED, keyedFiles, LOGGED_IN, LOGIN, TOKEN_URL } from "./helpers/keyed.js";

const SECRETS = {
  user: "someone@example.test",
  password: "first-password-51a9",
};
const SECOND = { user: "someone@example.test", password: "second-password-8c32" };
const OTHER = { user: "another@example.test", password: "other-password-77d1" };
const NEVER_SHOWN = [SECRETS, SECOND, OTHER].flatMap((set) => Object.values(set));

let t: TestInstance;
afterEach(async () => {
  await t?.close();
});

const [ALFA, BETA] = KEYED;
const keyed = (files = keyedFiles()) => testInstance({ image: testRelease(1, { files }) });
const set = (
  values: Record<string, string> | undefined,
  access?: "same" | "changed",
  account = ACCOUNT,
) =>
  t.operations.setCredentials({
    ...WHO,
    account,
    ...(values ? { values } : {}),
    ...(access ? { access } : {}),
  });
const standing = async (account = ACCOUNT) =>
  (await t.operations.accounts()).find((entry) => entry.account === account)!;
const feedOf = async (id: string) => {
  const { installed } = await readBasis(t.ctx);
  return installed!.catalog.feeds.find((feed) => feed.id === id)!;
};
/** What a piece of work of the feed would go by now. */
const held = async (id: string = ALFA, ctx = t.ctx) =>
  credentialSource(t.sql, ctx).of(await feedOf(id));
const approvalOf = async (id: string) => (await readApprovals(t.sql)).get(id)!;
const revision = async () => (await t.operations.status()).revision;

async function admitted(id: string, role: "primary" | "heavy") {
  const feed = (await readRoleView(t.ctx, role)).plan.bulk.find((feed) => feed.id === id)!;
  const authority = await testAuthority(t.sql, role);
  const admission = await admitWork(authority, {
    feed,
    purpose: "poll",
    at: new Date().toISOString(),
  });
  if ("refused" in admission) throw new Error(admission.refused.reason);
  return { feed, permit: admission.permit, authority };
}

describe("revoking", () => {
  it("an account nobody knows here is refused, and says where the names are", async () => {
    t = await keyed();
    for (const account of ["pt-keyd", "PT_KEYED key", ACCOUNT]) {
      await expect(t.operations.revokeCredentials({ ...WHO, account })).rejects.toThrow(
        /is known here: see instance credentials/,
      );
    }
    expect(await revision()).toBe(1);
    expect(await t.sql`SELECT 1 FROM conditions.provider_credential`).toHaveLength(0);
    // An approved feed goes by it: another process may hold what this one does not see.
    await t.approve(ALFA);
    const { outcome } = await t.operations.revokeCredentials({ ...WHO, account: ACCOUNT });
    expect(outcome).toBe("restricted");
  });
});

describe("credentials entered here", () => {
  it("serve a provider that only a new release brings, with the image and the deployment as they were", async () => {
    t = await testInstance();
    await expect(set(SECRETS)).rejects.toThrow(/no feed of the installed release goes by/);
    const bundle = await t.publisher.publish(testRelease(2, { files: keyedFiles() }));
    const intake = await t.operations.import(bundle, WHO);
    await t.apply({ release: { digest: intake.release!.digest } });

    expect(await standing()).toMatchObject({
      authority: "none",
      accessRequired: false,
      feeds: [...KEYED],
      waiting: [],
      fields: [
        { field: "user", title: "User", purpose: "request", optional: false, held: false },
        { field: "password", setup: { url: "https://example.test/register" } },
      ],
    });
    // No variable of the deployment could ever hold it.
    expect((await standing()).fields.some((field) => "variable" in field)).toBe(false);

    const preview = await t.operations.preview({ feeds: { [ALFA]: {} } });
    expect(preview.feeds[0]!.credentials).toMatchObject({
      reason: "missing",
      names: ["pt-keyed.user", "pt-keyed.password"],
    });
    await t.approve(ALFA);
    expect((await readRoleView(t.ctx, "primary")).plan.unprovided.has(ALFA)).toBe(true);
    expect((await standing()).waiting).toMatchObject([{ id: ALFA, gap: { reason: "missing" } }]);

    const decision = await set(SECRETS);
    expect(decision).toMatchObject({
      outcome: "committed",
      action: "credentials",
      review: { account: ACCOUNT, access: "same", fields: ["password", "user"] },
    });
    // A running process hears of it as of any other change.
    const view = await readRoleView(t.ctx, "primary");
    expect([view.revision.revision, view.plan.unprovided.has(ALFA)]).toEqual([
      decision.revision,
      false,
    ]);
    expect(await held()).toEqual({
      "pt-keyed.user": SECRETS.user,
      "pt-keyed.password": SECRETS.password,
    });
    // Entering them approves nothing and asks for no review.
    expect(await approvalOf(ALFA)).toMatchObject({ epoch: 0, generation: 1 });
  });

  it("are one whole set, of fields the release names", async () => {
    t = await keyed();
    await expect(set({ user: "x" })).rejects.toThrow(/needs its password: a set is replaced whole/);
    await expect(set({ ...SECRETS, extra: "x" })).rejects.toThrow(/has no credential extra/);
    await expect(set({})).rejects.toThrow(InvalidChange);
    await expect(set({ ...SECRETS, PATH: "x" })).rejects.toThrow(
      /malformed: values: it names something there is not/,
    );
    expect(await standing()).toMatchObject({ authority: "none" });
    expect(await revision()).toBe(1);
  });

  it("are never in clear in the database, and nothing says them back", async () => {
    t = await keyed();
    await t.approve(ALFA, BETA);
    await set(SECRETS);
    await set(SECOND, "same");
    const rows = await t.sql<{ name: string }[]>`
      SELECT tablename AS name FROM pg_tables WHERE schemaname = 'conditions'`;
    for (const { name } of rows) {
      const dump = await dumpTable(t.sql, name);
      for (const secret of NEVER_SHOWN) expect(dumpHolds(dump, secret), name).toBe(false);
    }
    const said = JSON.stringify([
      await t.operations.status(),
      await t.operations.accounts(),
      await t.operations.decisions(50),
      await t.operations.export(),
      await t.operations.preview({ feeds: { [ALFA]: { paused: true } } }),
      (await readRoleView(t.ctx, "primary")).report,
    ]);
    for (const secret of NEVER_SHOWN) expect(said).not.toContain(secret);
  });

  it("serve the next piece of work once replaced, and leave the account's feeds as approved", async () => {
    t = await keyed();
    await t.approve(ALFA);
    await set(SECRETS);
    const before = await approvalOf(ALFA);
    const inUse = await held();
    await expect(set(SECOND)).rejects.toThrow(/was entered before: say whether/);
    await set(SECOND, "same");
    // What was handed out stays what it was: one version for all of a poll.
    expect(inUse["pt-keyed.password"]).toBe(SECRETS.password);
    expect((await held())["pt-keyed.password"]).toBe(SECOND.password);
    expect(await approvalOf(ALFA)).toEqual(before);
    expect(await standing()).toMatchObject({ version: 2, identity: 1 });
  });

  it("of another account end the approvals under it, and carry nothing over", async () => {
    t = await keyed();
    await t.approve(ALFA, IRVE);
    await set(SECRETS);
    const before = await approvalOf(ALFA);
    const { installed, configuration, credentials } = await readBasis(t.ctx);
    const read = (given: typeof credentials) =>
      reviewableFeeds(installed!.catalog, {
        instanceId: t.ctx.instanceId,
        configuration,
        held: given,
      }).get(ALFA)!;
    const first = read(credentials);

    const decision = await set(OTHER, "changed");
    expect(decision.result).toMatchObject({ ended: [ALFA] });
    expect(await approvalOf(ALFA)).toMatchObject({ epoch: before.epoch + 1, review: null });
    expect(await approvalOf(IRVE)).toMatchObject({ review: expect.any(String) });
    const changed = read((await readBasis(t.ctx)).credentials);
    // Its validators and cells were the other account's.
    expect(requestDigest(changed.feed)).not.toBe(requestDigest(first.feed));
    expect(changed.fingerprint).not.toBe(first.fingerprint);

    const view = await readRoleView(t.ctx, "primary");
    expect(view.plan.bulk.map(({ id }) => id)).toEqual([IRVE]);
    const review = await t.operations.preview({ feeds: { [ALFA]: {} } });
    expect(review.feeds[0]).toMatchObject({
      actions: ["approve"],
      changes: [{ field: `credentials.accountChanges.${ACCOUNT}`, now: 1 }],
    });
    await t.approve(ALFA);
    expect(await approvalOf(ALFA)).toMatchObject({ review: changed.fingerprint });
  });

  it("do not open for another instance, key, field or place", async () => {
    t = await keyed();
    await set(SECRETS);
    const unreadable = /was not sealed here by this instance's secrets key/;
    await expect(held(ALFA, { ...t.ctx, instanceId: "other.example.org" })).rejects.toThrow(
      unreadable,
    );
    const secretsKey = SecretsKey.parse("ab".repeat(32));
    await expect(held(ALFA, { ...t.ctx, secretsKey })).rejects.toThrow(unreadable);
    expect(
      (await readRoleView({ ...t.ctx, secretsKey }, "primary")).plan.unprovided.get(ALFA),
    ).toMatchObject({ reason: "unreadable" });
    await t.sql`
      UPDATE conditions.provider_credential_value u SET value_ciphertext = p.value_ciphertext,
        value_iv = p.value_iv, value_tag = p.value_tag
        FROM conditions.provider_credential_value p
       WHERE u.field = 'user' AND p.field = 'password'`;
    await expect(held()).rejects.toThrow(/pt-keyed\.user was not sealed here/);
  });

  it("serve no more exposed purpose than the one they were entered for", async () => {
    const tls = { kind: "mtls", cert: `@${ACCOUNT}.user`, key: `@${ACCOUNT}.password` };
    t = await keyed(keyedFiles({ auth: tls }));
    await set(SECRETS);
    expect(await held()).toMatchObject({ "pt-keyed.password": SECRETS.password });
    const bundle = await t.publisher.publish(testRelease(2, { files: keyedFiles() }));
    const { release } = await t.operations.import(bundle, WHO);
    await t.apply({ release: { digest: release!.digest } });
    // The private key of a handshake would now go out as a password.
    await expect(held()).rejects.toThrow(/was entered for another use than the release now has/);
    expect((await standing()).fields[0]).toMatchObject({ purpose: "request", held: true });
    await set(SECRETS, "same");
    expect(await held()).toMatchObject({ "pt-keyed.password": SECRETS.password });
  });
});

describe("the two places credentials may come from", () => {
  /** Ohio's key has a variable in this image; the feed is one of a test's own. */
  const OHIO = { kind: "query-key", param: "key", credential: "@us-oh-ohgo.api_key" };
  const files = () => {
    const given = keyedFiles({ auth: OHIO });
    return {
      ...given,
      "feeds/credentials.jsonc": given["feeds/credentials.jsonc"]!.replace(
        '"credentials":{',
        '"credentials":{"us-oh-ohgo":{"api_key":{"title":"Key"}},',
      ).replace(/"pt-keyed":\{.*?\}\}\},/, ""),
    };
  };
  const ohio = (env: NodeJS.ProcessEnv) => ({ ...t.ctx, env: { ...t.ctx.env, ...env } });

  it.each(["deployment", "entered"])(
    "ends both roles' old work on the first explicit change to %s credentials",
    async (to) => {
      t = await keyed(files());
      const account = "us-oh-ohgo";
      t.ctx.env["US_OH_OHGO_API_KEY"] = "deployed-key-1";
      await t.apply({ feeds: { [ALFA]: {}, [BETA]: { role: "heavy" }, [IRVE]: {} } });
      const first = await admitted(ALFA, "primary");
      const second = await admitted(BETA, "heavy");
      const before = await approvalOf(ALFA);
      expect(await held()).toEqual({ "us-oh-ohgo.api_key": "deployed-key-1" });
      if (to === "entered") delete t.ctx.env["US_OH_OHGO_API_KEY"];
      else t.ctx.env["US_OH_OHGO_API_KEY"] = "deployed-key-2";
      const values = to === "entered" ? { api_key: "entered-key" } : undefined;
      const decision = await set(values, "changed", account);
      expect(decision).toMatchObject({
        review: { account, access: "changed" },
        result: { ended: [ALFA, BETA] },
      });
      expect(await standing(account)).toMatchObject({ version: 1, identity: 2, approved: [] });
      expect(await approvalOf(ALFA)).toMatchObject({ epoch: before.epoch + 1, review: null });
      expect((await approvalOf(IRVE)).review).toBeTruthy();
      for (const { permit } of [first, second]) {
        await expect(assertPermit(t.sql, permit)).rejects.toThrow(WorkSuperseded);
      }
      const preview = await t.operations.preview({ feeds: { [ALFA]: {} } });
      expect(preview.feeds[0]).toMatchObject({
        actions: ["approve"],
        changes: [{ field: "credentials.accountChanges.us-oh-ohgo", now: 1 }],
      });
      await t.release("primary");
      await t.release("heavy");
      expect((await t.approve(ALFA)).outcome).toBe("committed");
      const next = (await readRoleView(t.ctx, "primary")).plan.bulk.find(({ id }) => id === ALFA)!;
      expect(requestDigest(next)).not.toBe(requestDigest(first.feed));
      expect((await approvalOf(ALFA)).review).not.toBe(before.review);
    },
  );

  it("requires a choice for a deployed account even after its variable is removed and preserves same access", async () => {
    t = await keyed(files());
    const account = "us-oh-ohgo";
    t.ctx.env["US_OH_OHGO_API_KEY"] = "deployed-key-1";
    expect(await standing(account)).toMatchObject({ version: 0, accessRequired: true });
    await expect(set(undefined, undefined, account)).rejects.toThrow(/say whether/);
    await t.approve(ALFA);
    const before = await approvalOf(ALFA);
    delete t.ctx.env["US_OH_OHGO_API_KEY"];
    expect(await standing(account)).toMatchObject({
      authority: "none",
      version: 0,
      accessRequired: true,
    });
    await expect(set({ api_key: "new" }, undefined, account)).rejects.toThrow(/say whether/);
    await set({ api_key: "new" }, "same", account);
    expect(await approvalOf(ALFA)).toEqual(before);
    expect(await standing(account)).toMatchObject({ version: 1, identity: 1 });
  });

  it("are the deployment or what was entered, never one behind the other", async () => {
    t = await testInstance({ image: testRelease(1, { files: files() }) });
    const provisioned = ohio({ US_OH_OHGO_API_KEY: "deployed-key-1" });
    expect(await held(ALFA, provisioned)).toEqual({ "us-oh-ohgo.api_key": "deployed-key-1" });
    const refused = credentialSource(t.sql, provisioned);
    Object.assign(t.ctx.env, { US_OH_OHGO_API_KEY: "deployed-key-1" });
    await expect(set({ api_key: "entered-key-1" }, undefined, "us-oh-ohgo")).rejects.toThrow(
      /the deployment provisions us-oh-ohgo itself \(US_OH_OHGO_API_KEY\)/,
    );
    expect(await standing("us-oh-ohgo")).toMatchObject({ authority: "deployment" });
    delete t.ctx.env["US_OH_OHGO_API_KEY"];
    await set({ api_key: "entered-key-1" }, undefined, "us-oh-ohgo");
    expect(await held()).toEqual({ "us-oh-ohgo.api_key": "entered-key-1" });
    // A process whose deployment still has its own sends neither.
    await expect(refused.of(await feedOf(ALFA))).rejects.toThrow(
      /has credentials entered here and others in the deployment's environment/,
    );
  });

  it("do not fall through: a file that cannot be read, or two at once, is no missing value", async () => {
    t = await testInstance({ image: testRelease(1, { files: files() }) });
    for (const env of [
      { US_OH_OHGO_API_KEY_FILE: "/nowhere/key" },
      { US_OH_OHGO_API_KEY: "a", US_OH_OHGO_API_KEY_FILE: "/nowhere/key" },
    ]) {
      const failure = held(ALFA, ohio(env));
      await expect(failure).rejects.toMatchObject({ gap: { reason: "deployment" } });
      await expect(failure).rejects.not.toThrow(/nowhere/);
    }
  });

  it("read no variable a release or a definition would name", async () => {
    t = await keyed();
    await expect(
      held(ALFA, ohio({ PT_KEYED_USER: "x", PT_KEYED_PASSWORD: "y", DATABASE_URL: "z" })),
    ).rejects.toMatchObject({ gap: { reason: "missing" } });
  });
});

describe("a revocation", () => {
  it("is in force at once, with no release to read and no process asked, and outlives the same values", async () => {
    t = await keyed();
    await t.approve(ALFA, IRVE);
    await set(SECRETS);
    const before = await approvalOf(ALFA);
    await t.sql`UPDATE conditions.importer_release SET attestation_tag = ${Buffer.alloc(16)}`;
    const broken = { ...t.ctx, image: { ...t.ctx.image, digest: "0".repeat(64) } };
    expect((await readBasis(broken)).installed).toBeUndefined();

    const decision = await t.operations.revokeCredentials({ ...WHO, account: ACCOUNT });
    expect(decision).toMatchObject({ outcome: "restricted", result: { stopped: [ALFA] } });
    // Work under way was admitted under a generation that is over; the review stands.
    expect(await approvalOf(ALFA)).toMatchObject({
      generation: before.generation + 1,
      epoch: before.epoch,
      review: before.review,
    });
    expect((await approvalOf(IRVE)).generation).toBe(1);
    const [left] = await t.sql`SELECT count(*)::int AS n FROM conditions.provider_credential_value`;
    expect(left).toEqual({ n: 0 });
    await expect(held()).rejects.toMatchObject({ gap: { reason: "revoked" } });

    await expect(set(SECRETS, "same")).rejects.toThrow(/that were revoked/);
    await set(SECOND, "same");
    expect((await held())["pt-keyed.password"]).toBe(SECOND.password);
  });

  it("holds for what a deployment provisions, until it provisions something else", async () => {
    const auth = { kind: "query-key", param: "key", credential: "@us-oh-ohgo.api_key" };
    const given = keyedFiles({ auth });
    t = await testInstance({
      image: testRelease(1, {
        files: {
          ...given,
          "feeds/credentials.jsonc": JSON.stringify({
            $schema: "./schema/credentials.schema.json",
            credentials: {
              "us-oh-ohgo": { api_key: { title: "Key" } },
              [LOGIN]: { client_id: { title: "Client", default: "public-client" } },
            },
          }),
        },
      }),
    });
    const ctx = (key: string) => ({ ...t.ctx, env: { ...t.ctx.env, US_OH_OHGO_API_KEY: key } });
    Object.assign(t.ctx.env, { US_OH_OHGO_API_KEY: "deployed-key-1" });
    await t.operations.revokeCredentials({ ...WHO, account: "us-oh-ohgo" });
    await expect(held()).rejects.toMatchObject({ gap: { reason: "revoked" } });
    expect(await held(ALFA, ctx("deployed-key-2"))).toEqual({
      "us-oh-ohgo.api_key": "deployed-key-2",
    });
    // A process that never saw the revoked value cannot tell a new one from it: the operator says so.
    await t.sql`UPDATE conditions.provider_credential SET revoked_digest = NULL`;
    await expect(held(ALFA, ctx("deployed-key-2"))).rejects.toMatchObject({
      gap: { reason: "revoked" },
    });
    await set(undefined, "same", "us-oh-ohgo");
    expect(await held(ALFA, ctx("deployed-key-2"))).toEqual({
      "us-oh-ohgo.api_key": "deployed-key-2",
    });
  });
});

describe("an account that somebody else changed since it was seen", () => {
  const THIRD = { user: "third@example.test", password: "password-third" };

  it("keeps the approvals of its new identity from being given to the old one's values", async () => {
    t = await keyed();
    await t.approve(ALFA);
    await set(SECRETS);
    // One administrator opens the account; another one switches it and approves its feeds under that.
    const { version, identity } = await standing();
    await set(SECOND, "changed");
    await t.approve(ALFA);
    const approved = await approvalOf(ALFA);
    const before = await revision();
    const stale = t.operations.setCredentials({
      ...WHO,
      account: ACCOUNT,
      values: THIRD,
      access: "same",
      seen: { version, identity },
    });
    await expect(stale).rejects.toThrow(StaleRevisionError);
    await expect(stale).rejects.toThrow(/were changed meanwhile: look at them again/);
    expect([await revision(), await held()]).toEqual([
      before,
      { "pt-keyed.user": SECOND.user, "pt-keyed.password": SECOND.password },
    ]);
    expect(await approvalOf(ALFA)).toEqual(approved);

    // As it is now, the same is taken, and says whose feeds it concerns.
    const now = await standing();
    expect(now).toMatchObject({ version: 2, identity: 2, selected: [ALFA], approved: [ALFA] });
    const { review } = await t.operations.setCredentials({
      ...WHO,
      account: ACCOUNT,
      values: THIRD,
      access: "same",
      seen: { version: now.version, identity: now.identity },
    });
    expect(review).toMatchObject({ account: ACCOUNT, access: "same" });
  });

  it("is revoked all the same: that only takes away", async () => {
    t = await keyed();
    await set(SECRETS);
    await set(SECOND, "changed");
    const { result } = await t.operations.revokeCredentials({ ...WHO, account: ACCOUNT });
    expect(result).toMatchObject({ version: 3 });
    expect(await standing()).toMatchObject({ authority: "none", version: 3, identity: 2 });
  });
});

describe("a login", () => {
  const TOKENS = { access: "access-token-1f", refresh: "refresh-token-2e" };
  /** The provider's token endpoint, and what it was asked. */
  const provider = (answer: () => Response) => {
    const asked: URLSearchParams[] = [];
    Object.assign(t.ctx, {
      fetch: (async (input, init) => {
        expect(String(input)).toBe(TOKEN_URL);
        asked.push(new URLSearchParams(String(init?.body)));
        return answer();
      }) as typeof fetch,
    });
    return asked;
  };
  /** `fetch` behind the egress guard, which knows when a token leaves. */
  const guarded = (fetch: typeof globalThis.fetch) =>
    guardedFetch(fetch, { maxBytes: 10_000, timeoutMs: 20_000, maxRedirects: 0 }, {}, async () => [
      { address: "93.184.216.34", family: 4 },
    ]);
  const granted = () =>
    Response.json({
      access_token: TOKENS.access,
      refresh_token: TOKENS.refresh,
      expires_in: 3600,
    });

  // A group with a non-defaulted field is an account even when the client has a default.
  const clients = (account: string, fallback: boolean) => {
    const files = keyedFiles();
    const path = "feeds/credentials.jsonc";
    const declarations = JSON.parse(files[path]!);
    declarations.credentials[LOGIN] = {
      client_id: { title: "Client", ...(fallback ? { default: "fallback" } : {}) },
      extra: { title: "Optional", optional: true },
    };
    files[path] = JSON.stringify(declarations);
    return Object.fromEntries(
      Object.entries(files).map(([path, text]) => [path, text.replaceAll(LOGIN, account)]),
    );
  };

  it.each([false, true])(
    "uses the managed client for login, exchange and refresh (default %s)",
    async (fallback) => {
      t = await keyed(clients(LOGIN, fallback));
      await set({ client_id: "managed-client" }, undefined, LOGIN);
      const asked = provider(granted);
      const { url, login } = await t.operations.beginLogin(LOGIN);
      expect(new URL(url).searchParams.get("client_id")).toBe("managed-client");
      await t.operations.completeLogin({
        ...WHO,
        account: LOGIN,
        login,
        answer: "code",
        access: "same",
      });
      await t.sql`UPDATE conditions.oauth_grant SET access_expires_at = now()`;
      const request = feedGrantRequest(
        await feedOf(LOGGED_IN),
        guarded(t.ctx.fetch!),
        await held(LOGGED_IN),
      )!;
      await createOAuthGrants(t.sql, t.ctx.secretsKey).accessToken(request);
      expect(asked.map((body) => [body.get("grant_type"), body.get("client_id")])).toEqual([
        ["authorization_code", "managed-client"],
        ["refresh_token", "managed-client"],
      ]);
    },
  );

  it("refuses a missing, conflicting or revoked client before login and import", async () => {
    const account = "tw-tdx";
    t = await keyed(clients(account, false));
    const asked = provider(granted);
    const refuses = async (why: RegExp) => {
      await expect(t.operations.beginLogin(account)).rejects.toThrow(why);
      await expect(
        t.operations.importGrant({ ...WHO, account, refreshToken: "test", access: "same" }),
      ).rejects.toThrow(why);
      await expect(held(LOGGED_IN)).rejects.toThrow(why);
      expect(asked).toHaveLength(0);
    };
    await refuses(/missing credential/);
    await set({ client_id: "managed-client" }, undefined, account);
    t.ctx.env["TW_TDX_CLIENT_ID"] = "deployed-client";
    await refuses(/entered here and others/);
    delete t.ctx.env["TW_TDX_CLIENT_ID"];
    await t.operations.revokeCredentials({ ...WHO, account });
    await refuses(/revoked/);
  });

  it("uses a deployment override of a public client consistently", async () => {
    const files = Object.fromEntries(
      Object.entries(keyedFiles()).map(([path, text]) => [
        path,
        text.replaceAll(LOGIN, "eumetsat"),
      ]),
    );
    t = await keyed(files);
    t.ctx.env["EUMETSAT_CLIENT_ID"] = "public-override";
    const asked = provider(granted);
    const { url, login } = await t.operations.beginLogin("eumetsat");
    expect(new URL(url).searchParams.get("client_id")).toBe("public-override");
    await t.operations.completeLogin({ ...WHO, account: "eumetsat", login, answer: "code" });
    const request = feedGrantRequest(await feedOf(LOGGED_IN), t.ctx.fetch!, await held(LOGGED_IN))!;
    expect(request.clientId).toBe("public-override");
    expect(asked[0]?.get("client_id")).toBe(request.clientId);
    t.ctx.env["EUMETSAT_CLIENT_ID_FILE"] = "/nowhere/client";
    await expect(t.operations.beginLogin("eumetsat")).rejects.toThrow(/both set/);
    await expect(held(LOGGED_IN)).rejects.toMatchObject({ gap: { reason: "deployment" } });
  });

  async function refreshing(role: "primary" | "heavy") {
    t = await keyed();
    provider(granted);
    await t.operations.importGrant({ ...WHO, account: LOGIN, refreshToken: "original" });
    await t.apply({ feeds: { [LOGGED_IN]: { role }, [IRVE]: {} } });
    await t.sql`UPDATE conditions.oauth_grant SET access_expires_at = now()`;
    const { feed, permit } = await admitted(LOGGED_IN, role);
    let sent!: () => void;
    let finish!: () => void;
    const started = new Promise<void>((resolve) => {
      sent = resolve;
    });
    const response = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const fetch = async () => {
      sent();
      await response;
      return Response.json({ access_token: "late", refresh_token: "old-rotation" });
    };
    const request = feedGrantRequest(feed, guarded(fetch), await held(LOGGED_IN))!;
    const grants = createOAuthGrants(t.sql, t.ctx.secretsKey, Date.now, permit);
    const result = grants.accessToken(request).catch((err: unknown) => err);
    await Promise.race([
      started,
      result.then((early) => {
        throw early;
      }),
    ]);
    return { result, finish };
  }

  it.each(["primary", "heavy"] as const)(
    "a slow %s refresh does not block account changes or an unrelated denial",
    async (role) => {
      const slow = await refreshing(role);
      try {
        // The provider is still waiting. Even the grant row must be available to a decision.
        await t.sql`SELECT 1 FROM conditions.oauth_grant FOR UPDATE NOWAIT`;
        const changed = await set(undefined, "changed", LOGIN);
        expect(changed.result).toMatchObject({ ended: [LOGGED_IN] });
        expect(
          (await t.operations.deny({ ...WHO, ids: [IRVE], uses: ["display"] })).denied,
        ).toEqual([IRVE]);
      } finally {
        slow.finish();
        await slow.result;
      }
      expect(await slow.result).toBeInstanceOf(Error);
      expect(await t.sql`SELECT 1 FROM conditions.oauth_grant`).toHaveLength(0);
    },
  );

  it("keeps the login of a poll that is denied while the provider answers, and sends no more", async () => {
    t = await keyed();
    provider(granted);
    await t.operations.importGrant({ ...WHO, account: LOGIN, refreshToken: "original" });
    await t.approve(LOGGED_IN);
    await t.sql`UPDATE conditions.oauth_grant SET access_expires_at = now()`;
    const feed = (await readRoleView(t.ctx, "primary")).plan.bulk.find((f) => f.id === LOGGED_IN)!;
    const sent: string[] = [];
    const result = await runSource(feed, {
      sql: t.sql,
      authority: await testAuthority(t.sql),
      now: () => new Date().toISOString(),
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      credentialSource: credentialSource(t.sql, t.ctx),
      grantSession: (permit) => createOAuthGrants(t.sql, t.ctx.secretsKey, Date.now, permit),
      fetch: async (input) => {
        sent.push(String(input instanceof Request ? input.url : input));
        await t.operations.deny({ ...WHO, ids: [LOGGED_IN], uses: ["display"] });
        return Response.json({ access_token: "late", refresh_token: "old-rotation" });
      },
    });
    expect(sent).toEqual([TOKEN_URL]);
    expect(result).toMatchObject({ superseded: true });
    expect(await t.sql`SELECT refresh_started_at, rejected_at FROM conditions.oauth_grant`).toEqual(
      [{ refresh_started_at: null, rejected_at: null }],
    );
    expect(await pgOAuthGrantStore(t.sql, t.ctx.secretsKey).read(LOGIN)).toMatchObject({
      refreshToken: "old-rotation",
    });
  });

  it.each(["denied", "paused by the publisher"])(
    "stays usable where the poll is %s before its token is sent",
    async (how) => {
      t = await keyed();
      provider(granted);
      await t.operations.importGrant({ ...WHO, account: LOGIN, refreshToken: "original" });
      await t.approve(LOGGED_IN);
      await t.sql`UPDATE conditions.oauth_grant SET access_expires_at = now()`;
      const feed = (await readRoleView(t.ctx, "primary")).plan.bulk.find(
        (f) => f.id === LOGGED_IN,
      )!;
      const sent: string[] = [];
      const deps = {
        sql: t.sql,
        authority: await testAuthority(t.sql),
        now: () => new Date().toISOString(),
        credentialSource: credentialSource(t.sql, t.ctx),
        grantSession: (permit: WorkPermit) =>
          createOAuthGrants(t.sql, t.ctx.secretsKey, Date.now, permit),
        fetch: (async (input) => {
          sent.push(String(input));
          return Response.json({});
        }) as typeof fetch,
      };
      await runSource(feed, {
        ...deps,
        // Admitted, and not yet asked for its request.
        async lookup() {
          if (how === "denied") {
            await t.operations.deny({ ...WHO, ids: [LOGGED_IN], uses: ["display"] });
          } else {
            await t.sql`
              INSERT INTO conditions.provider_account (key, opened_at, not_before)
              VALUES (${`host ${new URL(TOKEN_URL).host}`}, now(), now() + interval '1 hour')`;
          }
          return [{ address: "93.184.216.34", family: 4 }];
        },
      });
      expect(sent).toEqual([]);
      const [row] = await t.sql`
        SELECT refresh_started_at, rejected_at, last_error FROM conditions.oauth_grant`;
      expect(row).toEqual({ refresh_started_at: null, rejected_at: null, last_error: null });
      await expect(held(LOGGED_IN)).resolves.toBeDefined();
    },
  );

  it("keeps a rotation that comes after the loss of the poll's lease", async () => {
    const slow = await refreshing("heavy");
    await t.release("heavy");
    slow.finish();
    expect(await slow.result).toBe("late");
    expect(await pgOAuthGrantStore(t.sql, t.ctx.secretsKey).read(LOGIN)).toMatchObject({
      accessToken: "late",
      refreshToken: "old-rotation",
    });
    await expect(held(LOGGED_IN)).resolves.toBeDefined();
  });

  it("asks for a new login where the answer to a refresh never came", async () => {
    const slow = await refreshing("heavy");
    try {
      await t.sql`UPDATE conditions.oauth_grant SET refresh_started_at = now() - interval '1 day'`;
      expect((await standing(LOGIN)).login).toMatchObject({
        state: "refused",
        error: expect.stringMatching(/refresh/),
      });
      await expect(held(LOGGED_IN)).rejects.toThrow(/log in again/);
    } finally {
      slow.finish();
      await slow.result;
    }
  });

  it("keeps a replacement login when the revoked grant's refresh returns late", async () => {
    const slow = await refreshing("primary");
    try {
      await t.sql`SELECT 1 FROM conditions.oauth_grant FOR UPDATE NOWAIT`;
      await t.operations.revokeCredentials({ ...WHO, account: LOGIN });
      provider(() => Response.json({ access_token: "current", refresh_token: "replacement" }));
      await t.operations.importGrant({
        ...WHO,
        account: LOGIN,
        refreshToken: "new",
        access: "same",
      });
    } finally {
      slow.finish();
      await slow.result;
    }
    expect(await slow.result).toBeInstanceOf(Error);
    expect(await pgOAuthGrantStore(t.sql, t.ctx.secretsKey).read(LOGIN)).toMatchObject({
      accessToken: "current",
      refreshToken: "replacement",
    });
  });

  it("is begun without a trace, ended by what the provider showed, and told without a token", async () => {
    t = await keyed();
    await t.approve(LOGGED_IN);
    await expect(held(LOGGED_IN)).rejects.toMatchObject({ gap: { reason: "login" } });
    expect(await standing(LOGIN)).toMatchObject({ login: { state: "none" } });

    const { url, login, expiresAt } = await t.operations.beginLogin(LOGIN);
    const state = new URL(url).searchParams.get("state");
    expect(new URL(url).searchParams.get("client_id")).toBe("public-client");
    expect(Date.parse(expiresAt)).toBeGreaterThan(Date.now());
    expect(await revision()).toBe(2);
    const asked = provider(granted);
    const finish = (answer: string, handle = login) =>
      t.operations.completeLogin({ ...WHO, account: LOGIN, login: handle, answer });
    await expect(finish("code=c&state=somebody-elses")).rejects.toThrow(/belongs to another login/);
    await expect(finish("code", `${login.slice(0, -4)}AAAA`)).rejects.toThrow(/not begun here/);
    expect(asked).toEqual([]);

    const decision = await finish(`https://login.example.test/done?code=the-code&state=${state}`);
    expect(decision).toMatchObject({ outcome: "committed", action: "login" });
    expect(asked[0]!.get("code")).toBe("the-code");
    expect(asked[0]!.get("code_verifier")).toMatch(/^[\w-]{43,}$/);
    expect(login).not.toContain(asked[0]!.get("code_verifier"));
    expect(await held(LOGGED_IN)).toEqual({});
    const said = JSON.stringify([
      decision,
      await t.operations.accounts(),
      await t.operations.decisions(),
      await t.operations.status(),
    ]);
    for (const secret of [...Object.values(TOKENS), "the-code"]) expect(said).not.toContain(secret);
  });

  it("is asked for again once it was refused, lapsed or revoked, without a request", async () => {
    t = await keyed();
    const asked = provider(granted);
    await t.operations.importGrant({ ...WHO, account: LOGIN, refreshToken: "elsewhere" });
    expect(asked[0]!.get("refresh_token")).toBe("elsewhere");
    expect(await held(LOGGED_IN)).toEqual({});
    const reason = async () => {
      await expect(held(LOGGED_IN)).rejects.toMatchObject({ gap: { reason: "login" } });
      return (await readRoleView(t.ctx, "primary")).plan.unprovided.get(LOGGED_IN)?.message;
    };
    await t.sql`UPDATE conditions.oauth_grant SET rejected_at = now(), last_error = 'HTTP 400'`;
    expect(await reason()).toMatch(/is refused by its provider \(HTTP 400\)/);
    await t.sql`UPDATE conditions.oauth_grant SET rejected_at = NULL,
                  refresh_issued_at = now() - interval '31 days'`;
    expect(await reason()).toMatch(/has a login that lapsed/);
    await t.operations.revokeCredentials({ ...WHO, account: LOGIN });
    await expect(held(LOGGED_IN)).rejects.toMatchObject({ gap: { reason: "revoked" } });
    expect((await t.sql`SELECT 1 FROM conditions.oauth_grant`).length).toBe(0);
    expect(asked).toHaveLength(1);
    await t.operations.importGrant({
      ...WHO,
      account: LOGIN,
      refreshToken: "again",
      access: "same",
    });
    expect(await held(LOGGED_IN)).toEqual({});
  });

  it("says that it lapsed while its feed is polled, before anything is decided", async () => {
    t = await keyed();
    provider(granted);
    await t.operations.importGrant({ ...WHO, account: LOGIN, refreshToken: "elsewhere" });
    await t.approve(LOGGED_IN);
    const view = await readRoleView(t.ctx, "primary");
    const said = async () => [
      [...(await readAttention(t.sql, view))],
      (await t.operations.status()).feeds.find(({ id }) => id === LOGGED_IN)?.waiting?.reason,
    ];
    expect(await said()).toEqual([[], undefined]);
    const before = await revision();
    await t.sql`UPDATE conditions.oauth_grant SET rejected_at = now(), last_error = 'HTTP 400'`;
    expect(await said()).toEqual([[[LOGGED_IN, "credentials"]], "login"]);
    expect(await revision()).toBe(before);
    await t.sql`UPDATE conditions.oauth_grant SET rejected_at = NULL, last_error = NULL`;
    expect(await said()).toEqual([[], undefined]);
    // One that a process finds lapsed at its start is not polled, and waits for the same.
    await t.sql`UPDATE conditions.oauth_grant SET rejected_at = now()`;
    expect([...(await readRoleView(t.ctx, "primary")).attention]).toEqual([
      [LOGGED_IN, "credentials"],
    ]);
  });

  it("is ended for the account it was begun for alone, before the provider is asked", async () => {
    t = await keyed();
    await t.approve(LOGGED_IN);
    const asked = provider(granted);
    const { login, url } = await t.operations.beginLogin(LOGIN);
    const answer = `code=c&state=${new URL(url).searchParams.get("state")}`;
    const before = await revision();
    await expect(
      t.operations.completeLogin({ ...WHO, account: ACCOUNT, login, answer }),
    ).rejects.toThrow(/begun for another account than pt-keyed/);
    expect([asked, await revision()]).toEqual([[], before]);
    // And for the account as it was seen: another login meanwhile spends no code.
    const seen = { version: 0, identity: 0 };
    await t.operations.importGrant({ ...WHO, account: LOGIN, refreshToken: "elsewhere", seen });
    await expect(
      t.operations.completeLogin({ ...WHO, account: LOGIN, login, answer, access: "same", seen }),
    ).rejects.toThrow(/were changed meanwhile/);
    expect(asked).toHaveLength(1);
  });

  it("the provider refuses changes nothing, and its answer is not repeated", async () => {
    t = await keyed();
    provider(() => Response.json({ error: "invalid_grant", hint: "leaky-hint" }, { status: 400 }));
    const before = await revision();
    const failure = t.operations.importGrant({ ...WHO, account: LOGIN, refreshToken: "stale-one" });
    await expect(failure).rejects.toThrow(/the provider refused it \(HTTP 400 invalid_grant\)/);
    await expect(failure).rejects.not.toThrow(/stale-one|leaky-hint/);
    expect([await revision(), (await standing(LOGIN)).login?.state]).toEqual([before, "none"]);
  });
});
