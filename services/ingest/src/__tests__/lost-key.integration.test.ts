import { SecretsKey, verifySecretsKeyCheck } from "@openconditions/core/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readApprovals } from "../acquisition/stored.js";
import { credentialSource } from "../credentials/source.js";
import { readBasis } from "../instance/basis.js";
import { InstanceOperations } from "../instance/operations.js";
import { settleInstance } from "../instance/settle.js";
import { runSetup } from "../ops/instance-setup.js";
import { checkIngestSecrets } from "../secrets-boot.js";
import { IRVE, type TestInstance, testInstance, testRelease, WHO } from "./helpers/instance.js";
import { ACCOUNT, keyedFiles, LOGIN } from "./helpers/keyed.js";

/**
 * docs/identity.md, "If the key is lost or compromised": one command gives the
 * instance the key its deployment has now, and the instance goes on from there.
 */

const NEW_KEY = SecretsKey.parse("ab".repeat(32));
const SECRETS = { user: "someone@example.test", password: "password-51a9" };
/** Ohio's key has a variable in this image, so the deployment can provision it. */
const DEPLOYED = "us-oh-ohgo";
const [ENTERED_FEED, DEPLOYED_FEED] = ["pt-alfa-fuel", "pt-zeta-fuel"];

/** Two feeds by an entered account, two by a deployment's and two behind a login. */
function files(): Record<string, string> {
  const given = keyedFiles();
  const catalogue = JSON.parse(given["feeds/fuel/pt.jsonc"]!);
  const auth = { kind: "query-key", param: "key", credential: `@${DEPLOYED}.api_key` };
  for (const operator of ["zeta", "eta"]) {
    const copy = JSON.parse(JSON.stringify(catalogue.feeds[1]).replaceAll("beta", operator));
    catalogue.feeds.push({ ...copy, auth });
  }
  const credentials = JSON.parse(given["feeds/credentials.jsonc"]!);
  credentials.credentials[DEPLOYED] = { api_key: { title: "Key" } };
  return {
    "feeds/fuel/pt.jsonc": JSON.stringify(catalogue),
    "feeds/credentials.jsonc": JSON.stringify(credentials),
  };
}

let t: TestInstance;
beforeEach(async () => {
  t = await testInstance({ image: testRelease(1, { files: files() }) });
}, 60_000);
afterEach(() => t.close());

/** The instance under the key its deployment has now. */
const rekeyed = () => {
  const ctx = { ...t.ctx, secretsKey: NEW_KEY };
  return { ctx, operations: new InstanceOperations(ctx) };
};
const publish = async (sequence = 2) => {
  const release = testRelease(sequence, { files: files() });
  await t.operations.import(await t.publisher.publish(release), WHO);
  expect((await t.apply({ release: { digest: release.digest } })).outcome).toBe("committed");
  return release;
};
const valuesOf = async (ctx: TestInstance["ctx"], id: string) => {
  const feed = (await readBasis(ctx)).installed!.catalog.feeds.find((f) => f.id === id)!;
  return credentialSource(ctx.sql, ctx).of(feed);
};
const rekey = (operations: InstanceOperations) =>
  operations.replaceKey({ ...WHO, discardSealed: true });

