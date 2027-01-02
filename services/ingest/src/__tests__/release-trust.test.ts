import { chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { refresh } from "../../tools/sign-release.js";
import { type Bundle, decodeBundle, encodeBundle } from "../releases/bundle.js";
import { readTrustRoot, TRUST_ROOT, UntrustedRelease, verifyTrust } from "../releases/trust.js";
import { memoryRelease, servedBy, TestPublisher } from "./helpers/releases.js";

const DAY = 86_400_000;
const reader = (code: string) => ({
  family: "charging/irve",
  code: Buffer.from(code),
  slots: servedBy("charging/irve"),
});
const release = (sequence: number, code = `reader ${sequence}`) =>
  memoryRelease(sequence, { readers: [reader(code)] });
const withdrawal = (digest: string) => ({
  digest,
  reason: "reads prices wrong",
  at: "2027-01-01T00:00:00Z",
});
const decode = (bytes: Buffer) => decodeBundle(Readable.from([bytes]));

describe("what a publisher's bundle proves", () => {
  const publisher = new TestPublisher();

  it("names the publisher, the releases that stand and what was withdrawn", async () => {
    const first = await publisher.publish(release(1));
    const second = await publisher.publish(release(2), { previous: first });
    const decision = await verifyTrust(publisher.trustRoot, [], second);
    expect(decision.publisher).toBe("Test importers");
    expect([...decision.releases.keys()]).toEqual([1, 2]);
    expect(decision.releases.get(2)?.digest).toBe(release(2).digest);
    expect(decision.withdrawn).toEqual([]);
    // The bundle carries the content of the release it was made for, and no other's.
    expect([...second.content.values()]).toEqual([Buffer.from("reader 2")]);
  });

  it("is believed only from the deployment's own root", async () => {
    const bundle = await publisher.publish(release(1));
    const stranger = new TestPublisher();
    await expect(verifyTrust(stranger.trustRoot, [], bundle)).rejects.toThrow(UntrustedRelease);
    // Nor does a stranger's root in the bundle change that.
    const planted: Bundle = {
      ...bundle,
      metadata: new Map([...bundle.metadata, ["2.root.json", stranger.trustRoot]]),
    };
    await expect(verifyTrust(publisher.trustRoot, [], planted)).rejects.toThrow(UntrustedRelease);
  });

  it("is refused when it was altered, expired or is older than what is known", async () => {
    const first = await publisher.publish(release(1));
    const second = await publisher.publish(release(2), { previous: first });
    const known = (await verifyTrust(publisher.trustRoot, [], second)).metadata;
    await expect(verifyTrust(publisher.trustRoot, known, first)).rejects.toThrow(UntrustedRelease);
    await expect(verifyTrust(publisher.trustRoot, known, second)).resolves.toBeDefined();

    const altered = (name: string): Bundle => {
      const text = second.metadata.get(name)?.toString("utf8") ?? "";
      const forged = Buffer.from(text.replace(/"version":(\d+)/, '"version":9$1'));
      return { ...second, metadata: new Map([...second.metadata, [name, forged]]) };
    };
    for (const name of ["timestamp.json", "snapshot.json", "targets.json"]) {
      await expect(verifyTrust(publisher.trustRoot, [], altered(name))).rejects.toThrow(
        UntrustedRelease,
      );
    }
    const old = await publisher.publish(release(1), { now: new Date(Date.now() - 90 * DAY) });
    await expect(verifyTrust(publisher.trustRoot, [], old)).rejects.toThrow(/expired/);
    // The timestamp key alone makes it current again.
    const renewed = refresh(old, publisher.timestamp, new Date());
    await expect(verifyTrust(publisher.trustRoot, [], renewed)).resolves.toBeDefined();
  });

  it("cannot leave out what was withdrawn, nor offer it again", async () => {
    const first = await publisher.publish(release(1));
    const taken = await publisher.publish(undefined, {
      previous: first,
      withdraw: [withdrawal(release(1).digest)],
    });
    const decision = await verifyTrust(publisher.trustRoot, [], taken);
    expect(decision.withdrawn).toEqual([withdrawal(release(1).digest)]);
    expect(decision.releases.size).toBe(0);
    const silent = { ...taken, targets: new Map() };
    await expect(verifyTrust(publisher.trustRoot, [], silent)).rejects.toThrow(
      "does not say what was withdrawn",
    );
    const old = first.targets.get("withdrawals.json") as Buffer;
    const swapped = { ...taken, targets: new Map([["withdrawals.json", old]]) };
    await expect(verifyTrust(publisher.trustRoot, [], swapped)).rejects.toThrow(UntrustedRelease);
  });

  it("follows a key rotation the old root signed, and no longer believes the old key", async () => {
    const rotating = new TestPublisher();
    const first = await rotating.publish(release(1));
    const known = (await verifyTrust(rotating.trustRoot, [], first)).metadata;
    const retired = rotating.rotate();
    const second = await rotating.publish(release(2), { previous: first });
    const decision = await verifyTrust(rotating.trustRoot, known, second);
    expect(decision.metadata.find(({ name }) => name === "root")?.version).toBe(2);
    // Whoever still has the retired key can no longer publish with it.
    const forged = await rotating.publish(release(3), { previous: second, releaseKey: retired });
    await expect(verifyTrust(rotating.trustRoot, known, forged)).rejects.toThrow(UntrustedRelease);
    // Nor can a bundle hide that there is a newer root.
    const hiding = { ...first, metadata: new Map(first.metadata) };
    await expect(verifyTrust(rotating.trustRoot, decision.metadata, hiding)).rejects.toThrow(
      UntrustedRelease,
    );
    // One root key of two is no ceremony.
    const lone = new TestPublisher();
    const before = await lone.publish(release(1));
    lone.rotate(lone.root.slice(0, 1));
    const weak = await lone.publish(release(2), { previous: before });
    await expect(verifyTrust(lone.trustRoot, [], weak)).rejects.toThrow(UntrustedRelease);
  });

  it("leaves what a thief of both keys published behind, once a new root replaces them", async () => {
    const robbed = new TestPublisher();
    const last = await robbed.publish(release(1));
    let forged = last;
    for (const sequence of [2, 3, 4]) {
      forged = await robbed.publish(release(sequence, "forged"), { previous: forged });
    }
    const known = (await verifyTrust(robbed.trustRoot, [], forged)).metadata;
    robbed.rotate(undefined, true);
    const next = await robbed.publish(release(2), { previous: last });
    const decision = await verifyTrust(robbed.trustRoot, known, next);
    expect(decision.releases.get(2)?.digest).toBe(release(2).digest);
    await expect(verifyTrust(robbed.trustRoot, decision.metadata, forged)).rejects.toThrow(
      UntrustedRelease,
    );
  });

  it("needs another publisher's name once the root keys are stolen as well", async () => {
    const robbed = new TestPublisher();
    for (let version = 2; version <= 4; version++) robbed.rotate();
    const known = (await verifyTrust(robbed.trustRoot, [], await robbed.publish(release(2))))
      .metadata;
    /** The root of the next service image: entirely new keys, whatever number it has. */
    const replaced = async (name: string) => {
      const owner = new TestPublisher(name);
      owner.rotate();
      const bundle = await owner.publish(release(3));
      return verifyTrust(owner.roots[1] as Buffer, known, bundle);
    };
    await expect(replaced(robbed.name)).rejects.toThrow("it knows root 2, and root 4 replaced");
    await expect(replaced("Test importers, 2027")).resolves.toMatchObject({
      publisher: "Test importers, 2027",
    });
  });

  it("is judged by its own publisher's history alone, when a deployment changes publishers", async () => {
    const first = new TestPublisher("First");
    first.rotate();
    first.rotate();
    const known = (await verifyTrust(first.trustRoot, [], await first.publish(release(7))))
      .metadata;
    const second = new TestPublisher("Second");
    const bundle = await second.publish(release(1));
    await expect(verifyTrust(second.trustRoot, known, bundle)).resolves.toMatchObject({
      publisher: "Second",
    });
  });

  it("refuses to publish a sequence twice or a build of no commit", async () => {
    const first = await publisher.publish(release(4));
    await expect(publisher.publish(release(4, "other"), { previous: first })).rejects.toThrow(
      "release 4 is published",
    );
    const { provenance } = release(5).manifest;
    const dirty = memoryRelease(5, {
      readers: [reader("x")],
      over: { provenance: { ...provenance, commit: null } },
    });
    await expect(publisher.publish(dirty, { previous: first })).rejects.toThrow("names no commit");
  });
});

describe("a bundle's file", () => {
  const publisher = new TestPublisher();
  let bytes: Buffer;
  let bundle: Bundle;
  beforeEach(async () => {
    bundle = await publisher.publish(release(1));
    bytes = await encodeBundle(bundle);
  });

  it("holds exactly what was put in, the same bytes each time", async () => {
    expect(await decode(bytes)).toEqual(bundle);
    expect(await encodeBundle(await decode(bytes))).toEqual(bytes);
  });

  it("is refused truncated, continued, or as something else", async () => {
    const plain = gunzipSync(bytes);
    const refused = (file: Buffer) => expect(decode(file)).rejects.toThrow("is no importer bundle");
    await refused(bytes.subarray(0, bytes.length - 20));
    await refused(gzipSync(plain.subarray(0, plain.length - 1)));
    await refused(gzipSync(Buffer.concat([plain, plain.subarray(0, 40)])));
    await refused(gzipSync(Buffer.alloc(0)));
    await refused(Buffer.from("PK\u0003\u0004"));
  });

  it.each([
    ["a path that leaves it", [{ name: "content/../../etc/passwd", bytes: 4 }]],
    ["a hook", [{ name: "install.sh", bytes: 4 }]],
    ["a part that is too large", [{ name: `content/${"a".repeat(64)}`, bytes: 2 ** 30 }]],
    [
      "one part twice",
      [
        { name: "metadata/timestamp.json", bytes: 4 },
        { name: "metadata/timestamp.json", bytes: 4 },
      ],
    ],
    [
      "more than a release may be",
      Array.from({ length: 9 }, (_, i) => ({
        name: `content/${String(i).repeat(64)}`,
        bytes: 64 * 1024 * 1024,
      })),
    ],
  ])("is refused before it allocates anything for %s", async (_what, entries) => {
    const header = Buffer.from(
      JSON.stringify({ format: "openconditions-importer-bundle/1", entries }),
    );
    const frame = Buffer.alloc(5);
    frame.writeUInt32BE(header.length);
    frame.writeUInt8(1, 4);
    await expect(decode(gzipSync(Buffer.concat([frame, header])))).rejects.toThrow(
      "is no importer bundle",
    );
  });
});

describe("the deployment's trust root", () => {
  const publisher = new TestPublisher();
  let directory: string;
  let path: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "oc-trust-"));
    path = join(directory, "root.json");
    await writeFile(path, publisher.trustRoot);
  });
  afterEach(() => rm(directory, { recursive: true, force: true }));

  it("made for tests is refused by a production build, and wherever nothing says it is none", async () => {
    await chmod(path, 0o400);
    for (const mode of ["production", "", "staging"]) {
      await expect(readTrustRoot({ [TRUST_ROOT]: path, NODE_ENV: mode })).rejects.toThrow(
        "a production build refuses",
      );
    }
    expect(await readTrustRoot({ [TRUST_ROOT]: path, NODE_ENV: "test" })).toEqual(
      publisher.trustRoot,
    );
    const bundle = await publisher.publish(release(1));
    await expect(
      verifyTrust(publisher.trustRoot, [], bundle, { NODE_ENV: "production" }),
    ).rejects.toThrow("a production build refuses");
  });

  it("is absent where nobody set one, and never a link or a file the service could change", async () => {
    expect(await readTrustRoot({ NODE_ENV: "production" })).toBeUndefined();
    const link = join(directory, "link.json");
    await symlink(path, link);
    await expect(readTrustRoot({ [TRUST_ROOT]: link, NODE_ENV: "test" })).rejects.toThrow();
    const real = publisher.trustRoot
      .toString("utf8")
      .replace(/,?"x-openconditions-test-root":true/, "");
    await writeFile(path, real);
    await expect(readTrustRoot({ [TRUST_ROOT]: path, NODE_ENV: "production" })).rejects.toThrow(
      "mount it read-only",
    );
    await chmod(path, 0o400);
    await expect(
      readTrustRoot({ [TRUST_ROOT]: path, NODE_ENV: "production" }),
    ).resolves.toBeDefined();
  });
});
