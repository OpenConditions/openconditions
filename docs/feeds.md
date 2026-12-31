---
title: Choose and check feeds
description: Find local data, review and approve feeds, provide credentials and check what the API can serve.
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

An entry can appear here even if your instance never contacts its publisher. If `restricted` is true, the public API withholds its records. Review the [permissions and credits](licensing.md) for your use, including any required notice. Getting a key or paying for access does not grant redistribution rights.

## Approve feeds

A new instance contacts no publisher. You choose each feed by ID after reading what it asks for and under which terms. The approval covers scheduled polls, [on-demand reads](#on-demand-feeds) and nightly requests for that feed. Choosing a feed records your decision. It does not replace a permission or account the provider requires.

`feed-review` shows the publisher's servers and resources, the licence and terms, required notices, request limits, credential names and whether a reader's area is sent. It contacts no publisher and changes nothing. Run it next to the ingest service. In a source checkout, set the instance's `OPENCONDITIONS_INSTANCE_ID` and `DATABASE_URL` first.

```bash
pnpm --filter @openconditions/ingest feed-review fi-digitraffic-events fi-fintraffic-flow
```

With [Docker Compose](compose.md), run it in the container.

```bash
docker compose exec ingest node dist/feed-review.js fi-digitraffic-events fi-fintraffic-flow
```

Read the output. If you accept it, copy the last line into the ingest environment and restart. With Compose, edit the project's private `.env`. Under [OpenMapX](openmapx.md), use the value for `ingestFeeds`. In remote mode the other operator chooses the feeds. The entries look like this, with codes that belong to your instance and the current terms.

```dotenv
OPENCONDITIONS_INGEST_FEEDS=fi-digitraffic-events@r1.0.0123456789abcdef0123,fi-fintraffic-flow@r1.0.fedcba98765432100123
```

The value replaces the whole selection, so name every feed you want. Without a name, the command reviews the feeds configured now. A quoted pattern such as `'fi-*'` lists the feeds it matches today and prints each one by name. The setting itself accepts exact IDs only, and a pattern there stops startup. An ID without a code asks for a review and contacts nobody.

When a catalogue entry groups several publishers, `/sources` shows the parent. Review the IDs of its approved children. The command names them if you ask for the parent.

### When a feed needs another review

The code covers the licence and rights, the terms address, notices, publisher's servers and resources, credentials and what a read sends. If a new release or [catalogue](configuration.md#catalogue-overrides) changes one of these, that feed stops at the next start and the others carry on. Run the review with the same address settings as ingest. For example, changing the Overpass servers requires a new review. A running feed keeps its approved addresses until restart. A new review date, polling interval or parser does not stop it. A publisher can also rewrite its terms at the same address. OpenConditions cannot detect that until the catalogue records it, so check the terms of feeds you depend on.

Run the review again to see what changed. To avoid a pause during an update, run it from the new image or checkout against the existing database before you restart, then change the version and the setting together. A feed also needs a new review after you removed it from the selection or the catalogue disabled it. Going back to an older release or `.env` file does not bring an ended approval back.

Without a database connection the command can only prepare the first approval of a feed. Its output says so. Use this before the first start. With a [remote catalogue](configuration.md#catalogue-overrides), start ingest once without feeds first, since the review reads the copy that start saved.

Removing an ID leaves existing records in place until they expire. If you use a [second process](ingest.md#a-second-ingest-process), give both the same selection and stop both before changing it.

## Credentials

Look up the ID in [Feed credentials](feed-credentials.md) before starting a keyed feed. Check the provider's registration, fees, account limits and permitted uses. A shared key may serve several feeds and spend the same quota across them.

Give the value to the process that makes the request. For on-demand feeds this is primary ingest. For example, `sg-lta-events` reads `SG_LTA_API_KEY`. Set `SG_LTA_API_KEY_FILE` to the path of a protected file **inside the container** or use a [Compose secret](compose.md#other-settings-and-feed-credentials). A nonblank direct value overrides the file. If the file cannot be read, ingest treats the credential as missing. Keep keys out of the catalogue, URLs you share, screenshots and logs.

EUMETSAT requires an [OAuth login](ingest.md#oauth2-logins) even if no variable is missing. For Japan's earthquake and warning feeds, [configure the shared request budget](jma-ingestion.md). For Italy's charging inventory, [coordinate requests across clients](pun-qualification.md).

A new key for the same account needs no new review. Restart the changed process with its new environment. With Compose, recreate the affected container after changing secret contents.

## Check the result

Check each approved source. For the [one-feed trial](getting-started.md), expect only the event feed to poll. With the two Finnish sources approved, look for recent network checks on both.

```bash
base=http://127.0.0.1:4100
curl -fsS "$base/feeds/status" | jq '
  .feeds[] | select(.id == "fi-digitraffic-events" or .id == "fi-fintraffic-flow") |
  {id, parentSourceId, acquisition, disabledReason, worker, missingEnv, cadenceSec,
   lastAttemptAt, lastNetworkSuccessAt, lastPublicationAt, freshnessDeadline,
   lastOutcome, lastRejected, lastSkipped, lastError}'
curl -fsS "$base/situations?source=fi-digitraffic-events&limit=1" | jq '.records'
curl -fsS "$base/observations/latest?source=fi-fintraffic-flow&property=traffic.speed&limit=1" |
  jq '.records'
```

`acquisition` is `approved` for a feed the instance may contact. `review_required` means the feed is selected and its code is missing, belongs to other terms or has ended. For a feed another process polls, `worker.credentials` tells you whether that process has its keys, while `missingEnv` describes the primary.

With the operator token, each selected feed also has a `review` with its terms and requests, the `required` entry and what changed. Add `?review=<id>` to read it for a feed you have not selected. `selection.required` holds the value for all selected feeds. Read the changes before you copy it.

```bash
curl -fsS -H "Authorization: Bearer ${OPENCONDITIONS_OPERATOR_TOKEN:?Set the operator token}" \
  "$base/feeds/status" | jq '
  .selection, (.feeds[] | select(.acquisition == "review_required") | {id, review})'
```

An incident list can be empty after a successful poll. A network check can confirm an unchanged publication, and a previous result can remain available during a failure. Compare `lastAttemptAt` with `cadenceSec`. For missing attempts, rejected records or errors, [diagnose the feed](troubleshooting.md#the-server-is-healthy-but-the-map-is-empty).

For other products, use [`/features`](api.md#find-facilities-and-readings) for sites, `/observations/latest` for readings such as `fuel.price` and `/offers` for structured tariffs.

## On-demand feeds

Bulk polls contact the provider on a schedule. An `on_demand` feed can send a provider the grid cells covering a reader's area, along with configured credentials. The provider can infer the approximate area of interest and sees the address of the requesting server. Only [approved](#approve-feeds) on-demand feeds are contacted, whoever asks. The operator token widens which stored records a reader sees. It does not approve a feed. The review shows the size of the cell sent to the provider.

JSON reads of `/features`, `/observations/latest` and `/offers` can refresh stale cells when you supply `bbox` and a matching kind, property or domain. A `source` filter narrows the selection. Public requests skip restricted sources, including the built-in OpenStreetMap feeds. A single feature lookup can also refresh an expired record or cluster member. GeoJSON, JSON-LD and past collection reads use stored data.

Check `coverage.sources` when present. `too_many_cells` means the request was too wide to fetch every cell for that feed. Zoom in. For `limited`, wait for the quota to recover. A `deadline` can mean a fetch is still running. For `failed`, check the ingest log. `unavailable` means this server may not contact the provider now, for example while another ingest process holds the primary role. `capped` means the provider cut its answer, and `partial` that some of its records could not be used. The API can return stored results with `coverage.partial: true` in all these cases. A source with `missing_configuration` stays listed but does not by itself mark the read partial.

For example, Tankerkönig supplies German fuel prices under restricted terms. Only use this example from a trusted server with a configured operator token and a provider key whose terms allow your use. Review the [request limits and restrictions](https://github.com/OpenConditions/openconditions/blob/main/feeds/fuel/de.jsonc) first. The lookup can send the area near Berlin to the provider.

```bash
curl -fsS -H "Authorization: Bearer ${OPENCONDITIONS_OPERATOR_TOKEN:?Set the operator token}" \
  'http://127.0.0.1:4100/observations/latest?source=de-tankerkoenig-fuel&property=fuel.price&bbox=13.39,52.51,13.41,52.53&limit=1' |
  jq '{coverage, records}'
```
