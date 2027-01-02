---
title: Exchange records with another instance
sidebar_label: Connect a peer
description: Set up a federation peer, choose what to read from it, switch where a source comes from and recover after a gap or restore.
---

# Exchange records with another instance

Federation is optional and off by default. Two operators can exchange records directly by verifying each other's public keys. You don't need a central account or [federation registry](federation-registry.md). The project ships no production registry root. Its [root creation tools](federation-registry.md#protect-the-trust-root) are for tests only.

You name the sources you want from a peer. Your instance then reads what holds now of situations, features, offers and readings, and keeps it current. For situations it can also keep the ordered history of changes. A publisher won't relay a third party's records. Check the [licence and attribution](licensing.md) for what you plan to share.

**Before opening public routes**, agree with the other operator on what to exchange, who handles requests to remove data and how to report a compromised key. Sign the appropriate [peering agreement](federation-gdpr.md#sample-peering-agreement). Anyone with access to the routes can read the discovery documents, the public outbox window and the published archive. Limiting what a peer may read doesn't make records private.

## Start with no peers

Start ingest first and keep it running. It maintains the schema and observation partitions. Use the same [instance ID and secrets key](identity.md) across the services. Run **one federation process per database**. A second process waits for the first to release its PostgreSQL session lock. Losing the lock connection stops the service.

- **[Standalone Compose](compose.md).** Stop the previous stack before changing profiles. Add `federation` to `COMPOSE_PROFILES` and set `OPENCONDITIONS_FEDERATION_DATABASE_URL` in `.env` to the connection URL for `openconditions_federation`. If this is a new role, repeat [database setup](database-migrations.md) and restart ingest to grant access. Put the exchange settings below in `federation.env`.
- **[OpenMapX](openmapx.md).** In **Admin → System → Services**, configure the optional `openconditions-federation` service. OpenMapX supplies the role's connection file, instance ID and secrets key. Enter the settings as values in the form, using inline JSON without the single quotes around it. Enable the service when ready.

The actor is the public description of your instance. Replace the example ID, public address, operator, jurisdiction, coverage and licence. The ID must match `OPENCONDITIONS_INSTANCE_ID` exactly.

```dotenv
OPENCONDITIONS_FEDERATION_ENABLED=true
OPENCONDITIONS_FEDERATION_ACTOR='{"instanceId":"nl.example.org","baseUrl":"https://nl.example.org","operator":"Example operator","jurisdiction":"NL","coverage":{"iso3166":["NL"]},"license":"CC-BY-4.0","trustTier":1}'
OPENCONDITIONS_FEDERATION_PEERS='[]'
```

The running build adds the protocol, schemas and filter keys it supports. Outside the OpenMapX form, the actor and peer variables can also name mounted JSON files. Use paths inside the container.

With the standalone profile enabled, start the project and check it locally.

```sh
docker compose up --detach --wait
curl -fsS http://127.0.0.1:4300/status
curl -fsS http://127.0.0.1:4300/.well-known/openconditions/actor.json
```

Look for `"federation":true`, the expected actor URL in `id`, your `instanceId` and at least one `publicKey`. A healthy service can still have federation disabled. In that case discovery and exchange routes return `404`.

## Deploying it

Route these paths under the actor's public `baseUrl`. See the [reverse proxy examples](reverse-proxies.md). For a prefix such as `https://maps.example.org/conditions`, strip only `/conditions` before forwarding. Preserve the remaining path and query verbatim for signature verification.

| Public path                    | Destination                                                                                                                                                                               |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/.well-known/openconditions/` | Federation, port 4300. Serves `actor.json` and `peers.json`.                                                                                                                              |
| `/peer/`                       | Same service. Keep the health and diagnostics routes internal.                                                                                                                            |
| `/archive/`                    | A separate static server for the [published GeoParquet files](archive.md). To serve them elsewhere, set `OPENCONDITIONS_FEDERATION_ARCHIVE_URL` to the public base URL of that directory. |

In standalone Compose the upstream is `federation:4300` on its private network, or `127.0.0.1:4300` from the host. Serve only completed archive files from `/data/archive` on the primary ingest volume. **Never expose `/data` itself**. It also contains raw source data and service state.

### OpenMapX network and archive

OpenMapX doesn't publish a host port or route to this service. Start it, then use `docker network ls` and `docker volume ls` to verify the actual network and ingest volume names. The example assumes an OpenMapX Compose project named `openmapx`.

Connect your public proxy to the federation network as an external network. Add this archive server in a separate Compose project. Keep the image pinned to a reviewed digest. The server needs read-only access to the archive. Restrict its file root to `/data/archive` and don't publish its port.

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

For example, route requests from the public Caddy proxy to both services on that network. Replace the hostname with your actor's host.

```text
maps.example.org {
	handle /.well-known/openconditions/* {
		reverse_proxy openconditions-federation:4300
	}
	handle /peer/* {
		encode zstd gzip
		reverse_proxy openconditions-federation:4300
	}
	handle_path /archive/* {
		reverse_proxy openconditions-archive:8080
	}
}
```

The `encode` line compresses what peers and readers of the journal get, readings to about an eighth. The service itself doesn't compress. Signatures and digests are of the JSON before compression, so they still hold. With another proxy, turn compression on for `application/json` under `/peer/` and leave the request uncompressed.

## Pin the peer and choose what to read

1. Exchange each operator's instance ID, full actor URL and `publicKeyMultibase` values over an authenticated channel, such as signed email. Record all three together. A hostname can differ from the instance ID.
2. Check the public actor against this information. Discovery is unsigned. Never accept a changed pin just because it appears there.
3. Add a peer record at **both** ends. In `OPENCONDITIONS_FEDERATION_PEERS` use a JSON array like the one below. Replace the example test key with the verified key. Never reuse a pin for two peers or add yourself.
4. Give the peer the [trust tier](federation-protocol.md#3-trust) you intend to grant it. Your peer decides what tier you get. Only the instance that reads needs `receive` in a one-way exchange.

```json
[
  {
    "instanceId": "de.example.org",
    "actorUrl": "https://de.example.org/.well-known/openconditions/actor.json",
    "pinnedKeys": ["z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK"],
    "trustTier": 1,
    "receive": [
      {
        "source": "de-autobahn-events",
        "coverage": { "situation": "events" },
        "kinds": ["closure", "incident"]
      }
    ]
  }
]
```

Apply the settings on both sides. For Compose, put the array on one line in single quotes and run `docker compose up --detach --wait federation`. The example reads the closures and incidents of one source and keeps their history of changes.

### Select a source

Each entry of `receive` names one source of the peer and what you want of it. Ask the other operator for the source IDs, or look them up in the peer's public [`/sources`](api.md) list.

| Field             | Use                                                                                                               |
| ----------------- | ----------------------------------------------------------------------------------------------------------------- |
| `source`          | The source ID at the peer                                                                                         |
| `coverage`        | The record classes, each with `current` or `events`. For example `{"feature":"current","observation":"current"}`. |
| `properties`      | Required for `observation`. For example `["traffic.speed"]`.                                                      |
| `kinds`           | Limit situations, features and offers to these kinds                                                              |
| `area`            | Limit to `[west, south, east, north]` in degrees                                                                  |
| `minEvidenceTier` | For the source `crowd`, the weakest evidence to accept. Default `corroborated`.                                   |
| `aliases`         | Other IDs the same source has here. They share its origin.                                                        |

One peer can have up to 500 entries under `receive`, 400,000 bytes together. The service refuses to start with more. For readings of a dense source, such as the speeds of a national road network, set an `area` and keep to the [recommended size](capacity.md#choose-how-much-to-read-from-a-peer).

To limit what a peer can read from you, add `"offer": {"sources": ["nl-ndw-flow"]}` to its record. Without `offer` it can ask for every source whose terms allow redistribution. Restricted sources are never offered.

To offer only part of a source, put it under `offer.selections` instead of `offer.sources`. This example lets the peer display current traffic speeds within the stated box.

```json
{
  "offer": {
    "selections": [
      {
        "source": "nl-ndw-flow",
        "coverage": { "observation": "current" },
        "properties": ["traffic.speed"],
        "area": [4, 51, 5, 53],
        "uses": ["display"]
      }
    ]
  }
}
```

Each request must fit one selection in full. A peer can ask for a smaller area or fewer properties. It cannot combine the area of one selection with the uses of another. If you omit `uses`, the peer can only display the data. A selection can allow `alerts` too. A peer can ask for current records when you offer events. Check the peer's grants after applying the settings. If a request exceeds the offer, narrow it on the receiving side. The offer controls what this peer reads under a grant. The [public journal](federation-protocol.md#6-the-public-journal) and public downloads stay open to everyone.

### Know what is guaranteed

- **`current`** gives you what holds now. You may never see a value that came and went between two reads.
- **`events`** also gives you each change the publisher keeps, in order. Situations have them by default. The publisher can [add features and offers](configuration.md#storage-and-retention). Readings have no events.
- **Live routing isn't offered.** Received records appear in the [read API](api.md) and in the SQL functions below. They stay out of traffic tiles, segment speeds, road closures for routing and the [TraFF](traff.md) and [CIFS](cifs.md) feeds.

A publisher refuses what it can't keep, and the log names the reason. Received records stay separate from your own. They don't enter your readings' history, averages, fused values, crowd evidence or archive, and you never pass them on.

### Know how soon a change arrives

The service asks when the peer's source is due for its next poll, so most changes arrive seconds after the peer has stored them. These times run from the peer's commit to the moment your readers see the change, while both are in contact.

| What changes                                                   | Usually    | At most    |
| -------------------------------------------------------------- | ---------- | ---------- |
| A source polled every minute or two                            | 2 seconds  | 5 seconds  |
| The same, if the peer's poll takes longer than three seconds   | 12 to 28 s | 15 to 30 s |
| A source polled daily, by its daily poll                       | 2 seconds  | 5 seconds  |
| A crowd report, or its end                                     | 8 seconds  | 20 seconds |
| A record the peer's operator withdraws or erases between polls | 2 minutes  | 4 minutes  |

A lost answer adds about 2 seconds to a check and 10 to 15 seconds to a page. Add the time the peer itself needs to learn of a change, which is up to one of its polling intervals.

### Check the first exchange

Use your own public URL in the first command.

```sh
curl -fsS https://nl.example.org/.well-known/openconditions/peers.json
docker compose logs federation
docker compose exec federation node dist/admin.js received
```

The peer list includes pins and any configured certificate fingerprints. It omits what you receive and offer.

Look for `de-autobahn-events of de.example.org granted` in the log. The last command then prints a line such as this one.

```text
de-autobahn-events from de.example.org: current, 412 records, read 2026-09-06T10:02:11.000Z, source polled 2026-09-06T10:01:40.000Z
```

`pending` means the subscriber is waiting for a read. This can happen on first contact, while a publisher rebuilds a source, or after an erasure that other records may have referred to. The grant's records and events stay hidden until the read succeeds. Once `received` shows `current`, check for a known record in your [read API](api.md).

If the log says `refused` or `not read`, act on the reason it gives. `refused (not_published)` can mean that the source hasn't published anything yet. The service asks again after a minute, and after ten minutes for other refusals. If it says `capabilities of … not refreshed`, compare both pins, the public URL and proxy path, and the clocks.

### Choose or switch the origin of a source

A source has one origin at a time, either your own collection or one named peer. If you don't collect a source and nobody chose otherwise, the peer named in `receive` becomes its origin. If you do collect it, your collection stays the origin until you say otherwise.

1. Name the source under `receive` of the new peer and remove it from any other. The service refuses to start if two peers name the same source.
2. Run `node dist/admin.js origin <sourceId> <instanceId>`, or `local` in place of the instance ID to go back to your own collection. Add `--alias <otherId>` for each other ID the source has here.
3. Restart federation to apply the changed peer record.

The origin also decides who fetches the source and who passes it on. With the command, your instance stops or resumes polling the publisher, including requests already under way, and an approved feed shows as `received` while a peer supplies it. Peers that had the source from you lose it when you hand it over.

Run `node dist/admin.js received` after the restart. The new peer takes over the display only when every selection for the source has a current grant and a complete read that the subscriber can keep up to date. If `received` reports missing grants or says `waiting for all selected scopes before display`, check the log for refusals. To accept less coverage, narrow `receive` explicitly and restart federation. If everything that remains has been read, the next successful check completes the switch. A source with records `not taken` is not switched to either. Check for a known record from the new peer in the read API.

When you switch back to local collection, `origin` and `received` name each approved bulk feed that still needs a complete poll. This includes other IDs for the same source. If a feed is `paused`, [check its pause version and resume it](feeds.md#change-or-stop-a-feed). If it is `unused`, [choose a use it can serve](capacity.md#collect-a-feed-for-routing-only). You can deselect a feed you no longer need. Keep at least one local feed running. After the next complete polls, check that the wait has cleared and that a known record in the API names your instance in `provenance.instanceId`.

Records from the previous origin remain visible only while they are still permitted and current. Nothing extends their deadlines during the switch, so they can run out first. If you move from one peer to another, removing the source from the old peer's `receive` hides its records when the service restarts. Expect a gap until the new peer has been read.

**The service never switches by itself.** If the chosen peer fails, withdraws the source or denies it, the source stays empty. Your own stored records and their history stay in the database whichever origin you choose.

One publisher's data can arrive under two different source IDs. `received` and the log name pairs that `may be one source`, because they share a product and operator or because the peer says so. What a peer calls its source never changes an origin here. Choose one origin for both, with `--alias`, or the same event can appear twice. Crowd reports are each instance's own and need no choice, so you can receive `crowd` from several peers. Neither `crowd` nor your fused records can be an alias.

## Read what you receive in SQL

The [read API](api.md) includes received records beside your own. In SQL, use the functions `conditions.peer_situations(now())`, `peer_features(now())`, `peer_offers(now())` and `peer_readings(now())`. They check the grant, the chosen origin, the record's deadline and your local policy under every alias. The default is display for the operator. Name another use as the second argument, as in `conditions.peer_readings(now(), 'alerts')`, when you read for that use. For public display use a third argument, as in `conditions.peer_features(now(), 'display', 'share')`. The `peer_` tables also contain records that no longer apply. Keep direct table access for administration.

For history, use `conditions.peer_events(now())` and `conditions.peer_event_gaps(now())` with the same optional use and purpose. Order events by `grant_ref`, `version` and `ordinal`. Give history readers permission to execute these functions and keep the underlying tables private. Events require permission to retain history and expire after 37 days. A gap with the reason `refused` marks an event that this instance didn't keep.

## When a peer falls behind

- **The peer doesn't answer.** What you received stays visible, each record until its own deadline, but no longer than an hour after the peer last answered a check. `freshness.expiresAt` never states a later time. This also holds if your own federation service is down. `received` then says `hidden until the peer answers a check again`. The first answer shows the records again, and the service reads only what changed. **A record that the peer erases or denies during the outage stays visible to you until then, at most for that hour.** While the two are in contact it takes minutes.
- **A renewal or a page fails.** The service waits 10 seconds and doubles the wait up to ten minutes before jitter. It resumes from the page it reached. Other selections can continue. Until a page is read, `received` ends the line of the source with `changes not read since` the time of the first failure and the reason, such as `/peer/current was not answered in full within 30 s`. What you already hold stays visible until its own deadlines. If that lasts, check the connection and the load of the peer, or select less. A page with a record of another source, class or instance is refused as a whole and asked for again in the same way. The log names the record. Tell the peer's operator.
- **A source isn't shown because of its deadlines.** Before a selection is first shown, and before a switch of origin, the service checks that every record would outlast one lost answer. If not, the log says that the source `was released`, `received` shows `closed (too_late)`, and the service tries again in ten minutes. This happens if the peer's source is silent at that moment, or if it renews its records too close to their end. Ask the peer's operator to poll more often or to let records last longer. Once a selection is shown, a record that misses its renewal ends by itself and the rest stays.
- **Records disappear.** A received record lasts only while the publisher's polls of its source carry it. Once the publisher stops reaching its source, a situation, feature or offer without an earlier end of its own lapses after an hour, or a little over two polling intervals of the endpoint it comes from if that is longer. Readings lapse after 30 minutes, or likewise a little over two intervals. The publisher's own readers stop showing them at the same time. A poll extends only the kind of record it read. `source polled` in `received` shows the last accepted poll. Contact with the peer alone doesn't extend anything.
- **Events are missing.** `gaps in its events` counts the stretches the publisher named. The reasons are in [the protocol](federation-protocol.md#events). If `received` says `local policy excludes event history`, check permission to retain history under every alias. The service deletes old events and stops fetching them while retention is forbidden. When permission returns it can recover only what the publisher still offers. Current records remain available where permitted.
- **Records were not taken.** Everything else in the source is shown. `received` counts what is left out as `not taken`, and the log names one record and the reason, such as a schema this build doesn't have. Update the older instance. After its restart the service reads such a source completely once more. If the peer was updated first, this happens by itself once the service has read from the peer's actor document what it runs now, which it does every hour. Records `too large for it to send` exceed 900,000 bytes, and only the publisher can change that.
- **The history begins in the future.** The log says that the peer's `clock was ahead when it began`. The service refuses its answers until that instant. Ask the peer's operator to correct the clock and start a [new history](#restoring-or-moving-the-database).
- **The peer doesn't know what it gave out.** It lost the key or the state its page tokens depend on. The service reads the source whole again, and waits longer each time it happens in a row. Tell the peer's operator.
- **Two installations answer as one peer.** The log says `two installations run as <peer>, and this one is the earlier`. The publisher was restored or moved and its old installation still runs. The service keeps what the newer one sent and refuses the older. Ask the operator to stop it.
- **You refuse a peer's requests.** The log then has a line `refused a request` with the `peer` and the `reason`. `rate-limited` means that the peer asks for more than its [tier](federation-protocol.md#3-trust) allows. `bad-signature` and `replayed` only say whose key the request names. Anyone can send one. If they come from the peer itself, compare its public URL, proxy path and clock with yours.
- **The source's terms changed.** The publisher issues a new grant and the source is read again from the start. If it withdrew its rights, the received records and events are deleted. A change to your own permitted uses or a block on the peer also retires the grant. Restoring permissions or unblocking the peer requires a fresh grant and a complete read.

## Operator commands

Run commands in the federation container. For example, in standalone Compose use the following read-only check.

```sh
docker compose exec federation node dist/admin.js blocked
```

In a built checkout, use `pnpm --filter @openconditions/federation-api federation-admin blocked`. The command needs the federation role's `DATABASE_URL` or `DATABASE_URL_FILE` and the sealed `OPENCONDITIONS_INSTANCE_ID`. It exits nonzero on invalid arguments or failure.

| Arguments after `node dist/admin.js`                           | Effect                                                                                                                                                                                                                       |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `received`                                                     | Show each source read from a peer, how far it got, what is missing and pairs that may be one source.                                                                                                                         |
| `granted`                                                      | Show what peers were granted here.                                                                                                                                                                                           |
| `origin <sourceId> <instanceId or local> [--alias <sourceId>]` | [Choose where a source comes from](#choose-or-switch-the-origin-of-a-source).                                                                                                                                                |
| `block <instanceId> [--reason <text>]`                         | Stop signed exchange with this peer in both directions and hide everything received from it. Public access remains. The local block records `federation-admin` as the operator. Include a reference in the reason if needed. |
| `blocked` or `unblock <instanceId>`                            | List blocks or lift one.                                                                                                                                                                                                     |
| `erase <class> <recordId>`                                     | [Erase a situation, feature or offer](federation-gdpr.md) with everything about it and keep it out from then on.                                                                                                             |
| `lift <recordId>`                                              | End an erasure, so that the record may come back. If a peer publishes it, its source is read again after the next check. Its history stays gone.                                                                             |

## Keys and rotation

The first enabled start creates an Ed25519 key. The database holds its private half encrypted with `OPENCONDITIONS_SECRETS_KEY`. Preserve that secret separately. [Losing it](identity.md) can require replacing the signing identity and exchanging pins again.

Keys last six months. Within 30 days of expiry the service publishes an endorsed successor alongside the old key. It waits seven days before signing with the new one. Peers learn successors during actor refresh and trust them only while the original pin remains trusted. A peer that missed the rotation may need a new authenticated key exchange. For suspected compromise, block the peer, notify the operator and review all pin sources, including the registry, before resuming.

## Restoring or moving the database

Follow the [backup and restore procedure](backup-restore-upgrade.md). A [restored setup](backup-restore-upgrade.md#restore-the-setup) brings back the signing key, blocks, chosen origins and erasures. Set the actor and peers again in the service's configuration. Federation waits until the instance is resumed. After a physical restore or a snapshot of the server, [hold the instance yourself](backup-restore-upgrade.md#hold-the-instance-yourself) before any service starts. Otherwise federation can go on with a history that your peers have already read further. Keep services and public routes offline while checking the restored data. Repeat erasures, blocks and [origin choices](#choose-or-switch-the-origin-of-a-source) made after the backup. A subscriber remembers an erasure for 400 days and then can't protect against a publisher that restored the data.

- **Registry.** Preserve `/data/registry` separately. OpenMapX excludes this volume from managed backups. Restore the latest trusted cache. If it's gone, verify the current root and metadata versions out of band before starting with a fresh cache. See [registry recovery](federation-registry.md#if-verification-fails).
- **Journal.** Cursors belong to a database history, called an epoch. Federation starts a new one after every restore that [holds the instance](backup-restore-upgrade.md#hold-the-instance-yourself), also after a rollback in place. It also does so by itself if the database is a different one, transaction IDs went backwards or the timeline changed, as far as the permissions of its database role let it see that. To request a new epoch yourself, run `DELETE FROM conditions.federation_journal;` before starting federation. Keep `conditions.federation_outbox` intact.
- **Startup.** Look for `journal epoch <epoch> started: <reason>`. Possible reasons include `requested`, `database-replaced`, `transaction-ids-went-back` and `timeline-changed`. A new epoch empties the journal and starts a new history for every source. Your peers delete what they received of the former one, get new grants and read each source again from the start.

A subscriber needs no command after its publisher was restored. It deletes what it held, its events included, because the publisher can no longer say what was erased of it. Then it reads each source again. After a restored setup, the publisher gives a source again only once it has read it completely. A restored **subscriber** keeps its erasure digests. It asks for new grants and reads each source and its available history again, even if the publisher hasn't changed. Until a publisher answers, its records stay hidden. Check `received` on both sides once traffic resumes.

## Journal lag

The [public journal](federation-protocol.md#6-the-public-journal) waits for every open write transaction on the PostgreSQL server. What peers read under their grants doesn't. Check `GET /status/journal` on the internal listener. `heldSince` is null when no entries are held back. The service checks once a minute and warns when `lagSec` exceeds five minutes. Look for a long-running write transaction anywhere on the server. The log names the application when permissions allow. `/status` can stay healthy throughout.

## Database connections

For a dedicated deployment, `OPENCONDITIONS_DB_POOL_MAX` defaults to four connections, plus one separate lock connection. Allow room for the admin command. `OPENCONDITIONS_SCHEMA_WAIT_TIMEOUT_MS` defaults to 300000 per startup wait. It makes two fewer pages at a time than it has connections, so small requests always find one. If you receive anything from a peer, or hold something of one, one of the connections is kept for asking them. **With many subscribers, raise `OPENCONDITIONS_DB_POOL_MAX`**, for example to 10 for eight pages at a time. Subscribers of a source ask for its changes at the same moment, and with two pages at a time the last of them waits longest. Leave the role enough connections, and the host a processor core for every page or two. OpenMapX keeps the number at four.

## Peers on a private network

The service checks each destination and redirect, including registry hosts. To allow a private peer, add only the required hostnames to `OPENCONDITIONS_EGRESS_ALLOWED_HOSTS` on each calling side, separated by commas. Other private, loopback and link-local addresses are refused.

`OPENCONDITIONS_FETCH_TIMEOUT_MS` defaults to 60000 for ordinary requests and `OPENCONDITIONS_MAX_REDIRECTS` to five.

## Mutual TLS

A peer with `"mtlsRequired": true` must sign each request and present a verified client certificate. If Caddy verifies that certificate, the peer’s TLS connection must reach Caddy intact. Use a dedicated hostname that bypasses any TLS-terminating CDN, or pass TCP through to Caddy. On a second TLS connection from a CDN, Caddy can verify only the certificate the CDN presents, even if it forwards the right client IP.

Isolate the federation listener so only the verifier can connect. Give Caddy a fixed address on that network, for example `172.18.0.2`, and configure federation with both settings below. Every address in the list can supply a certificate verdict. Trusting a shared subnet would let other containers on it send that header. With the header set and the list empty, the service refuses to start.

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
		encode zstd gzip
		reverse_proxy federation:4300 {
			header_up X-Client-Cert-Sha256 {http.request.tls.client.fingerprint}
		}
	}
}
```

The `header_up` line replaces any value the client sent. Do not add `header_up -X-Client-Cert-Sha256` to delete it first. Caddy applies that deletion after setting the header, so the service would never see the fingerprint.

When the certificate header is configured, federation refuses to start unless every peer that requires mutual TLS pins its SHA-256 fingerprints in `mtlsFingerprints`. Both `AB:CD:…` and `abcd…` work. Duplicate headers and the fingerprint Caddy sends without a certificate (the SHA-256 of empty input, `e3b0c442…b855`) count as no certificate. A peer requiring one then gets `mtls-required`. Other peers can still connect without a certificate. All authenticated requests still require a signature.

The same proxy list controls `X-Forwarded-For` for anonymous `/peer/outbox` reads. Federation applies the tier 0 budget per client address (per /64 for IPv6). With no list it ignores forwarded addresses, so everyone behind a proxy shares the proxy’s budget. See [running behind reverse proxies](reverse-proxies.md).

For a peer that requires mutual TLS of this instance, set `OPENCONDITIONS_FEDERATION_CLIENT_CERT_FILE` and `OPENCONDITIONS_FEDERATION_CLIENT_KEY_FILE` to the files of a PEM certificate and its key (or give the PEM itself in the variables without `_FILE`). Use each value in only one form. Restart the service to pick up a new certificate. Missing or mismatched pairs prevent startup. The service presents that certificate on every request it sends to a peer, but not to another host the peer redirects to. The registry is fetched without it. The certificate must be one the peer's proxy trusts, and its SHA-256 fingerprint (`openssl x509 -in client.pem -noout -fingerprint -sha256`) is what the other operator pins in `mtlsFingerprints`.
