# Federation onboarding — registry, TUF trust model, and peering

This page is the operator's guide to joining (or admitting a peer into) the
OpenConditions federation. It covers the registry entry format, the TUF-signed
trust model that secures registry distribution, the bilateral pinned-key
bootstrap that works **without** any registry, a sample peering MoU, and the
governance-review process. Read it together with
[federation-gdpr.md](./federation-gdpr.md), which frames what the deletion and
data-protection machinery does and does not guarantee.

What instances send each other, and how they sign and check it, is specified in the [federation wire protocol](./federation-protocol.md).

> **Status — read this first.** The machinery below (registry schema, TUF
> signing/verification, daily sync, bilateral bootstrap) is built and tested in
> CI against a **TEST trust root**. The following are deliberately **not** done
> and require human/organizational action before any live federation:
>
> - no external public registry repository exists yet;
> - no production trust root exists — that requires an **offline key ceremony**
>   with the reviewed 2-of-3 governance threshold;
> - no real peer has been admitted and live exchange is not enabled — that
>   requires a signed MoU/DPA and an out-of-band key exchange.

## 1. The registry entry

The federation registry is a set of YAML files, one per instance, each named
`<id>.yaml` after the entry's `id`:

```yaml
id: openmapx-de
actor: https://de.example.org/.well-known/openconditions/actor.json
operator:
  name: OpenMapX DE e.V.
  contact: federation@de.example.org
  jurisdiction: DE
coverage:
  iso3166: [DE]
  bbox: [5.8, 47.2, 15.1, 55.1]
trustTier: 1
keys:
  - z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK
```

Field rules (enforced by `parseRegistryEntry` in
`packages/federation/src/registry.ts`, which fails closed on anything
malformed):

