---
title: Use OpenConditions with OpenMapX
description: Choose local services or a remote API, install the extension and verify the source used on the map.
---

# Use OpenConditions with OpenMapX

OpenMapX can route without OpenConditions. Install the extension if you want observations such as road closures, charger status or weather warnings. Both modes install code in the OpenMapX API and browser.

| You need                                                           | Choose                                     |
| ------------------------------------------------------------------ | ------------------------------------------ |
| Your own feeds, reports, traffic-flow tiles or federation          | [Local services](#run-local-services)      |
| Public observations from a trusted operator without running ingest | [Remote reads](#read-another-servers-data) |

The extension in this checkout requests stored data for both local and remote reads, including searches, later pages and opening a result. Its pinned OpenMapX SDK provides result exclusions but cannot tell the extension which searches and publishers the user authorised. Even with a local operator token, the extension cannot start an [interactive lookup](api.md#when-a-read-contacts-a-publisher). An expired result may disappear until a trusted client refreshes it.

For local-only use, keep `remoteEndpoint` empty and avoid loading external media such as camera images. A remote OpenConditions server receives the query even with `acquisition=stored`. Loading an image can also contact its host separately.

Run the commands as the instance owner in the OpenMapX instance directory with its API running. Check `openmapx ext preview --help` for `--skip-service`. If it's missing, see [older hosts](#older-hosts).

## Run local services

Choose a [permanent instance ID](identity.md). Keep `remoteEndpoint` empty. Ingest starts without a feed and contacts no publisher until you [approve one](feeds.md#approve-feeds). The published 0.12.0 services predate this. They poll every eligible feed from the start and have no `instance` command.

```bash
openmapx ext preview openconditions
```

Read the requested grants, database roles, shared secrets and **Optional services to start**. Set `FINGERPRINT` to the confirmation value you reviewed and replace `maps.example.org` with your own name.

```bash
openmapx ext install openconditions \
  --confirmation "${FINGERPRINT:?Set the reviewed fingerprint}" \
  --set instanceId=maps.example.org
```

In **Admin → System → Services**, check that `openconditions-ingest` and `openconditions-contributions-api` are healthy. Heavy ingest and federation start only if you enable them. OpenMapX supplies database roles, the [secrets key](identity.md) and service tokens. Local reads use operator access. [Check permissions](licensing.md) before showing or routing with the data.

Choose your feeds in **Admin → Data → OpenConditions**. The page shows the terms, requests and expected load of a feed before you approve it, takes credentials and installs importer updates. OpenMapX sets the port and token of the [administration API](administration-api.md) itself, so leave both alone. If the page says that it can't administer the service, it gives the reason.

The same decisions can be made from the host, for example while the OpenMapX API is down. Find the container's name with `docker ps` and set `INGEST` to it. The example reviews one Finnish road feed.

```bash
instance() { docker exec "${INGEST:?Set the ingest container name}" node dist/instance.js "$@"; }
instance preview --approve fi-digitraffic-events
```

If you accept the terms and requests, run the `instance apply` command it prints with your reason. The feed is polled without a restart. The instance keeps the approval when you update the extension. A feed with changed terms or requests [waits for another review](feeds.md#when-a-feed-needs-another-review).

For a keyed source, open **Credentials** on the page, or find the [account](feed-credentials.md) and enter its credentials with `instance credentials set <account> --reason "<why>"`. They are [stored encrypted and used without a restart](credentials.md). Instead, you can find the credential under the service's **Credentials**, set the displayed variable in the host's private `infra/docker/.env` (mode `0600`) and run `openmapx services update openconditions-ingest`. Use one of the two per account. The function above has no terminal, so add `-it` to `docker exec` when a command asks for a value.

```bash
openmapx services logs openconditions-ingest --tail 100
```

Some tasks are only possible on the host, because they need the recovery key, or because whoever confirms them has to see what only the host shows. These are saving and restoring the setup, erasing records, blocking peers and releasing a restored instance. The page says when a setup export is missing or outdated, and what a restored instance waits for. [What stays on the host](administration-api.md#what-stays-on-the-host) lists each with its reason.

Look for a successful poll and compare a known event in the coverage area with the map. A traffic-flow layer also needs a flow provider and Martin. For routing, [configure road coverage](routing.md) and wait for Data Manager to finish its work.

### Show data from a peer

Records your instance [reads from a peer](federation-onboarding.md) appear on the map under the peer's `display` grant. OpenMapX warns of a received road situation during a trip, or looks for a way around it, only if the peer also granted `alerts`. Planned routes never use it. A received road situation disappears at its deadline, even while OpenMapX can't reach your instance.

OpenMapX credits a record from your instance's `/sources` list. If a feed of a peer isn't in that list, its records stay off the map and OpenMapX reports the area as incomplete.

## Read another server's data

Choose a trusted HTTPS API base URL without embedded credentials, a query or a fragment. Preserve any path prefix. Check that it serves `/status` and `/sources`. Its operator can see requested areas, filters and record IDs. The local operator token stays on your server.

To skip local services, use the same flags in the preview and installation. Review the preview again and set `FINGERPRINT` to its confirmation. Substitute the API base URL.

```bash
openmapx ext preview openconditions \
  --skip-service openconditions-ingest \
  --skip-service openconditions-contributions-api
```

```bash
openmapx ext install openconditions \
  --confirmation "${FINGERPRINT:?Set the reviewed fingerprint}" \
  --skip-service openconditions-ingest \
  --skip-service openconditions-contributions-api \
  --set remoteEndpoint=https://conditions.example.org/api
```

1. Turn off `crowd-reports` in **Admin → Integrations** if you skipped contributions. Reports always need a local contributions API.
2. If the server asks for a token, enter it in OpenMapX under **Admin → Integrations → OpenConditions → Credentials → Endpoint authorization**, as `Bearer` followed by a space and the token. Its operator gives you one that is [only for these reads](reverse-proxies.md#protect-remote-reads-from-openmapx).
3. Check **Health** in **Admin → Integrations → OpenConditions**, then a known observation against the remote server. Map areas, filters and record IDs go to that server, so name its operator in your [public service details](https://github.com/OpenMapX/openmapx/blob/main/docs/docs/administration/data-subject-requests.md#initial-setup).

Remote reads don't supply local traffic feeds to Data Manager, Martin tiles or federation.

## Switch or update

Change `remoteEndpoint` under **Admin → Extensions → Installed → OpenConditions → Settings**. A configured endpoint takes precedence even during an outage and leaves local services running. Clear it to return to local reads. With no ingest and no usable endpoint, the integration remains unconfigured.

Updates preserve service choices, including an older installation's selection, instance ID and secrets. A fresh install applies defaults, so repeat both skip flags when reinstalling for remote use. Before updating, read the [release notes](https://github.com/OpenConditions/openconditions/releases) and [back up the host](https://github.com/OpenMapX/openmapx/blob/main/docs/docs/administration/backup-and-restore.md).

### After a restore of OpenMapX

`openmapx backup restore` brings back an earlier state of the whole database, without what you denied, revoked, erased or blocked since. OpenMapX tells the restored database so before any service connects to it, and the instance holds itself: it contacts no publisher, answers with HTTP 503 and shows no speeds in the traffic tiles. Older OpenMapX hosts don't do this. Ingest then notices most restores by itself, but hold the instance with [`instance setup hold`](backup-restore-upgrade.md#3-reconcile-the-restored-data-while-stopped) to be sure. Repeat the later decisions, then [have the instance go on](backup-restore-upgrade.md#have-the-instance-go-on).

## Older hosts

Hosts without `--skip-service` can advertise platform `1.0` but leave all optional services off. Omit the skip flags there. For local data, set `instanceId` at installation. Enable and start ingest with `openmapx services enable openconditions-ingest` and `openmapx services start openconditions-ingest`. Wait for health and repeat for `openconditions-contributions-api`. After manual selection changes run `openmapx services start api`, `openmapx services start data-manager` and `openmapx system converge`.
