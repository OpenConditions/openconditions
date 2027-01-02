---
title: Verify a federation registry
sidebar_label: Federation registry
description: Understand registry trust, review a proposed entry and recover the verified peer cache.
---

# Verify a federation registry

Two operators can [pin each other's keys directly](federation-onboarding.md). They don't need a registry.

A registry lets several operators share a reviewed list of instances and signing keys. OpenConditions provides a verifier and tools for test repositories. It doesn't supply a production registry or a production trust root. Leave the registry settings unset unless you have an independently authenticated root and know who approves changes.

## Configure discovery

The registry uses [The Update Framework (TUF)](https://theupdateframework.io/). The initial trust root tells the verifier which keys can sign updates and how many signatures each role requires. Obtain it through an authenticated channel independent of the registry server.

| Federation setting                         | Value                                                                                                                                                                 |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OPENCONDITIONS_FEDERATION_REGISTRY_URL`   | Repository base URL with metadata under `/metadata` and instance files under `/targets`                                                                               |
| `OPENCONDITIONS_FEDERATION_REGISTRY_ROOT`  | Trusted `root.json` as inline JSON or a path inside the container                                                                                                     |
| `OPENCONDITIONS_FEDERATION_REGISTRY_CACHE` | Persistent, private directory for rollback history and verified peers. Defaults to `./data/registry`, and in the image to `/data/registry`, where its volume belongs. |

The service checks the registry at startup and daily. A verified entry adds authorized keys to the instance's pins. Local settings take precedence for the peer's URL, tier and what is exchanged with it. A peer known only from the registry gets the public tier regardless of the tier in its entry. Configure wider access explicitly. Removing a local pin alone won't revoke a key the registry still authorizes. [Block the peer](federation-onboarding.md#operator-commands) if you need to stop exchange immediately.

### If verification fails

Check the service log, system clock, repository paths, trusted root and cache permissions. Keep the existing cache while diagnosing a failure. The verifier checks the metadata signatures, thresholds, versions, expiry dates, lengths and hashes. An older version, an expired timestamp or a mixture of files from different releases can prevent an update.

The service can keep the last verified peers until the `targets` metadata for that release expires. After a restart it accepts cached `verified-peers.json` only under the same configured root and before that expiry. Once the service drops expired registry peers, local pins still work.

Back up the cache separately from the database. If it's lost, [re-establish trust before restarting](federation-onboarding.md#restoring-or-moving-the-database). A fresh cache can't detect a rollback against versions it has never seen.

## Review a registry entry

Keep one target per instance, named `<id>.yaml`. This example uses a test key and would be named `de.example.org.yaml`.

```yaml
id: de.example.org
actor: https://de.example.org/.well-known/openconditions/actor.json
operator:
  name: Example operator
  contact: federation@de.example.org
  jurisdiction: DE
coverage:
  iso3166: [DE]
  bbox: [5.8, 47.2, 15.1, 55.1]
trustTier: 1
keys:
  - z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK
```

Use the instance's exact `OPENCONDITIONS_INSTANCE_ID`. Include the legal operator's name, contact and jurisdiction. Describe coverage by country codes, a bounding box in west, south, east, north order, or both. List at least one distinct Ed25519 `publicKeyMultibase` value. See the [entry parser](https://github.com/OpenConditions/openconditions/blob/main/packages/federation/src/registry.ts).

TUF verifies who signed the entry and whether it's current. Registry maintainers still need to check the claim.

1. Obtain evidence of the operator's identity and contact them independently. For tiers 1 and 2, require an existing operator to vouch for the application.
2. Verify the actor URL, instance ID and public keys against the authenticated exchange. Check the coverage and the [agreement for each data category](federation-gdpr.md#sample-peering-agreement).
3. Review additions, removals and tier changes before signing a release. Sign `targets.json` to authorize entries, `snapshot.json` to bind the release to those target versions and hashes, and `timestamp.json` to limit how long a stale snapshot can pass verification. Git permissions and commit signatures alone don't provide these checks.

## Protect the trust root

The production procedure requires three reviewed key holders and an offline ceremony. Keep root keys off federation servers. Require two signatures out of three for a root change. Distribute the initial root to operators independently.

Publish a **new root version** for any change, including an expiry extension. Clients only fetch newer versions. The next root must satisfy both the old signing threshold and its own. Each sync warns when the root has 30 days or less left. If it expires, supply a valid successor before expecting a sync to succeed.

The repository's `signRegistry` tool only creates roots marked `x-openconditions-test-root: true`. The verifier rejects a marked initial or cached root when `NODE_ENV` is unset, unknown or `production`. Only `development`, `test` or an explicit library test option (`allowTestRoot: true`) allow it. The marker guards against mistakes. Removing it doesn't establish trust.

To check interoperability in a built checkout, run [scripts/tuf-interop/check.sh](https://github.com/OpenConditions/openconditions/blob/main/scripts/tuf-interop/check.sh) with Python 3.15. The script exchanges repositories between the TypeScript and Python implementations and exercises threshold failures, rotation, expiry, tampering and rollback.
