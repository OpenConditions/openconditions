---
title: Publish importer releases
description: Create the signing keys, publish, renew and withdraw importer releases, replace a key and recover from a compromise.
---

# Publish importer releases

This runbook is for the owners of the repository. Operators follow [Update importers](importer-releases.md). **No key exists and nothing was published until the [key ceremony](#create-the-keys) has been held.** Until then images carry no trust root and refuse every release from outside.

## How trust is arranged

A release is a directory with a manifest, `release.json`, that names every byte of its importers, catalogue, registry snapshots and licence notices. Its builds are reproducible, so anyone can compare a published digest with a build of their own. Publishing signs the manifest with [TUF](https://theupdateframework.io/) metadata.

| Key                               | Signs                                                    | Kept                                         |
| --------------------------------- | -------------------------------------------------------- | -------------------------------------------- |
| Root keys, at least three holders | Which keys may sign the rest. Two holders have to agree. | By each holder, offline                      |
| Release key                       | Which releases are offered and what was withdrawn        | Secret of the `importer-release` environment |
| Timestamp key                     | That this is still so, for 60 days at a time             | Secret of both environments                  |

The roots are in [`services/ingest/trust`](https://github.com/OpenConditions/openconditions/tree/main/services/ingest/trust), and an image carries the newest one. They are separate from the [federation registry's](federation-registry.md). The branch and the release assets are only a way to deliver a bundle. Whoever can write to them can withhold news but not forge a release.

A signature doesn't tell whether something newer was signed since. That is on record in `services/ingest/trust/published.json`, which names the version and digest of the published list of releases and every withdrawal so far. It changes only in a reviewed pull request, and neither job with a key can write to the repository. The scheduled renewal signs exactly what is on record. Publishing and withdrawing refuse to go on from anything older or anything that lacks a recorded withdrawal.

## Create the keys

Each root holder needs OpenSSL 3 and makes a key on a machine they control. Only the `.pub` file leaves it. Keep two protected copies in different places.

```bash
umask 077
openssl genpkey -algorithm ed25519 -out holder.pem
openssl pkey -in holder.pem -pubout -out holder.pub
```

One owner makes the release key and the timestamp key the same way. In a clean checkout of `main` with the public keys collected in `$keys`, prepare the tool and write the root.

```bash
pnpm install --frozen-lockfile --ignore-scripts
pnpm turbo run build --filter=@openconditions/importer-contract... --filter=@openconditions/model...
tool() { pnpm --silent --filter @openconditions/ingest run importer-release "$@"; }
root="$PWD/services/ingest/trust/1.root.json"
tool create-root --publisher "OpenConditions" --version 1 --threshold 2 \
  --root-key "$keys/a.pub" --root-key "$keys/b.pub" --root-key "$keys/c.pub" \
  --release-key "$keys/release.pub" --timestamp-key "$keys/timestamp.pub" --out "$root"
```

Two holders, one after the other, check the key IDs, the thresholds and the publisher in the file against their own notes and sign it with `tool sign-root "$root" --key /path/to/holder.pem`. Commit the signed root in a pull request that every holder reviews. A root is valid for two years. Plan its replacement before then.

## Set up the repository once

1. Create the environment `importer-release`. Require a reviewer other than the person who started the run, prevent self-review and allow only the `main` branch. Add the secrets `IMPORTER_RELEASE_KEY` and `IMPORTER_TIMESTAMP_KEY` with the PEM text of the two private keys. Then delete the local copies, except one protected backup.
2. Create the environment `importer-timestamp` for `main` only, without reviewers, and add `IMPORTER_TIMESTAMP_KEY`. The scheduled renewal uses it.
3. Add a ruleset for the branch `importers` and the tags `importers-*` that restricts creating, updating and deleting them. Let GitHub Actions bypass it. The branch is replaced with each publication, so don't block force pushes for that bypass.

## Publish a release

1. In a pull request, raise `sequence` in [`services/ingest/importer-release.json`](https://github.com/OpenConditions/openconditions/blob/main/services/ingest/importer-release.json) above the last published number. For each feed or slot removed since the last publication, add one `retirements` entry with `kind` (`feed` or `slot`), `id` and `reason`. Use the full slot key, such as `charging/irve`, for a reader or auxiliary operation. If you give a `replacement`, it must exist in the new release and have the same kind. Review and signing check the list even when the previous release was withdrawn. Merge it and wait for the full qualification of `main`.
2. Run the [Importer release workflow](https://github.com/OpenConditions/openconditions/blob/main/.github/workflows/importer-release.yml) on `main` with `review`. The x64 and arm64 Linux jobs each build the release, check the feed IDs against the bundled catalogue and run the importer fixtures on the built packages. The workflow compares both builds. Check the Core patch and revisions, manifest digest, changed files and retirements in the summary.
3. Compare the digest with a build of your own if you can. Use an x64 Linux machine, the same commit and `OPENCONDITIONS_SOURCE_COMMIT` set to its full SHA.

   ```bash
   importers/build.sh
   pnpm turbo run build --filter=@openconditions/ingest^...
   OPENCONDITIONS_NATIVE_IMPORTERS=required OPENCONDITIONS_SOURCE_COMMIT=$(git rev-parse HEAD) \
     pnpm --filter @openconditions/ingest run importer-release build "$(mktemp -d)"
   ```

4. Run the workflow with `publish` for the same commit. It builds and describes the release again and then waits. Approve the `importer-release` environment only if the digest is the one you reviewed.

The signing job checks that digest again, signs and cannot write to the repository. Another job without a key verifies the bundle from the first root on, keeps it as an asset of the release `importers-<number>` and puts it on the `importers` branch. On an empty instance, confirm with `instance check` and `instance preview --release staged`. If a run stops in between, rerun its failed jobs. They continue with the bundle that was signed.

5. [Record what was published](#record-a-publication).

Ship a service image from the same commit if the release needs a newer service. A server with an older one refuses it with an explanation.

Raise `sequence` also before a product release if importers or feeds changed since the last published number. A server that installed the published release keeps it when an image brings other contents under the same number.

## Qualify a Core patch

The workflow supports one Core line. For a new host patch, bump the version in `services/ingest/package.json` before building the image. Set `testedHosts` in `services/ingest/importer-release.json` to the exact patch, execution revision and database revision in the [host definition](https://github.com/OpenConditions/openconditions/blob/main/services/ingest/src/releases/host.ts). A second line needs its own qualification job before you can list it. Matching protocol and model versions alone do not qualify a release.

To support an earlier importer release on a new patch, add its `sequence`, exact manifest SHA-256 `digest` and new host `pair` to [`services/ingest/importer-pins.json`](https://github.com/OpenConditions/openconditions/blob/main/services/ingest/importer-pins.json). Use the same fields for `pair` as for one entry in `testedHosts`. Update every retained entry when the host changes. Both native CI jobs must pass with the archived bundles. An empty list means the patch accepts only releases that name it. A compatibility entry grants no approval and cannot undo a withdrawal.

## Record a publication

Every publication and every withdrawal ends with a summary that holds the new content of `services/ingest/trust/published.json`. Compare its withdrawals and its version with what you meant to publish, then merge it in a pull request. To make the content yourself, run `tool record <bundle>` with the [published bundle](importer-releases.md#get-a-release). Until it is merged, the scheduled renewal fails and says that the version is not recorded.

## Renew the signatures

The scheduled run signs the timestamp again twice a month. If it fails, servers keep polling, but after 60 days `instance check` refuses the expired bundle. Run the workflow with `refresh` after fixing the cause. The list of releases itself is valid for 400 days and is signed again by every publication or withdrawal.

## Withdraw a release or an importer

Run the workflow with `withdraw`, the full digest and a reason operators can act on. To withdraw a whole release, use its manifest digest. To withdraw one importer or file in every release that has it, use the digest from the manifest. That stops the feeds that rest on it: those the importer reads or whose registry it reads, those a region's file defines and those a registry snapshot lists. Any other file, such as `feeds/credentials.jsonc`, may be part of every feed, so withdrawing it stops the whole release. A withdrawal cannot be taken back. [Record it](#record-a-publication), publish a fixed release under the next number, and announce the withdrawal. Servers learn of it only when they check or import.

## Replace a key

Make the new public key and write the next root with `--version` one higher, the complete set of root keys and the keys that stay. The same two holders sign it. If root keys change, two holders of the old root and two of the new one have to sign. Commit it as `<version>.root.json` and keep the earlier files. Replace the environment secrets, raise `sequence` and publish with `rotated` checked, which accepts the bundle the earlier key signed. Until that publication, the renewal refuses to run.

Servers follow the chain of roots in the bundle and need no change.

## If a key may be compromised

1. Delete the secrets from both environments and disable the workflow.
2. Compare the `importers` branch with the assets of the `importers-*` releases and your own record. If it holds a bundle you didn't publish, put back the one that is on record in `services/ingest/trust/published.json` with `node scripts/importer-branch.mjs push <bundle> <commit on the branch>`, as an owner the ruleset lets through.
3. [Replace](#replace-a-key) both the release and the timestamp key in one new root, whichever of them is affected. Servers then no longer go by anything the old keys signed.
4. Publish, and withdraw the digest of each release you didn't make. Announce both with the digests.

If two root keys are compromised, servers can no longer tell a new root from a forged one. A server that took in forged roots refuses every root of the same publisher with a lower number, and nobody knows how many there are. So start over as another publisher. Remove the earlier files from `services/ingest/trust`, [create a root](#create-the-keys) with entirely new keys, `--version 1` and a `--publisher` name that was never used, such as "OpenConditions 2". Ship it in a new service release. Tell operators to install that image and to expect the new name when they approve code. Set `targets` in `published.json` to `null` and keep its `withdrawn`, which every bundle repeats. Sign the first bundle under the new root by hand without `--previous`, put it on the branch as above and record it. In the meantime operators should not run `instance check`.
