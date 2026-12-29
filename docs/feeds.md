---
title: Choose and check feeds
description: Find local data, select the feeds to poll, provide credentials and check what the API can serve.
---

# Choose and check feeds

Find a source in the [Feed Atlas](https://openconditions.org/feeds/). Check its area, product, request limits and licence. For instance, `fi-digitraffic-events` provides Finnish road incidents and works. For measured traffic speeds in the same country, choose `fi-fintraffic-flow`. Neither needs a key.

The atlas describes the project's catalogue. Your installation may use a different release or [custom catalogue](configuration.md#catalogue-overrides). With ingest running locally, use `curl` and `jq` to check what your instance knows about a source.

```bash
base=http://127.0.0.1:4100
feed=fi-digitraffic-events
curl -fsS "$base/sources" | jq --arg id "$feed" '
  .sources[] | select(.id == $id) |
  {name, coverage, accessMode, restricted, permissions, terms, attribution, notice}'
```

An entry can appear here even if no process polls it. If `restricted` is true, the public API withholds its records. Review the [permissions and credits](licensing.md) for your use, including any required notice. Getting a key or paying for access does not grant redistribution rights.

## Select feeds to poll

When a catalogue entry groups several publishers, `/sources` shows the parent. Use an approved child's ID for scheduling and filtering. For example, check [the US catalogue](https://github.com/OpenConditions/openconditions/blob/main/feeds/roads/us.jsonc) for `approvedChildren` or run this against your instance.

```bash
curl -fsS http://127.0.0.1:4100/feeds/status | jq '
  .feeds[] | select(.parentSourceId == "us-wzdx-events" and .selectionState == "approved") | .id'
```

An unknown ID can prevent startup. For a standalone installation, set the following variable in the ingest process environment. With [Docker Compose](compose.md), edit the project's private `.env`. Under [OpenMapX](openmapx.md), set `ingestFeeds` in the extension settings for local ingest. In remote mode the other operator chooses the feeds.

```dotenv
OPENCONDITIONS_INGEST_FEEDS=fi-digitraffic-events,fi-fintraffic-flow
```

Start with explicit IDs. Check access conditions before broadening the selection. Keep [Canadian Datamart alerts](provider-coverage.md#canadian-alerts-and-weather) out of automatic polling unless you have separate permission.

Separate IDs with commas. A `*` matches any run of characters, so `fi-*` can select additional sources after a catalogue update. The primary process takes all eligible bulk feeds if you leave this setting blank or unset. The standalone Compose example requires an explicit value.

`OPENCONDITIONS_INGEST_FEEDS_EXCLUDE` wins over the selection. If you use a [second process](ingest.md#a-second-ingest-process), assign each bulk feed to one process. In Compose, `OPENCONDITIONS_HEAVY_FEEDS` excludes its matches from primary ingest even when the `heavy` profile is off. Stop the old assignments before starting the new ones. Removing an ID from the polling list leaves existing data and [on-demand reads](#on-demand-feeds) in place.

## Credentials

Look up the ID in [Feed credentials](feed-credentials.md) before starting a keyed feed. Check the provider's registration, fees, account limits and permitted uses. A shared key may serve several feeds and spend the same quota across them.

Give the value to the process that makes the request. For on-demand feeds this is primary ingest. For example, `sg-lta-events` reads `SG_LTA_API_KEY`. Set `SG_LTA_API_KEY_FILE` to the path of a protected file **inside the container** or use a [Compose secret](compose.md#other-settings-and-feed-credentials). A nonblank direct value overrides the file. If the file cannot be read, ingest treats the credential as missing. Keep keys out of the catalogue, URLs you share, screenshots and logs.

EUMETSAT requires an [OAuth login](ingest.md#oauth2-logins) even if no variable is missing. For Japan's earthquake and warning feeds, [configure the shared request budget](jma-ingestion.md). For Italy's charging inventory, [coordinate requests across clients](pun-qualification.md).

Restart the changed process with its new environment. With Compose, recreate the affected container after changing secret contents.

## Check the result

Check each selected source. For the [one-feed trial](getting-started.md), expect only the event feed to poll. With the two Finnish sources selected, look for recent network checks on both.

```bash
base=http://127.0.0.1:4100
curl -fsS "$base/feeds/status" | jq '
  .feeds[] | select(.id == "fi-digitraffic-events" or .id == "fi-fintraffic-flow") |
  {id, parentSourceId, state, disabledReason, selectionState, missingEnv, cadenceSec,
   lastAttemptAt, lastNetworkSuccessAt, lastPublicationAt, freshnessDeadline,
   lastOutcome, lastRejected, lastSkipped, lastError}'
curl -fsS "$base/situations?source=fi-digitraffic-events&limit=1" | jq '.records'
curl -fsS "$base/observations/latest?source=fi-fintraffic-flow&property=traffic.speed&limit=1" |
  jq '.records'
```

An incident list can be empty after a successful poll. A network check can confirm an unchanged publication, and a previous result can remain available during a failure. Compare `lastAttemptAt` with `cadenceSec`. For missing attempts, rejected records or errors, [diagnose the feed](troubleshooting.md#the-server-is-healthy-but-the-map-is-empty).

For other products, use [`/features`](api.md#find-facilities-and-readings) for sites, `/observations/latest` for readings such as `fuel.price` and `/offers` for structured tariffs.

## On-demand feeds

Bulk polls contact the provider on a schedule. An `on_demand` feed can send a provider the grid cells covering a reader's area, along with configured credentials. The provider can infer the approximate area of interest and sees the address of the requesting server. Review this before offering access. Poll selection does not disable these requests. To exclude a feed entirely, [disable it in the catalogue](adding-feeds.md#disabled-feeds).

JSON reads of `/features`, `/observations/latest` and `/offers` can refresh stale cells when you supply `bbox` and a matching kind, property or domain. A `source` filter narrows the selection. Public requests skip restricted sources, including the built-in OpenStreetMap feeds. A single feature lookup can also refresh an expired record or cluster member. GeoJSON, JSON-LD and past collection reads use stored data.

Check `coverage.sources` when present. `too_many_cells` means the request was too wide and fetched no cells for that feed. Zoom in. For `limited`, wait for the quota to recover. A `deadline` can mean a fetch is still running. For `failed`, check the ingest log. The API can return stored results with `coverage.partial: true` in all four cases. A source with `missing_configuration` stays listed but does not by itself mark the read partial.

For example, Tankerkönig supplies German fuel prices under restricted terms. Only use this example from a trusted server with a configured operator token and a provider key whose terms allow your use. Review the [request limits and restrictions](https://github.com/OpenConditions/openconditions/blob/main/feeds/fuel/de.jsonc) first. The lookup can send the area near Berlin to the provider.

```bash
curl -fsS -H "Authorization: Bearer ${OPENCONDITIONS_OPERATOR_TOKEN:?Set the operator token}" \
  'http://127.0.0.1:4100/observations/latest?source=de-tankerkoenig-fuel&property=fuel.price&bbox=13.39,52.51,13.41,52.53&limit=1' |
  jq '{coverage, records}'
```
