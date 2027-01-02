---
title: Choose and check feeds
description: Find local data, review and approve feeds, provide credentials and check what the API can serve.
---

# Choose and check feeds

Find a source in the [Feed Atlas](https://openconditions.org/feeds/) or the [source directory](source-directory.md). Check its area, product, request limits and licence. For instance, `fi-digitraffic-events` provides Finnish road incidents and works. For measured traffic speeds in the same country, choose `fi-fintraffic-flow`. Neither needs a key.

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

The instance keeps its selection in its database. The `instance` command shows a change first and then applies exactly what it showed. Run it next to a started ingest service. Define a shell function for your installation, so that the commands below and the ones it prints work as they are.

```bash
# Docker Compose, from the project directory
instance() { docker compose exec ingest node dist/instance.js "$@"; }
# OpenMapX, with the name of the ingest container from `docker ps`
instance() { docker exec "${INGEST:?Set the ingest container name}" node dist/instance.js "$@"; }
# A source checkout, with the environment of the ingest service
instance() { node services/ingest/dist/instance.js "$@"; }
```

`exec` needs a running container. If ingest is stopped or keeps restarting, [define the function for a one-off container](#when-ingest-is-not-running) instead.

Preview the feeds you want. Name several at once by repeating the option.

```bash
instance preview --approve fi-digitraffic-events --approve fi-fintraffic-flow --limit database=40GB
```

**Feeds of measurements, such as `fi-fintraffic-flow`, are not polled without a database limit.** You set it once for the whole instance. Replace `40GB` with what the database may occupy and [leave room beside it](capacity.md#declare-limits). Traffic feeds can be large, and nobody can tell beforehand how much this one will store. The preview says so, and its command contains `--accept-uncertain-cost`. To keep only speeds, or to see the expected load first, [plan storage and load](capacity.md).

The preview shows the publisher's servers and resources, the licence and terms, required notices, request limits, credential names and whether a reader's area is sent. It contacts no publisher and changes nothing. If you accept all of it, run the `instance apply` command it prints and replace `<why>` with your reason. The token in that command stands for what you read. If anything about the change or the instance is different by then, it is refused and you preview again.

Polling starts within seconds and without a restart. Running polls of other feeds carry on. Check the result with `instance status`, which lists every selected feed, what each process took up and the last decisions. If you lose the reply, run `instance decision <token>` with the preview token. You can also repeat the apply command with the same actor, reason, options and exact file contents. A different request cannot claim the earlier result.

If the decision says the rest of the change is still undecided, any restrictions it lists already apply. Check again after the importer trial. If the original process stopped, run `instance interrupt <token> --reason "<why>"` to close the attempt. This keeps the restrictions and prevents a delayed trial from committing. Preview the remaining changes again.

A quoted pattern such as `'fi-*'` stands for the feeds it matches today, and the preview lists each one. When a catalogue entry groups several publishers, `/sources` shows the parent. Approve its children by their own IDs.

In [remote mode](openmapx.md#read-another-servers-data) the other operator chooses the feeds.

### Change or stop a feed

Every change works the same way. Combine options in one preview to have them take effect together.

| Option                                  | Effect                                                                                                                                     |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `--deselect <feed>`                     | Ends the approval. Records already stored stay until they expire. Selecting the feed again needs a new review.                             |
| `--cadence <feed>.<endpoint>=<seconds>` | Asks less often than the catalogue, for example `--cadence fi-digitraffic-events.main=600`. `default` goes back. It cannot ask more often. |
| `--per-minute <feed>=<number>`          | Sends fewer requests a minute than the publisher allows.                                                                                   |
| `--no-raw <feed>`                       | Keeps no [raw files](ingest.md#raw-payloads) of the feed. Its endpoints are asked no more often than with them.                            |
| `--outputs <feed>=<name>,...`           | Keeps only [these parts of its data](capacity.md#keep-only-what-you-need). `all` keeps everything.                                         |
| `--role <feed>=heavy`                   | Has the [second process](ingest.md#a-second-ingest-process) poll it. `primary` takes it back.                                              |
| `--define <file>`                       | Adds or replaces [a feed of your own](configuration.md#catalogue-overrides).                                                               |
| `--release <which>`                     | Installs [another importer release](importer-releases.md).                                                                                 |

The preview of any change shows when the last accepted readings, offers and records of the feed expire, and the earliest time the endpoint each of them waits for can be asked again. Nothing you change extends those deadlines. Compare the two before you choose a longer interval, move a feed or install another release. A paused feed is not asked at all, so its stored records go at the time shown. A daily station list can expire separately from its live updates, and each renews only its own records. Prices read from two endpoints stand for as long as the older of the two answers allows. Individual records can expire sooner, and scheduling or publisher limits can delay a poll. If the preview names no deadline, nothing of that part was accepted yet. If it says that an endpoint is due with the next poll, that one was never asked for what the change needs. The health window controls how long a feed reports as fresh.

An interval starts with the last request whose answer ingest accepted, whichever process sent it. A request that brings nothing usable does not use it up. Examples are an error status, a truncated or unreadable file, a poll that found no room and a crash. Ingest tries that endpoint again at the feed's next poll and doubles the delay after each failure, up to an hour or the endpoint's own interval, whichever is shorter. Meanwhile it goes on with the last accepted answer if it has one. Each endpoint counts for itself. One that keeps giving a doubtful answer, such as a list that names a record twice, is asked again alone. The answers of the others are accepted as usual, and only what the doubtful one provides ends at its deadline. Rolling bulletins and a few other formats are accepted only as a whole. `Retry-After` from the publisher comes first. One failed poll [ends no records](storage.md). Those from a daily file outlast about a day of failures. Those from an endpoint that is asked at every poll can expire after the second failure in a row if its interval is ten minutes or longer.

An accepted answer can also get lost, for example with [its volume](ingest.md#startup-catch-up) or when the feed moves to another process. Ingest then asks for it again between 15 minutes and an hour after the last request, or after the endpoint's own interval if that is shorter. The wait is half the time for which the feed's readings stand, so they don't lapse because a station list is missing. The preview of a move with `--role` lists the files the other process has to wait for.

In the worst case, an endpoint that never delivers causes about one poll an hour of itself, after up to five quick retries in the first hour. For a daily file that is about 30 polls on the first day and 24 on each later day instead of one. For a monthly file it is about 720 in 30 days. A process that starts over and over and loses its answers each time asks for a slower file up to four times an hour. A poll can take several requests if the endpoint has pages or one address per station. A daily limit declared for the feed or its account still holds. Once it is used up, ingest asks for a missing file again when the next day begins in UTC.

Run `instance pause <feed> --reason "<why>"` to stop a feed and keep its approval. To resume, check the pause with `instance feeds <feed>`. Copy the displayed version into `instance resume <feed>=<version> --reason "<why>"`. If the version has changed, check the latest decision before trying again.

### Withdraw a feed in an emergency

Deny the feed. That stops polling and withholds its records from the public API, exports and federation.

```bash
instance deny fi-digitraffic-events --reason "the publisher withdrew its permission"
```

Expect a line that starts with `Denied`, with the feed's ID at its end.

If the command fails, stop ingest, the public API and federation so that nothing more goes out. Then use a one-off container to deny the feed before you start them again.

### When ingest is not running

Every `instance` command works on the database and needs no running service. In the same shell, define the function so that it starts a container of its own for each command.

```bash
# Docker Compose, from the project directory
instance() { docker compose run --rm --no-deps ingest node dist/instance.js "$@"; }
```

The database has to run. For the bundled one, start it alone with `docker compose up --detach --wait postgis`. The commands in these guides then work as written, `deny` and `credentials revoke` included. This form also works next to a running ingest. In a script without a terminal, add `-T` after `--rm`.

For OpenMapX, use the [command in its guide](https://github.com/OpenMapX/openmapx/blob/main/docs/docs/guides/openconditions.md#if-the-service-is-not-running). In a source checkout, the function above needs no change.

### When a feed needs another review

The approval covers the licence and rights, the terms address, notices, publisher's servers and resources, credentials and what a read sends. If a new release, [definition](configuration.md#catalogue-overrides) or address setting changes one of these, that feed stops and the others carry on. For example, changing the Overpass servers requires a new review. A new review date, polling interval or parser does not stop a feed. A publisher can also rewrite its terms at the same address. OpenConditions cannot detect that until the catalogue records it, so check the terms of feeds you depend on.

`instance status` lists a feed that stopped as `waits for a review`, and says so if an operator denied it. Preview it again with `--approve` to see what changed, then apply. Going back to an older release does not bring an ended approval back.

If the preview says `held back`, check which uses the instance withholds, why and since when. An ordinary approval leaves the restriction in place. If your evidence covers the stored material as well, run `instance preview --retained <feed>` with one exact feed ID. Patterns and repeated `--retained` options are refused.

Look for a review ending in `+retained`. Compare how many stored records the feed's terms allow operators and the public to read before and after approval, and how many could go into archives or to peers. Individual records can still have restrictions or expire. The counts cannot tell you which peers will receive a copy. If you accept the change, run the printed apply command and check the feed with `instance status`.

### Keep the selection in a file

`instance export` prints the whole configuration as JSON without credentials. Keep it with your other settings or prepare one by hand. It is for reading, comparing and moving choices. To be able to bring this instance back after a loss, [save its setup](backup-restore-upgrade.md#save-the-setup). To make an instance what a file says, preview and apply it with `--file`. Copy the file into the container first. With Compose, for example, run

```bash
docker compose exec -T ingest sh -c 'cat > /tmp/configuration.json' < configuration.json
instance preview --file /tmp/configuration.json
```

Feeds the file leaves out are deselected. Its review codes count only on the instance they were made for. On another one every feed is selected and waits for your review.

## Credentials

Look up the ID in [Feed credentials](feed-credentials.md) before starting a keyed feed. Check the provider's registration, fees, account limits and permitted uses. A shared account may serve several feeds and spend the same quota across them.

Enter the credentials in the instance, before or after you approve the feed. For example, `sg-lta-events` reads the account `sg-lta`. The command asks for the value without showing it.

```bash
instance credentials set sg-lta --reason "own key"
```

The feed is polled within seconds. Until then it waits and nothing is sent to its provider. To replace or revoke a key, keep it in your own secret store or log in to EUMETSAT, see [Supply provider credentials](credentials.md).

For Japan's earthquake and warning feeds, [configure the shared request budget](jma-ingestion.md). For Italy's charging inventory, [coordinate requests across clients](pun-qualification.md).

## Check the result

Check each approved source. For the [one-feed trial](getting-started.md), expect only the event feed to poll. With the two Finnish sources approved, look for recent network checks on both.

```bash
base=http://127.0.0.1:4100
curl -fsS "$base/feeds/status" | jq '
  .feeds[] | select(.id == "fi-digitraffic-events" or .id == "fi-fintraffic-flow") |
  {id, parentSourceId, acquisition, disabledReason, worker, missingCredentials, cadenceSec,
   lastAttemptAt, lastNetworkSuccessAt, lastPublicationAt, freshnessDeadline,
   lastOutcome, lastRejected, lastSkipped, unlicensedSources, lastErrorAt, endpoints}'
curl -fsS "$base/situations?source=fi-digitraffic-events&limit=1" | jq '.records'
curl -fsS "$base/observations/latest?source=fi-fintraffic-flow&property=traffic.speed&limit=1" |
  jq '.records'
```

`acquisition` is `approved` for a feed the instance may contact. `review_required` means the feed is selected and its approval is missing, belongs to other terms or has ended. `paused`, `withdrawn` and `unused` feeds keep their approval and stand still, `withdrawn` because [its importer was withdrawn](importer-releases.md#when-a-release-is-withdrawn) and `unused` because [nothing you collect it for](capacity.md#collect-a-feed-for-routing-only) can use it. For a `lastOutcome` of `held`, run `instance status` and look up [what the feed waits for](capacity.md#what-a-held-feed-waits-for). For a feed another process polls, `worker.credentials` tells you whether that process has its keys, while `missingCredentials` describes the primary.

Once a feed was polled, `endpoints` lists each of its addresses by itself. `acceptedAt` is when everything that endpoint provides was last accepted, `standsUntil` when the first part of it expires unless a new answer is accepted, and `nextRequestAt` when it can be asked again. A time in the past means that it is due. If one endpoint stays behind the others, it alone is failing and the rest of the feed goes on. An endpoint that only lists the changes to another one has no `acceptedAt`, because its answers renew the other.

A feed that collects from several publishers can have `unlicensedSources`. It lists those whose records are [left out for their licence](licensing.md), with the licence text each one states.

With the operator token, a feed that failed also has `lastError`, the text of its last failure. A selected feed's `review` shows its terms, requests and what changed. Add `?review=<id>` to read it for a feed you have not selected. `selection.waiting` lists ordinary review codes. Feeds in `selection.held` need a [review of stored material](#when-a-feed-needs-another-review) and have no ordinary code. `selection.blocked` lists feeds that stand still.

```bash
curl -fsS -H "Authorization: Bearer ${OPENCONDITIONS_OPERATOR_TOKEN:?Set the operator token}" \
  "$base/feeds/status" | jq '
  .selection, (.feeds[] | select(.acquisition == "review_required") | {id, review})'
```

An incident list can be empty after a successful poll. A network check can confirm an unchanged publication, and a previous result can remain available during a failure. Compare `lastAttemptAt` with `cadenceSec`. `lastSkipped` and `lastRejected` count records nobody could use. They don't make the rest of an answer stale, but a poll without a single usable record fails. Records left out for their licence could be read, so a poll that leaves out all of them for that reason succeeds. If sites come with states or prices of which none can be stored, the sites stay current, the states or prices expire, and the operator's view says why in `lastError`. For missing attempts, rejected records or errors, [diagnose the feed](troubleshooting.md#the-server-is-healthy-but-the-map-is-empty).

For other products, use [`/features`](api.md#find-facilities-and-readings) for sites, `/observations/latest` for readings such as `fuel.price` and `/offers` for structured tariffs.

## On-demand feeds

Bulk polls contact the provider on a schedule. An `on_demand` feed can send a provider the grid cells covering a search area, along with configured credentials. The provider can infer the approximate area of interest and sees the address of the requesting server. The [approval preview](#approve-feeds) shows the cell size. A provider may receive an area larger than the search box.

Approving a feed lets an operator request an [interactive lookup](api.md#when-a-read-contacts-a-publisher). Reads use stored data by default. To refresh stale cells, a trusted client must send the operator token, `acquisition=interactive` and a list of permitted feed IDs in `acquireSource` for this search. Ask the user before sharing the area. A `source` filter alone only selects results. Public requests always use stored data.

Check `coverage.sources` when present. `action` names what would help, such as a `smaller_area` or to `wait`. `too_many_cells` means the request was too wide to fetch every cell for that feed. Zoom in. For `limited`, wait for the quota to recover, for `retryAfterSec` seconds if it is given. The limit can be the provider's, or the [share of one caller or of the instance](configuration.md#http-access). A `deadline` can mean a fetch is still running. For `failed`, check the ingest log. `unavailable` means this server may not contact the provider now, for example while another ingest process holds the primary role or the instance has no room. `capped` means the provider cut its answer, and `partial` that some of its records could not be used or lie elsewhere. An answer with nothing usable in it is `partial` as well. Only a source that answered that it has nothing there is `empty`. The API can return stored results with `coverage.partial: true` in all these cases. A source with `missing_configuration` stays listed but does not by itself mark the read partial.

For example, Tankerkönig supplies German fuel prices under restricted terms. Only use this example from a trusted server with a configured operator token and a provider key whose terms allow your use. Review the [request limits and restrictions](https://github.com/OpenConditions/openconditions/blob/main/feeds/fuel/de.jsonc) first. The lookup can send the area near Berlin to the provider.

```bash
curl -fsS -H "Authorization: Bearer ${OPENCONDITIONS_OPERATOR_TOKEN:?Set the operator token}" \
  'http://127.0.0.1:4100/observations/latest?acquisition=interactive&acquireSource=de-tankerkoenig-fuel&source=de-tankerkoenig-fuel&property=fuel.price&bbox=13.39,52.51,13.41,52.53&limit=1' |
  jq '{coverage, records}'
```

Look for `de-tankerkoenig-fuel` in `coverage.sources`. When `complete` is true the server has a current answer, which may come from storage or contain no matching prices. If the entry is missing, check the operator scope in `/sources`, the feed approval and the query parameters.