| Field       | Meaning                                                                                                                                                        |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`        | The instance's id, its `OPENCONDITIONS_INSTANCE_ID` (`[a-z0-9.-]`), which its records carry. Doubles as the TUF target file name, so no slashes or case games. |
| `actor`     | The instance's Actor document URL (`/.well-known/openconditions/actor.json`).                                                                                  |
| `operator`  | Legal operator: `name`, `contact`, `jurisdiction` (all required).                                                                                              |
| `coverage`  | `iso3166` country codes and/or a `[minLon, minLat, maxLon, maxLat]` bbox.                                                                                      |
| `trustTier` | 0 (observer), 1 (standard), or 2 (anchor) — governs peering scope; admission is the governance review (§5).                                                    |
| `keys`      | The instance's **authorized Ed25519 keys** as `publicKeyMultibase` (`z6Mk…`) values.                                                                           |

### Ed25519 key authorization

The `keys` list is the registry's trust statement about an instance. At
runtime, a key served in a peer's Actor document is trusted **only if** it
matches the operator's out-of-band bilateral pin **or** appears in the
TUF-verified registry entry for that instance (`registryToPeerRecords` maps
`keys` into the peer record's `pinnedKeys`, and `verifyActorAgainstPin`
enforces the match). A key that is merely _served_ by an actor but anchored
nowhere is never trusted — key substitution and rollback to retired keys are
rejected.

## 2. The TUF trust model

The registry files are distributed as targets of a [TUF (The Update
Framework)](https://theupdateframework.io/) repository. Verification uses the
maintained `tuf-js` client and `@tufjs/models` — the TUF client workflow is
never hand-rolled in this codebase.

What TUF gives the registry:

- **Signed, thresholded roles.** `root.json` names the keys and signature
  thresholds for every role; `targets.json` signs the registry files
  themselves; `snapshot.json` binds the exact targets version and hashes;
  `timestamp.json` proves freshness.
- **Rollback protection.** A client remembers the metadata versions it has
  seen (its cache directory) and rejects any sync that serves a lower version.
- **Freeze protection.** `timestamp.json` has a short expiry; replaying stale
  metadata past that expiry is rejected, so an attacker cannot indefinitely
  serve an old (but once-valid) registry.
- **Expiry.** Every role's metadata carries an expiry and expired metadata is
  rejected.
- **Mix-and-match protection.** Snapshot pins the version, length, and hashes
  of targets metadata; combining files from different releases is rejected.
- **Unauthorized-key and threshold enforcement.** Metadata signed by a key the
  root did not authorize, or by fewer keys than the role's threshold, is
  rejected.
- **Tested key rotation.** A new root signed under **both** the old root's
  threshold and its own is accepted by existing clients; a rotation that does
  not satisfy the old threshold is rejected. This is exercised in CI
  (`packages/federation/src/__tests__/tuf-registry.test.ts`).
- **A published root is never rewritten.** A client fetches only root versions
  newer than the one it holds, so signing a root again under the same version,
  with other keys or a later expiry, would reach no client that has it. The
  release tool keeps a published root byte for byte and refuses to change it:
  a new expiry or new keys are the next root version, signed by the previous
  root's keys as well. Each sync warns in the service log from 30 days before
  the trusted root expires; once it has, no sync verifies until the registry
  publishes a newer root.
- **The registry's peers are trusted only as long as its metadata.** When
  syncs keep failing, the peers of the last verified sync stay until the
  `targets` metadata they came from expires, and are then dropped, in a
  running service and across a restart alike, until a sync verifies again. A
  registry that is blocked or frozen can therefore delay the removal of an
  instance by at most that lifetime; peers pinned in the operator's own
  configuration are not affected.
- **A second implementation.** The CI `interop` job runs
  `scripts/tuf-interop/check.sh`: python-tuf 7.0.1 (hash-locked in
  `scripts/tuf-interop/requirements.txt`, installed into a disposable
  environment) reads repositories `signRegistry` writes, and
  `verifyRegistryMetadata` reads repositories python-tuf's Metadata API writes.
  Both directions cover a valid release, a 2-of-3 threshold met and missed, root
  rotation with and without the old root's signatures, expiry, snapshot and
  target tampering, and rollback against a retained cache. Run it locally with
  Python 3.15 after `pnpm build`.

### Honesty about what secures what

- **TUF secures the registry _update channel_** — that the registry files you
  fetched are the ones the registry governance signed, fresh, and not rolled
  back. It does not make an entry's _contents_ true; admitting an instance is
  the governance review's job (§5).
- **Git history alone is not a secure update protocol.** Commit history,
  GitHub organization permissions, or a TLS connection to a forge do not
  provide rollback/freeze protection or signature thresholds. The registry
  repository may _live_ in git, but clients must only trust what the TUF
  metadata verifies.
- **The production root does not exist yet.** Everything in-repo runs against
  a TEST root generated in CI. A production deployment requires:
  - an **offline root key ceremony**: root keys generated and stored offline
    (hardware tokens or air-gapped storage), never on a federation server;
  - the **reviewed 2-of-3 governance threshold**: three root key holders, two
    signatures required for any root change, with the holder list reviewed by
    federation governance;
  - out-of-band distribution of the initial `root.json` to operators (shipped
    with the software or exchanged at peering time — never fetched blindly
    from the registry itself).

### The TEST root is refused in production (fail-closed)

Every root generated by this repository's release tool (`signRegistry`)
carries the marker field `x-openconditions-test-root: true`. The verification
client (`verifyRegistryMetadata`) refuses a marked root — both the configured
trust root and anything already persisted in its cache — and the gate **fails
closed**: a test root is accepted **only** when the environment is _explicitly_
dev/test (`NODE_ENV` in {`development`, `test`}) or the caller passes an
explicit `allowTestRoot: true` opt-in. An unset, unknown, or `production`
`NODE_ENV` all **refuse** the test root, throwing `TestRootInProductionError`
before any metadata is fetched. A deployment that simply _forgets_ to set
`NODE_ENV` therefore cannot silently run on CI trust material — it must be
provisioned with a ceremony-produced (unmarked) root.

This is an accidental-misuse guard, not a boundary against a forged production
root: an attacker who can mint metadata would simply omit the marker. The real
security is the offline 2-of-3 root ceremony below.

## 3. Bilateral pinned-key bootstrap (no registry required)

The first one or two peerings do not need a registry at all. Bootstrap trust
is a **bilateral, out-of-band exchange of key fingerprints**, recorded in the
signed MoU (§4) and in each operator's peers configuration:

1. Exchange each instance’s `OPENCONDITIONS_INSTANCE_ID`, full public actor URL and `publicKeyMultibase` fingerprints over an authenticated channel such as signed email. Record all three together in the MoU.
2. Set `instanceId`, `actorUrl` and `pinnedKeys` in the peer record from that exchange. The instance ID can differ from the URL’s hostname.
3. Check discovery at the pinned URL. The service checks the actor’s `id`, advertised `instanceId` and keys against the pin before accepting capabilities. Resolve a mismatch with the other operator. An older 0.3 actor may omit `instanceId`, in which case only the authenticated exchange confirms it. Never change a pin based on unsigned discovery.
4. Runtime message authenticity is then proven per-request by RFC 9421 HTTP
   message signatures under a pinned key — the pin proves key _listing_, the
   message signature proves _possession_.

The TUF registry becomes the **scaled** trust anchor later: once an instance
is in the verified registry, its registry `keys` are merged into the pinned
set (`mergePeerRecords`), so a runtime key is trusted if it matches the
bilateral pin **or** chains to a TUF-authorized key. The operator's own
bilateral configuration always outranks registry-discovered values. A peer
only the registry names is served the public tier (Tier 0) whatever its entry
states; a wider window is granted by configuring the peer.

## 4. Sample peering MoU

A template for the out-of-band agreement two operators sign before enabling
live exchange. It is a sample, not legal advice; each operator should have it
reviewed under their own jurisdiction. Cross-reference
[federation-gdpr.md](./federation-gdpr.md) for the honest framing of what the
technical deletion machinery can and cannot promise.

> ### Memorandum of Understanding — OpenConditions federation peering
>
> Between **[Operator A, legal name, address, jurisdiction]** ("A") and
> **[Operator B, legal name, address, jurisdiction]** ("B"), together "the
> parties".
>
> 1. **Purpose.** The parties operate OpenConditions instances
>    (`[instance-id-a]`, `[instance-id-b]`) and agree to exchange road- and
>    traffic-condition events (including signed tombstones and metadata
>    events) to improve coverage for their users. No other data categories are
>    exchanged under this MoU.
> 2. **Data categories and lawful basis.** Exchanged events describe road
>    conditions, not persons. Where an event or its provenance chain could
>    contain personal data (e.g. a crowd report), each
>    party documents its lawful basis for onward sharing before enabling the
>    relevant event types.
> 3. **GDPR controller-role assessment.** The parties assess and record, per
>    Art. 26/28 GDPR, whether they act as independent controllers (the default
>    assumption for federated instances, each determining its own purposes),
>    joint controllers for any jointly determined processing, or in a
>    controller–processor relationship for any specific service. If any
>    exchanged category contains personal data, the parties conclude the
>    corresponding agreement (joint-controller arrangement or DPA) **before**
>    live exchange.
> 4. **Retention.** Each party applies its own documented retention schedule
>    to received events; federated TTL (`expiresAt`) and tombstone
>    propagation are technical minimisation measures, not the legal retention
>    decision (see federation-gdpr.md).
> 5. **Privacy and rights handling.** Each party names a contact
>    (`[privacy@…]`) for data-subject requests. A rights request affecting
>    federated data is routed along the provenance chain to the originating
>    instance; the receiving party honours signed `rights_revoked` tombstones
>    from its peer without undue delay and confirms application. Both parties
>    acknowledge tombstone propagation is best-effort evidence of a
>    good-faith technical step, not proof that every copy is gone.
> 6. **Security and key exchange.** The parties exchange their instances'
>    Ed25519 `publicKeyMultibase` fingerprints in Annex 1 over an
>    authenticated channel and pin them bilaterally. Each instance rotates its
>    key every six months, the old key endorsing the new one, which the other
>    party's instance follows without a new pin; a suspected key compromise is
>    reported to the other party within [24] hours and the affected pins
>    removed immediately.
> 7. **Service expectations.** Exchange is best-effort; neither party
>    guarantees availability. Rate limits and capability negotiation follow
>    the federation protocol. Abuse-resistance actions (rate downgrades,
>    blocklisting) taken in good faith are not a breach of this MoU.
> 8. **Attribution and licensing.** Exchanged data carries source attribution;
>    each party preserves upstream attributions and licence obligations when
>    re-publishing.
> 9. **Termination.** Either party may terminate with [30] days written
>    notice, or immediately on material breach or key compromise. On
>    termination the parties remove each other's pins, disable subscriptions,
>    and each applies its documented retention/deletion schedule to already
>    received data.
> 10. **Review.** The parties review this MoU on peering changes (new event
>     categories, tier changes) and at least every [12] months.
>
> **Annex 1 — key exchange.**
> Instance `[instance-id-a]`, actor URL `[…]`, pinned keys: `z6Mk…`, `z6Mk…`.
> Instance `[instance-id-b]`, actor URL `[…]`, pinned keys: `z6Mk…`.
>
> Signed: [name, role, date] / [name, role, date]

## 5. Governance review — how an instance enters the registry

Admission to the shared registry is an organizational process on top of the
technical machinery:

1. **Application.** The candidate operator submits their registry entry (the
   YAML of §1) plus: operator identity evidence, the instance's public actor
   URL, and at least one existing federation operator willing to vouch (for
   tier 1+).
2. **Review.** Registry maintainers verify: the actor document is served at
   the stated URL and lists the stated keys; the operator contact answers;
   coverage claims are plausible; the MoU/DPA position of §4 item 3 is
   documented for the data categories the instance wants to exchange.
3. **Signing.** On approval, the entry lands in the registry and a new release
   is signed: `targets.json`/`snapshot.json`/`timestamp.json` are re-signed
   with the online release keys (`signRegistry` is the release procedure).
   Changes to the **root** (key holders, thresholds) additionally require the
   offline 2-of-3 root ceremony.
4. **Distribution.** Peers pick the change up on their daily registry sync
   (`syncRegistry`, `REGISTRY_SYNC_INTERVAL_HOURS = 24`) — deliberately a slow
   catalog cadence, distinct from the 30–60 s live-outbox polling. A failed
   verification never degrades a peer set: clients keep their previous peers
   and alert.
5. **Removal / demotion** follows the same path (review → re-sign → daily
   sync), and is exactly why freeze protection matters: a removed instance
   cannot keep replaying the registry release that still contained it beyond
   the timestamp expiry.

## 6. Remaining human/organizational steps (deliberately not automated)

- Create the external public registry repository and host its TUF metadata.
- Perform the production root key ceremony (offline, 2-of-3, reviewed
  holders) and distribute the initial `root.json` out-of-band.
- Negotiate, review, and sign the first real MoU/DPA and exchange keys with
  an actual peer operator.
- Only then: configure the peer, enable live exchange, and schedule the daily
  registry sync against the production registry.

## 7. Running the federation service

The federation service (`services/federation`, port 4300) is off until
`OPENCONDITIONS_FEDERATION_ENABLED=true`. Enabled, it fails its boot on any of
these not being right:

| Variable                                | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OPENCONDITIONS_INSTANCE_ID`            | This instance's id, the one the ingest and contributions services stamp on every record and the ingest service sealed in the database. Required whether or not federation is enabled. It must equal the actor's `instanceId`: a peer admits only records of the instance it pinned.                                                                                                                                                                                                                            |
| `OPENCONDITIONS_FEDERATION_ACTOR`       | The actor config (inline JSON or a path): `instanceId`, `baseUrl` (the public HTTP(S) URL including any path prefix, without credentials, query or fragment), operator, coverage, licence, tier, and `capabilities.convergenceBound`. The build advertises protocol 0.3 and rejects conflicting version settings. The schema versions, wire format, delivery modes and filter keys are advertised from the running build, and configuring them, `maxEventRate` or an actor-wide `mtlsRequired` fails the boot. |
| `OPENCONDITIONS_FEDERATION_PEERS`       | The peers config (inline JSON array or a path): one record per peer with its `instanceId`, `actorUrl`, `trustTier` and `pinnedKeys` (§3), and none naming this instance.                                                                                                                                                                                                                                                                                                                                       |
| `OPENCONDITIONS_FEDERATION_ARCHIVE_URL` | Where peers fetch the static archive (default `<baseUrl>/archive`, which the operator serves; see [archive.md](./archive.md)).                                                                                                                                                                                                                                                                                                                                                                                 |
| `OPENCONDITIONS_SECRETS_KEY`            | The key the instance's private keys are encrypted with, or `…_SECRETS_KEY_FILE` naming a file that holds it: a copy of the ingest service's key, never a newly generated one (see [secrets encrypted at rest](../README.md#secrets-encrypted-at-rest)). The service waits for the ingest service's key check at start. Missing, malformed, different from the ingest service's, or unable to decrypt a stored instance key, it fails the boot.                                                                 |

Optional:

| Variable                                       | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OPENCONDITIONS_FEDERATION_REGISTRY_URL`       | A federation registry (TUF metadata under `/metadata`, entries under `/targets`) whose verified instances join the peers, daily (§5). Needs `…_REGISTRY_ROOT`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `OPENCONDITIONS_FEDERATION_REGISTRY_ROOT`      | The registry's trusted `root.json`, obtained out of band (inline JSON or a path).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `OPENCONDITIONS_FEDERATION_REGISTRY_CACHE`     | Where verified registry metadata is kept between syncs, for rollback protection (default `./data/registry`; `/data/registry` on the service's volume under OpenMapX). The peers of the last verified sync are kept there too (`verified-peers.json`), with the expiry of the registry's verified `targets` metadata they came from and a SHA-256 of the trusted root: when the first sync after a restart fails, the service takes them back and logs that it did, so the registry's peers stay known while it cannot be reached, but only until that metadata expires and only under the same `…_REGISTRY_ROOT`. Past the expiry, or after the root was replaced, it logs that the stored peers are older than the registry metadata allows, or were verified under another root, and starts without them. A running service drops the registry's peers at that same expiry when its syncs keep failing. |
| `OPENCONDITIONS_FEDERATION_CLIENT_CERT_HEADER` | For peers with `mtlsRequired` behind a TLS-terminating proxy: the header the proxy puts a verified client certificate's SHA-256 fingerprint in (see _Mutual TLS_ below).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `OPENCONDITIONS_FEDERATION_CLIENT_CERT`        | A PEM client certificate this instance presents on every request to a peer, for peers that require mutual TLS of it (see _Mutual TLS_ below), or `…_CLIENT_CERT_FILE` naming a file that holds it. Needs the key.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `OPENCONDITIONS_FEDERATION_CLIENT_KEY`         | The PEM private key of that certificate, or `…_CLIENT_KEY_FILE` naming a file that holds it. Both are read once at boot; one without the other, a value set both ways, an unreadable file or a key that is not the certificate's fails the boot.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `OPENCONDITIONS_FEDERATION_TRUSTED_PROXIES`    | Proxy addresses or subnets for `X-Forwarded-For`. If you configure a certificate header, list only the verifier’s address. An empty list disables forwarded addresses but leaves the certificate header unrestricted (see _Mutual TLS_ below).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `OPENCONDITIONS_EGRESS_ALLOWED_HOSTS`          | Comma-separated host names the service may reach although they resolve to private addresses: a peer, archive, inbox or registry on the same private network. Every other private, loopback or link-local address is refused.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `OPENCONDITIONS_FETCH_TIMEOUT_MS`              | How long a request to a peer may take (default 60000). A peer's archive files have an hour each.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `OPENCONDITIONS_DB_WRITE_BATCH_SIZE`           | Rows one bulk statement storing records sends at most, 1 to 1000 (default 1000); any other value stops the start. See [write batches](storage.md#write-batches).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `OPENCONDITIONS_SCHEMA_WAIT_TIMEOUT_MS`        | How long the service waits at start until the ingest service has migrated the database to this build's schema version or a later one (default 300000). The federation service applies no migrations; after the timeout it stops and names the version it expected and what it found.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `OPENCONDITIONS_MAX_REDIRECTS`                 | How many redirects a request to a peer follows (default 5); each hop is checked as the first.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

A peer record with `subscribe` makes this instance a subscriber of that peer:

```json
{
  "instanceId": "openmapx-de",
  "actorUrl": "https://de.example.org/.well-known/openconditions/actor.json",
  "trustTier": 1,
  "pinnedKeys": ["z6Mk…"],
  "subscribe": {
    "filter": {
      "classes": ["situation", "observation"],
      "kinds": ["closure", "incident", "roadworks"],
      "properties": ["traffic.los", "charging.evse_status"],
      "bbox": [5.8, 47.2, 15.1, 55.1],
      "sourceLiveness": true
    },
    "priorityOnly": false
  }
}
```

Edits to `subscribe.filter` and `pull.filter` apply forward only. The publisher keeps the push cursor on `PATCH`, and the subscriber keeps one pull cursor per peer. Both can already have passed entries the old filter excluded. Widening a filter does not replay those entries.

To pick up unchanged situations, features and offers, include them in `pull.filter` and let the service pull that peer at least once. Then run `node dist/admin.js reconcile <instanceId>` in the subscriber’s federation container. The comparison runs when the pull catches up and uses the current pull filter. It covers current record state only. It excludes observations and cannot recover skipped history.

At boot and hourly after, the service verifies each peer's actor document
against its pin (a run in which a peer could not be reached or a subscription
not kept is tried again after a minute, then after twice as long each time up
to the hour, so a peer that was down when this instance started is not left
unverified for an hour), keeps what schemas it runs, and makes sure each peer it
subscribes to holds a webhook subscription pushing to this instance's
`<baseUrl>/peer/inbox` with that filter: it creates one, patches one whose
filter differs, and re-enables one the peer disabled after failed deliveries.
The peer advances its cursor only over pages this inbox accepted, so a push
resumes where it stalled. The filter must be one a peer pushes: bounded (a
bbox, kinds, domains, properties, privacy classes or a maximum age), naming
the properties of any observations, and, with `properties`, naming the kinds
of the situations, features and offers it wants. `sourceLiveness` asks for the
liveness of the peer's sources, so their unchanged readings stay current
here. The subscription is not served in the public peers document.

Both operators must pin each other: a peer accepts a subscription only from an
instance it pinned, and this instance's inbox accepts a push only from one.
Removing `subscribe` leaves the subscription at the peer; the peer's operator,
or a signed `DELETE /peer/subscriptions/<id>`, ends it.

A `PATCH` that changes a subscription filter affects future delivery from the saved cursor. To compare current records after widening the filter, follow the pull and reconciliation steps above.

A subscription is a lease of 30 days (`expiresAt` in every subscription answer), and every accepted `PATCH` renews it, one that changes nothing included. The hourly upkeep patches a matching subscription once 15 days or less of its lease remain, so an instance that runs keeps its subscriptions without anyone noticing. When the lease expires, the publisher stops pushing and listing the subscription. Ingest stops journalling new changes for it even if the federation service is stopped. The service removes expired subscriptions at startup and hourly. Deletes and rights revocations still reach the journal for records already shared. An instance that was away longer than the lease finds no subscription at the peer on its return: its upkeep subscribes again, the peer's journal seed journals what the new subscription wants, and a pull that was away longer than its window starts from the peer's archive.

A peer record with `pull` (`"pull": { "filter": { … } }`) has the service read
the peer's journal itself, every 30 seconds, with its own cursor
(`conditions.federation_peer_cursor`): complete whatever the push carries, so
a `"priorityOnly": true` push for closures and incidents can sit beside a pull
for the rest. The service keeps a `pull` subscription with that filter at the
peer, since a peer journals only what some subscription wants. Each page is
a signed request, served the peer's window for this instance's tier, and must
carry the peer's signature under a pinned key. A cursor still catching up
reads `/peer/backfill`, the live tail `/peer/outbox`. A pulled page is checked as a pushed one is: nothing is asked of a blocked peer, a page holds at most the entries asked for (500, or fewer for the rest of a pull that met a page over 1 MiB) and 1 MiB, and arrives within 60 seconds; its entries
must lie after the cursor asked for and up to its own high-water mark, and a
page that moves the cursor nowhere ends the pull. The pull is not metered here and draws nothing on the budget the inbox meters the peer's pushes with: the peer meters it against the journal-read budget of this instance's tier, and a peer that answers `429`, or `503` with a `Retry-After`, is not asked again before that time has passed. Each round reads pages from each peer for up to 20 seconds while it has more; while any peer has more left, the next round starts at once instead of 30 seconds later. A page lands through
the same inbox as a pushed one, and advances the cursor only once it landed;
what both the push and the pull deliver lands once (the second delivery is
`stale`), and a retraction carries the revision the record ended at, so one
that arrives after a later change leaves the change. History before the
window lives in the peer's archive: a page that says the cursor is beyond the
window names the archive's files with their SHA-256 in its signed body, and
the service lands those first, checked against the page, then the page (see
[archive.md](./archive.md)). A new peer, or one away longer than its window,
starts so; an archive is landed once per night it was built, and not within a
day of the last.

Under OpenMapX, ingest creates and retires the observation partitions that hold peer readings. Keep ingest running. A standalone mirror that owns the observation table and pulls from or subscribes to peers also maintains its partitions before the first pull and hourly thereafter. Both processes take the same database lock.

### Keys and rotation

The service creates its Ed25519 instance key on first boot and keeps it in the database, its private half encrypted with `OPENCONDITIONS_SECRETS_KEY`. Without that key the stored instance keys cannot be used: a lost key means a new instance key, a new federation identity, and every peer pinning this instance again. A key is valid for six months; 30 days before it expires the service rotates it: the old key endorses the new one (both sign that the new key is this instance's next), and the actor document serves both, with the endorsement, until the old one expires. The new key signs only once it has been served for a week, so every peer has read it. A peer trusts a served key that a key it pins, or learned this way, endorsed, and keeps it (`conditions.federation_peer_key`): operators pin each other once, and the pins carry through every rotation. A learned key is trusted only while the pin it leads back to stays configured, so removing a pin revokes what it led to. A peer that does not read the actor document for longer than a key lives (six months) has to be pinned again. A key pinned for two peers fails the boot.

### One process

Run one federation service per database. Its replay cache, rate limits and
the single flight of its pull, push and upkeep are its own, so it holds a
database advisory lock while it runs: a second one (a replica, or a new
container started before the old one stopped) waits until the first ends,
and one that loses the lock's connection stops. A peer holds one pull
subscription and one webhook per inbox here; a second is refused with `409`
naming the one held, which the peer patches.

### Restoring or moving the database

A standalone operator follows the [backup and restore guide](./backup-restore-upgrade.md), which says when each step below applies.

If you use a registry, preserve its cache volume separately. The managed service marks it `backup: false`. A database dump omits the trusted root and rollback history in `/data/registry`. Before restarting federation after a database-only restore, mount the latest trusted cache. If you lost it, deliberately re-establish trust by verifying the current root and metadata versions out of band before bootstrapping a fresh cache. A fresh cache cannot detect a rollback against your lost history.

A journal cursor is a pair of a Postgres transaction id and a sequence number, so it only means something within one history of the database. The journal's epoch (`conditions.federation_journal`, one row) names that history, and every page of the outbox and backfill states it. When the epoch changes, the journal is emptied of everything but its delete entries, every push cursor goes back to the start, and the journal seed journals the current records again for the subscriptions that exist. The deletes are kept, erasures included, because nothing would journal them again and a subscriber may not have read them yet. A subscriber that sees the new epoch reads the journal again from the start: the deletes first, then what is live, landing what it already holds as stale.

The service starts a new epoch by itself at boot, and logs `journal epoch <epoch> started: <reason>`, in these cases: when the database is another one than the journal was written in (`database-replaced`): a dump restored into any database (`pg_dump` and `pg_restore`, or a move to another server that way), a database re-created from a template, or a move to another cluster, as the journal stores the database's OID and the cluster's system identifier and either then differs; when transaction ids went back (`transaction-ids-went-back`), as a logical restore into the same database can do; and when the Postgres timeline changed (`timeline-changed`), after point-in-time recovery or a promotion. The cluster's identifier and the timeline are read only where the database role may read them; without them the other checks still apply. Nothing in the database says that it was rolled back in place from a filesystem snapshot or an older base backup, which keeps both the OID and the identifier: after such a restore, run `DELETE FROM conditions.federation_journal;` before starting the service, and it starts a new epoch (`requested`). A subscriber that asks with a cursor the restored journal has not reached is told so (`cursorAhead`) and starts again from the beginning too, as does a push cursor that is ahead. A new epoch that was not needed, for example after `pg_upgrade` of a cluster that was once promoted, costs one re-read of the journal by each subscriber and is otherwise safe.

A restore takes the records back as well. A subscriber cannot learn from the journal what the restored history no longer has (records created after the backup, versions it took later, its withdrawals), and a subscriber away longer than its window learns from neither the archive nor the journal what the publisher ended meanwhile. A publisher also prunes its journal after 37 days, so a subscriber away longer than that may be told nothing at all: no entry is left to say its cursor is beyond the window. So after reading a journal that started over, after a page said its cursor was beyond the window, and after the first answer of a peer that had not answered a pull for 30 days (logged as `pull of <peer>: its first answer in over 30 days`), a subscriber compares its copies with the publisher's present state (`GET /peer/state` and `POST /peer/records`, see the [protocol](./federation-protocol.md#the-publishers-record-state)) once its pull reached the live tail (after a beyond-window page or a long absence only when none is due already and the last one finished more than a day ago; a journal that started over always starts one over). It replaces each copy that differs with the publisher's version, even at the same or a lower revision, ends what the publisher ended (an erasure as an erasure), gets what it was missing, and ends as `withdrawn` each copy of a record the publisher no longer knows. A copy that changed after the comparison began, or one this instance rejected or superseded, is left as it is. The comparison runs in slices of 20 seconds between pulls, stores how far it got after every page so it resumes after a restart, and logs one line when it finishes: `[federation-api] reconcile of <peer>: <n> compared, <n> updated, <n> restored, <n> ended, <n> retired, <n> refused`. It needs a peer whose negotiated protocol version is 0.3 or later; against an older one it stays due and the service says so once a day. An operator can ask for one, for example after repairing data by hand, with `node dist/admin.js reconcile <peer>` (see _Operator commands_ below).

Erasures made after the backup are undone by restoring it: the erased record and the missing erasure fact both come back from the backup. Repeat those erasures (`node dist/admin.js erase …`) before starting the service. Subscribers that received an erasure keep refusing the record for the 30 days their erasure fact lasts, but accept it again after that, so an erasure not repeated at the publisher is undone everywhere in the end.

### Operator commands

The image carries the operator's command, run against `DATABASE_URL` in the federation container as `node dist/admin.js <command>` (for example `docker compose exec openconditions-federation node dist/admin.js blocked`), in a checkout as `pnpm --filter @openconditions/federation-api federation-admin <command>`. Each prints one line saying what it did and exits non-zero on bad usage or failure. It reads and prints nothing secret.

- `block <instanceId> [--reason <text>]` blocks a peer: from then on its requests to this instance (inbox, outbox, backfill, state, subscriptions) are refused with `403`, this instance pulls nothing from it and pushes nothing to it. A block is a transport control: what the peer delivered before stays as it is, and the block is never passed on to other instances. The block is stored with its reason and with `federation-admin` as the one who set it; put the operator's name in the reason where it matters. `unblock <instanceId>` lifts it, and `blocked` lists the blocked peers.
- `erase <situation|feature|offer> <recordId>` erases a record held here, for a GDPR request or a takedown, and prints `erased`, `already erased` or `not found` (the last exits non-zero). The record is tombstoned `rights_revoked`: its revision history goes, what remains holds no content (its class, kind, ids and source), and an erasure fact refuses the record from every peer for 30 days. For the peers the erasure is journalled as a delete with the reason `rights_revoked`; a subscriber erases its copy in turn, and one that compares its copies later is told of the erasure as well. The record leaves this instance's static archive by the next nightly build ([archive.md](./archive.md)). An erasure of another instance's record removes only the copy held here: ask that instance's operator to erase it at the source.
- `reconcile <instanceId>` makes a comparison of this instance's copies of that peer's records with the peer's present state due (see _Restoring or moving the database_ above); it runs once the pull of the peer reaches its live tail. It exits non-zero for a peer this instance never pulled.

### Journal lag

A page serves only entries that no older transaction can still precede, so a write transaction that stays open anywhere on the Postgres server holds back every entry committed after it began. The service checks this every minute and logs a warning while entries have been held back longer than the actor's `convergenceBound`, naming the application whose transaction is open when its role may see it, and one line when the lag is gone. `GET /status/journal` answers the epoch, when the oldest held-back entry was journalled (`heldSince`, null when none is) and how many seconds ago (`lagSec`). `/status` stays the container health check and does not include it.

### Peers on a private network

Requests to peers, their archives and their inboxes, and to the registry, go through the egress
guard: a host that resolves to a private, loopback or link-local address is
refused, also after a redirect. A peer on the same private network (a second
instance of one operator, or a test pair) is reached by naming its host in
`OPENCONDITIONS_EGRESS_ALLOWED_HOSTS`, on each side that reaches the other.
A webhook inbox must otherwise be public https; one on the subscribing peer's
own host (that of its `actorUrl`), named there, may be private and plain http,
like the service's other requests to that host. An inbox on any other host
named there is refused.

### Mutual TLS

A peer with `"mtlsRequired": true` must sign each request and present a verified client certificate. If Caddy verifies that certificate, the peer’s TLS connection must reach Caddy intact. Use a dedicated hostname that bypasses any TLS-terminating CDN, or pass TCP through to Caddy. On a second TLS connection from a CDN, Caddy can verify only the certificate the CDN presents, even if it forwards the right client IP.

Isolate the federation listener so only the verifier can connect. Give Caddy a fixed address on that network, for example `172.18.0.2`, and configure federation with both settings below. Every address in the list can supply a certificate verdict. Trusting a shared subnet would let other containers on it send that header. Leaving the list empty removes the socket address check entirely.

```bash
OPENCONDITIONS_FEDERATION_CLIENT_CERT_HEADER=X-Client-Cert-Sha256
OPENCONDITIONS_FEDERATION_TRUSTED_PROXIES=172.18.0.2
```

Mount the peer CA in Caddy and replace the inbound header on every peer request. This example uses the standalone Compose service name. Under OpenMapX use `openconditions-federation:4300` on the extension network.

```text
maps.example.org {
	tls {
		client_auth {
			mode verify_if_given
			trust_pool file /etc/caddy/peer-ca.pem
		}
	}
	handle /peer/* {
		reverse_proxy federation:4300 {
			header_up X-Client-Cert-Sha256 {http.request.tls.client.fingerprint}
			flush_interval -1
		}
	}
}
```

The `header_up` line replaces any value the client sent. Do not add `header_up -X-Client-Cert-Sha256` to delete it first. Caddy applies that deletion after setting the header, so the service would never see the fingerprint.

When the certificate header is configured, federation refuses to start unless every peer that requires mutual TLS pins its SHA-256 fingerprints in `mtlsFingerprints`. Both `AB:CD:…` and `abcd…` work. Duplicate headers and the fingerprint Caddy sends without a certificate (the SHA-256 of empty input, `e3b0c442…b855`) count as no certificate. A peer requiring one then gets `mtls-required`. Other peers can still connect without a certificate. All authenticated requests still require a signature.

The same proxy list controls `X-Forwarded-For` for anonymous `/peer/outbox` reads. Federation applies the tier 0 budget per client address (per /64 for IPv6). With no list it ignores forwarded addresses, so everyone behind a proxy shares the proxy’s budget. See [running behind reverse proxies](reverse-proxies.md).

For a peer that requires mutual TLS of this instance, set `OPENCONDITIONS_FEDERATION_CLIENT_CERT_FILE` and `OPENCONDITIONS_FEDERATION_CLIENT_KEY_FILE` to the files of a PEM certificate and its key (or give the PEM itself in the variables without `_FILE`). The service then presents that certificate on every request it sends to a peer: its pulls, the comparison of copies, the webhook pushes, the subscription upkeep, the capability refresh and the archive downloads. The registry is fetched without it. The certificate must be one the peer's proxy trusts, and its SHA-256 fingerprint (`openssl x509 -in client.pem -noout -fingerprint -sha256`) is what the other operator pins in `mtlsFingerprints`.

### Deploying it

The image is `ghcr.io/openconditions/federation`, built from `services/federation/Dockerfile` and published with every release. It is registered in the OpenMapX extension (`extension.json`) with `"optional": true`: OpenMapX reviews its grants at install time (access to `postgis` and the dedicated `openconditions_federation` database role) and projects `OPENCONDITIONS_INSTANCE_ID` and `OPENCONDITIONS_SECRETS_KEY` onto it, without starting it on install. The platform also mounts the federation role's connection as the file `DATABASE_URL_FILE` names, so the operator sets no database URL and no key. Because OpenMapX gives a community service no public route, an operator who federates enables `openconditions-federation` in OpenMapX's Services, sets `OPENCONDITIONS_FEDERATION_ENABLED`, the actor and the peers (inline JSON) in its settings, and routes three public paths of the actor's `baseUrl` to it and to the archive.

Running the federation container from a compose file of its own beside OpenMapX is no longer described. It would have to connect as `openconditions_federation`, whose password the platform generates and keeps in host-only state; OpenMapX offers the operator no command to read it out. Standalone deployments, without OpenMapX, run the image with their own role as in section 7.

Enabled under OpenMapX, the service is not reachable from outside without a change by the operator: it publishes no host port, and since it does not ask to be reachable by the platform, OpenMapX's own proxy cannot reach it either. Besides the networks of the platform services it is granted, it joins a network of its own, `openmapx-community-openconditions-federation` in OpenMapX's Compose project (`openmapx_openmapx-community-openconditions-federation` in `docker network ls`), where it answers as `openconditions-federation` on port 4300. The operator's public reverse proxy must join that network, declared `external: true` in the proxy's own compose file (or connected with `docker network connect`), and forward the paths below to `openconditions-federation:4300`; the network exists once OpenMapX has started the service. The extension does not serve the archive: add the server described below to that network.

| Public path                    | Served by                                                                                |
| ------------------------------ | ---------------------------------------------------------------------------------------- |
| `/.well-known/openconditions/` | the federation service, port 4300: the actor document and the declared peers             |
| `/peer/`                       | the federation service: outbox, backfill, subscriptions, stream and inbox                |
| `/archive/`                    | the files of the ingest service's archive directory (`/data/archive` on its data volume) |

The service removes trailing slashes from `baseUrl` before building discovery links and verifying signatures. If you use a prefix such as `https://maps.example.org/conditions`, have the proxy strip just `/conditions` before forwarding. Preserve the remaining path and query exactly. The proxy may rewrite the host. The stream (`/peer/stream`) is server-sent events: the proxy must not buffer it.
With an OpenMapX install, a compose file beside it, in a Compose project of
its own, serves the archive on the federation service's network, where the
public reverse proxy reaches both:

```yaml
services:
  openconditions-archive:
    # A fixed Caddy release, pinned by digest.
    image: caddy:2.10.2-alpine@sha256:4c6e91c6ed0e2fa03efd5b44747b625fec79bc9cd06ac5235a779726618e530d
    restart: unless-stopped
    command: caddy file-server --root /data/archive --listen :8080
    volumes:
      - openmapx-openconditions-ingest-data:/data:ro
    networks: [federation]

networks:
  federation:
    # The federation service's own network in OpenMapX's Compose project.
    name: openmapx_openmapx-community-openconditions-federation
    external: true

volumes:
  openmapx-openconditions-ingest-data:
    # The ingest service's volume, with the openmapx project prefix.
    name: openmapx_openmapx-openconditions-ingest-data
    external: true
```

The archive server reads the ingest service's volume and joins only the federation service's network, which exists once OpenMapX has started the service. Keep it on a fixed Caddy release pinned by digest. The public reverse proxy joins the same network, as above, and routes the paths, for example with Caddy:

```text
maps.example.org {
	handle /.well-known/openconditions/* {
		reverse_proxy openconditions-federation:4300
	}
	handle /peer/* {
		reverse_proxy openconditions-federation:4300 {
			flush_interval -1
		}
	}
	handle_path /archive/* {
		reverse_proxy openconditions-archive:8080
	}
}
```

The network and volume names above are those of an OpenMapX install under its
Compose project `openmapx`; check them with `docker network ls` and
`docker volume ls`. The extension sets the same `OPENCONDITIONS_INSTANCE_ID`
and secrets key on the federation service as on the ingest and contributions
services. Its signing keys live in the database; its volume holds the
registry's verified metadata and a peer's archive files while
they land, up to 32 GiB a file.