describe("an instance whose secrets key was lost", () => {
  it("goes on with a published release, its approvals and its revocations under a new key", async () => {
    const release = await publish();
    t.ctx.env["US_OH_OHGO_API_KEY"] = "leaked-key";
    await t.approve(IRVE, ENTERED_FEED, DEPLOYED_FEED);
    await t.operations.setCredentials({ ...WHO, account: ACCOUNT, values: SECRETS });
    await t.operations.revokeCredentials({ ...WHO, account: DEPLOYED });
    await t.sql`
      INSERT INTO conditions.oauth_grant (grant_key, refresh_token_ciphertext, refresh_token_iv,
        refresh_token_tag, refresh_issued_at, updated_at)
      VALUES (${LOGIN}, '\\x01', ${Buffer.alloc(12)}, ${Buffer.alloc(16)}, now(), now())`;
    const before = await readApprovals(t.sql);

    const { ctx, operations } = rekeyed();
    const out: string[] = [];
    const exit = await runSetup(
      {
        args: ["rekey"],
        options: { "discard-sealed": true },
        env: {},
        operations,
        who: () => WHO,
        say: (_, lines) => out.push(...lines()),
        decided: () => 0,
        misused: (message) => {
          throw new Error(message);
        },
      },
      t.db.url,
    );
    expect(exit).toBe(0);
    const said = out.join("\n");
    expect(said).toContain(`instance credentials set ${ACCOUNT} --access same`);
    expect(said).toContain(`instance login ${LOGIN} --access same`);
    expect(said).not.toContain(DEPLOYED);

    // What the services check at their start, and the primary's own.
    await checkIngestSecrets(t.sql, NEW_KEY);
    await settleInstance(ctx);
    const status = await operations.status();
    expect(status.unreadable).toBeUndefined();
    expect(status.release).toMatchObject({ digest: release.digest, origin: "publisher" });
    const after = await readApprovals(t.sql);
    for (const id of [IRVE, ENTERED_FEED, DEPLOYED_FEED]) {
      expect(after.get(id)?.review).toBe(before.get(id)?.review);
    }

    await expect(valuesOf(ctx, DEPLOYED_FEED)).rejects.toMatchObject({
      gap: { reason: "revoked" },
    });
    await expect(valuesOf(ctx, ENTERED_FEED)).rejects.toMatchObject({ gap: { reason: "missing" } });
    await operations.setCredentials({ ...WHO, account: ACCOUNT, values: SECRETS, access: "same" });
    expect(await valuesOf(ctx, ENTERED_FEED)).toMatchObject({
      [`${ACCOUNT}.password`]: SECRETS.password,
    });
    // The operator can say that the deployment holds a new one.
    await operations.setCredentials({ ...WHO, account: DEPLOYED, access: "same" });
    expect(await valuesOf(ctx, DEPLOYED_FEED)).toEqual({ "us-oh-ohgo.api_key": "leaked-key" });
  });

  it("drops what is sealed only when told to, with nothing running and another key at hand", async () => {
    await t.operations.setCredentials({ ...WHO, account: ACCOUNT, values: SECRETS });
    const { operations } = rekeyed();
    const held = async () =>
      (await t.sql`SELECT 1 FROM conditions.provider_credential_value`).length;
    await expect(operations.replaceKey({ ...WHO, discardSealed: false })).rejects.toThrow(
      /--discard-sealed/,
    );
    await expect(rekey(t.operations)).rejects.toThrow(/already/);
    await t.hold("primary");
    await expect(rekey(operations)).rejects.toThrow(/stop/);
    expect(await held()).toBe(2);
    await expect(verifySecretsKeyCheck(t.sql, NEW_KEY)).rejects.toThrow();
    await t.release("primary");
    expect((await rekey(operations)).outcome).toBe("committed");
    expect(await held()).toBe(0);
    expect(await verifySecretsKeyCheck(t.sql, NEW_KEY)).toBe("match");
  });

  it("says that a release nobody vouches for any more has to be imported again", async () => {
    const release = await publish();
    await t.sql`DELETE FROM conditions.importer_trust`;
    const { ctx, operations } = rekeyed();
    const decision = await rekey(operations);
    expect(decision.result).toMatchObject({ unreadable: expect.stringMatching(/import/) });
    expect(await operations.repair(WHO)).toMatchObject({
      outcome: "committed",
      result: { resealed: false, unreadable: expect.stringMatching(/import/) },
    });
    const bundle = await t.publisher.publish(release);
    await operations.import(bundle, WHO);
    expect((await readBasis(ctx)).installed?.release.digest).toBe(release.digest);
    expect((await operations.repair(WHO)).result).not.toHaveProperty("unreadable");
  });
});

it("repairs the seal of a published release by what its publisher signed", async () => {
  const release = await publish();
  await t.sql`UPDATE conditions.importer_release SET attestation_tag = ${Buffer.alloc(16)}
               WHERE digest = ${release.digest}`;
  expect((await readBasis(t.ctx)).installed).toBeUndefined();
  expect((await t.operations.repair(WHO)).result).toMatchObject({ resealed: true });
  expect((await readBasis(t.ctx)).installed?.release).toMatchObject({
    digest: release.digest,
    voucher: { origin: "publisher" },
  });
  // A row that names another release than its publisher signed stays unbelieved.
  await t.sql`UPDATE conditions.importer_release
                 SET attestation_tag = ${Buffer.alloc(16)}, sequence = 9
               WHERE digest = ${release.digest}`;
  expect((await t.operations.repair(WHO)).result).toMatchObject({
    resealed: false,
    unreadable: expect.any(String),
  });
});
