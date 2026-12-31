---
title: Exchange records with another instance
sidebar_label: Connect a peer
description: Set up a federation peer, verify the first subscription and recover from a missed update or database restore.
---

# Exchange records with another instance

Federation is optional and off by default. Two operators can exchange records directly by verifying each other's public keys. You don't need a central account or [federation registry](federation-registry.md). The project ships no production registry root. Its [root creation tools](federation-registry.md#protect-the-trust-root) are for tests only.

Each publisher sends its own eligible situations. It sends features and offers only if its operator [gives them events](configuration.md#storage-and-retention). Changes to readings aren't sent. Read them from the publisher's [API](api.md) or [archive](archive.md). A publisher won't relay a third party's records. Check the [licence and attribution](licensing.md) for what you plan to share.

**Before opening public routes**, agree with the other operator on what to exchange, who handles requests to remove data and how to report a compromised key. Sign the appropriate [peering agreement](federation-gdpr.md#sample-peering-agreement). Anyone with access to the routes can read the discovery documents, the public outbox window and the published archive. A subscription filter doesn't make records private.

## Start with no peers

Start ingest first and keep it running. It maintains the schema and observation partitions. Use the same [instance ID and secrets key](identity.md) across the services. Run **one federation process per database**. A second process waits for the first to release its PostgreSQL session lock. Losing the lock connection stops the service.

- **[Standalone Compose](compose.md).** Stop the previous stack before changing profiles. Add `federation` to `COMPOSE_PROFILES` and set `OPENCONDITIONS_FEDERATION_DATABASE_URL` in `.env` to the connection URL for `openconditions_federation`. If this is a new role, repeat [database setup](database-migrations.md) and restart ingest to grant access. Put the exchange settings below in `federation.env`.
- **[OpenMapX](openmapx.md).** In **Admin → System → Services**, configure the optional `openconditions-federation` service. OpenMapX supplies the role's connection file, instance ID and secrets key. Enter the settings as values in the form, using inline JSON without the single quotes around it. Enable the service when ready.

The actor is the public description of your instance. Replace the example ID, public address, operator, jurisdiction, coverage and licence. The ID must match `OPENCONDITIONS_INSTANCE_ID` exactly.

```dotenv
OPENCONDITIONS_FEDERATION_ENABLED=true
OPENCONDITIONS_FEDERATION_ACTOR='{"instanceId":"nl.example.org","baseUrl":"https://nl.example.org","operator":"Example operator","jurisdiction":"NL","coverage":{"iso3166":["NL"]},"license":"CC-BY-4.0","trustTier":1,"capabilities":{"convergenceBound":300}}'
OPENCONDITIONS_FEDERATION_PEERS='[]'
```

`convergenceBound` is the number of seconds before the service warns about journal lag. The running build supplies the supported protocol, schemas, wire formats, delivery modes and filter keys. Don't configure those capabilities, `maxEventRate` or actor-wide `mtlsRequired`. Outside the OpenMapX form, the actor and peer variables can also name mounted JSON files. Use paths inside the container.

With the standalone profile enabled, start the project and check it locally.

```sh
docker compose up --detach --wait
curl -fsS http://127.0.0.1:4300/status
curl -fsS http://127.0.0.1:4300/.well-known/openconditions/actor.json
```

Look for `"federation":true`, the expected actor URL in `id`, your `instanceId` and at least one `publicKey`. A healthy service can still have federation disabled. In that case discovery and exchange routes return `404`.

## Deploying it

Route these paths under the actor's public `baseUrl`. See the [reverse proxy examples](reverse-proxies.md). For a prefix such as `https://maps.example.org/conditions`, strip only `/conditions` before forwarding. Preserve the remaining path and query verbatim for signature verification. Don't buffer `/peer/stream`.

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
		reverse_proxy openconditions-federation:4300 {
			flush_interval -1
		}
	}
	handle_path /archive/* {
		reverse_proxy openconditions-archive:8080
	}
}
```

## Pin the peer and subscribe

1. Exchange each operator's instance ID, full actor URL and `publicKeyMultibase` values over an authenticated channel, such as signed email. Record all three together. A hostname can differ from the instance ID.
2. Check the public actor against this information. Discovery is unsigned. Never accept a changed pin just because it appears there. An older 0.3 actor may omit `instanceId`, in which case confirm it directly with the operator.
3. Add a peer record at **both** ends. In `OPENCONDITIONS_FEDERATION_PEERS` use a JSON array like the one below. Replace the example test key with the verified key. Never reuse a pin for two peers or add yourself.
4. Give the peer the [trust tier](federation-protocol.md#3-trust) you intend to grant it. Your peer decides what tier you get. Only the receiving instance needs `pull` in a one-way exchange.

```json
[
  {
    "instanceId": "de.example.org",
    "actorUrl": "https://de.example.org/.well-known/openconditions/actor.json",
    "pinnedKeys": ["z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK"],
    "trustTier": 1,
    "pull": { "filter": { "classes": ["situation"], "kinds": ["closure", "incident"] } }
  }
]
```

Apply the settings on both sides. For Compose, put the array on one line in single quotes and run `docker compose up --detach --wait federation`. The example asks for closures and incidents. The service creates a pull subscription at the peer and reads its journal about every 30 seconds.

### Check the first exchange

Use your own public URL in these commands.

```sh
curl -fsS https://nl.example.org/.well-known/openconditions/peers.json
curl -fsS 'https://nl.example.org/peer/outbox?limit=1'
docker compose logs federation
```

The peer list includes pins and any configured certificate fingerprints. It omits pull and push filters. The unsigned outbox request checks the public route only. An empty `orderedItems` array is normal when nothing eligible changed within the public window.

Look for `pull subscription at de.example.org created` on the subscriber, then check for a known eligible record from the publisher in the subscriber's [read API](api.md). If the logs say `capabilities of … not refreshed` or `pull subscription at … not kept`, compare both pins, the public URL and proxy path, clocks, advertised delivery modes and [filter requirements](federation-protocol.md#7-subscriptions). The service retries after a minute, doubling the interval to at most an hour.

A new or returning subscriber may have to download the publisher's archive before reading live changes. Allow space in `TMPDIR` (`/data` in the supplied containers) for files of up to 32 GiB each. Even a narrow filter can require all four files. The service checks their sizes and hashes against a signed page and allows an hour per file. It imports each snapshot at most once and waits at least a day between imports.

### Add push or change a filter

Keep a pull for completeness. For quicker delivery, add `subscribe` alongside `pull` in the peer record. This example asks the peer to push matching priority changes to `<baseUrl>/peer/inbox`.

```json
{
  "subscribe": {
    "filter": { "classes": ["situation"], "kinds": ["closure", "incident"] },
    "priorityOnly": true
  }
}
```

A webhook needs a bounded filter. Use `sourceLiveness: true` to learn when a source was last polled, so copies without an expiry stay current. When filtering by `properties`, also name the `kinds` you want. Duplicate pull and push deliveries don't create two copies.

Subscriptions last 30 days. Hourly upkeep creates missing subscriptions, repairs disabled pushes and renews leases with 15 days or less left. Removing `subscribe` locally stops upkeep but leaves the remote lease. Arrange termination with the publisher or send a [signed subscription delete](federation-protocol.md#7-subscriptions).

Filters apply from the saved cursor. To recover unchanged situations, features and offers after widening a filter, include them in `pull.filter`, wait for a successful pull and request `reconcile`. It can't reconstruct skipped history.

## Operator commands

Run commands in the federation container. For example, in standalone Compose use the following read-only check.

```sh
docker compose exec federation node dist/admin.js blocked
```

In a built checkout, use `pnpm --filter @openconditions/federation-api federation-admin blocked`. The command needs the federation role's `DATABASE_URL` or `DATABASE_URL_FILE` and the sealed `OPENCONDITIONS_INSTANCE_ID`. It exits nonzero on invalid arguments or failure.

| Arguments after `node dist/admin.js`   | Effect                                                                                                                                                                                                    |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `block <instanceId> [--reason <text>]` | Stop signed exchange with this peer in both directions. Earlier copies and public access remain. The local block records `federation-admin` as the operator. Include a reference in the reason if needed. |
| `blocked` or `unblock <instanceId>`    | List blocks or lift one.                                                                                                                                                                                  |
| `reconcile <instanceId>`               | Schedule a comparison after the next catch-up. Fails if this instance has never pulled the peer.                                                                                                          |
| `erase <class> <recordId>`             | [Erase a situation, feature or offer](federation-gdpr.md). This removes content and revision history.                                                                                                     |

## Keys and rotation

The first enabled start creates an Ed25519 key. The database holds its private half encrypted with `OPENCONDITIONS_SECRETS_KEY`. Preserve that secret separately. [Losing it](identity.md) can require replacing the signing identity and exchanging pins again.

Keys last six months. Within 30 days of expiry the service publishes an endorsed successor alongside the old key. It waits seven days before signing with the new one. Peers learn successors during actor refresh and trust them only while the original pin remains trusted. A peer that missed the rotation may need a new authenticated key exchange. For suspected compromise, block the peer, notify the operator and review all pin sources, including the registry, before resuming.

## Restoring or moving the database

Follow the [backup and restore procedure](backup-restore-upgrade.md). Keep services and public routes offline while checking the restored data. Repeat erasures and blocks made after the backup. A subscriber's 30-day erasure record cannot permanently protect against a publisher restoring deleted data.

- **Registry.** Preserve `/data/registry` separately. OpenMapX excludes this volume from managed backups. Restore the latest trusted cache. If it's gone, verify the current root and metadata versions out of band before starting with a fresh cache. See [registry recovery](federation-registry.md#if-verification-fails).
- **Journal.** Cursors belong to a database history, called an epoch. A restore to a different database, transaction IDs going backwards or a timeline change normally starts a new epoch. Detection depends on the database role's permissions. After an in-place physical rollback, or if you can't rely on detection, run `DELETE FROM conditions.federation_journal;` in the restored database before starting federation. Keep `conditions.federation_outbox` intact.
- **Startup.** Look for `journal epoch <epoch> started: <reason>`. Possible reasons include `requested`, `database-replaced`, `transaction-ids-went-back` and `timeline-changed`. A new epoch resets push cursors, keeps delete entries and journals the current records again. Subscribers seeing a changed epoch or `cursorAhead` read from the beginning.

A replay can't tell a subscriber what disappeared during a rollback. A long absence can also outlast the 37-day journal. After a reset, a page beyond the live window or a first answer in 30 days, a pulling subscriber compares its copies with the [publisher's current state](federation-protocol.md#the-publishers-record-state). The latter two triggers avoid repeating a recent comparison. The check starts at the live tail and needs protocol 0.3 or later.

Look for `reconcile of <peer>` in the subscriber's logs. The service saves its progress after each page. It can replace a copy with a lower revision, apply a missed erasure or withdraw a record the publisher no longer knows. It leaves concurrent local changes and locally rejected or superseded copies alone. Check any refused records and ask push-only peers to arrange a pull and comparison.

## Journal lag

Check `GET /status/journal` on the internal listener. `heldSince` is null when no entries are held back. If `lagSec` exceeds `convergenceBound`, look for a long-running write transaction anywhere on the PostgreSQL server. The log names the application when permissions allow. The service checks once a minute. `/status` can stay healthy throughout.

For a dedicated deployment, `OPENCONDITIONS_DB_POOL_MAX` defaults to two connections, plus one separate lock connection. Allow room for the admin command. `OPENCONDITIONS_SCHEMA_WAIT_TIMEOUT_MS` defaults to 300000 per startup wait. `OPENCONDITIONS_DB_WRITE_BATCH_SIZE` accepts 1 through 1000 and defaults to 1000.

## Peers on a private network

The service checks each destination and redirect, including archive and registry hosts. To allow a private peer, add only the required hostnames to `OPENCONDITIONS_EGRESS_ALLOWED_HOSTS` on each calling side, separated by commas. Other private, loopback and link-local addresses are refused. Webhook inboxes normally require public HTTPS. The private HTTP exception only applies to an allowed host matching the subscriber's actor host.

`OPENCONDITIONS_FETCH_TIMEOUT_MS` defaults to 60000 for ordinary requests and `OPENCONDITIONS_MAX_REDIRECTS` to five. Archive downloads have their own timeout.

## Mutual TLS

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

For a peer that requires mutual TLS of this instance, set `OPENCONDITIONS_FEDERATION_CLIENT_CERT_FILE` and `OPENCONDITIONS_FEDERATION_CLIENT_KEY_FILE` to the files of a PEM certificate and its key (or give the PEM itself in the variables without `_FILE`). Use each value in only one form. Restart the service to pick up a new certificate. Missing or mismatched pairs prevent startup. The service presents that certificate on every request it sends to a peer: its pulls, the comparison of copies, the webhook pushes, the subscription upkeep, the capability refresh and the archive downloads. The registry is fetched without it. The certificate must be one the peer's proxy trusts, and its SHA-256 fingerprint (`openssl x509 -in client.pem -noout -fingerprint -sha256`) is what the other operator pins in `mtlsFingerprints`.
