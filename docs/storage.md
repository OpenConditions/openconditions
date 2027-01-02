---
title: How OpenConditions stores records
sidebar_label: Storage and retention
description: Trace a publication through PostgreSQL, distinguish record revisions from measurement history and check what survives eviction.
---

# How OpenConditions stores records

For a missing report, check [the last poll](feeds.md#check-the-result) first. Then distinguish three questions. Did a publisher withdraw the record? Is the reading still current? Can you replay the original response? These have separate retention rules.

## Record tables

In the `conditions` schema, `situation`, `feature` and `offer` each hold one row per [record](model.md). The writer seals a draft into the `record` column and derives indexed fields such as source, geometry, country, revision, expiry and tombstone. A read adds the current evidence summary to a situation.

- `situation_effect` locates individual restrictions and phases. [Road bindings](graph-binding.md) live separately from the reported geometry.
- `feature_component` holds components such as charging points. `feature_link` and `feature_canonical` describe [clusters](model.md#identity-linking).
- `record_relation` lets a reader find the records that refer to an ID.
- `source` reflects the loaded catalogue at boot. An inactive source can remain because records still refer to it.

## Revisions and lifecycle

A snapshot commits in one transaction under a lock for its source. For event feeds the poll status and records commit together. The writer compares each draft with the stored content hash.

| Input                                                 | Result                                                                                     |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Same content                                          | The source's poll time advances without a new record revision.                             |
| New, changed or returning record                      | The writer seals a new revision. A record returning after withdrawal counts as a creation. |
| Invalid draft                                         | The writer counts a rejection. The stored version stands while the publisher lists it.     |
| Record missing from a complete snapshot for its class | A new revision marks it `withdrawn`. A partial snapshot cannot establish withdrawal.       |

A complete snapshot that drops to zero after a nonempty publication leaves the last publication in place until it is confirmed, whatever its format. `OPENCONDITIONS_SHRINK_TRIPWIRE_RATIO` raises the threshold. For example, `0.1` guards a drop to 10% or less. Formats without an end mark, such as CSV, always guard a drop to half or less, because a transfer that stops at the end of a row looks like a shorter table. A complete snapshot is held back as well if it puts other IDs in the place of more than half of the stored places or situations, which can mean that the publisher served something else. While a snapshot is held back, its new records wait as well, since they may be the stored ones under other IDs or belong to another list. Live states go on. If a list of charging sites waits, availability and prices still change for the sites already published. `lastError` says what is held back, since when and until when at the earliest. A cancellation the publisher states and a record's own expiry take effect at once. See [updates and withdrawals](adding-feeds.md#updates-and-withdrawals). Confirmation takes three complete answers in a row that span ten minutes, held against the same publication and approval. Each has to go on with the list of the one before, which it does if neither of the two would be held back after the other. A living list passes, however many single records come and go. An answer that is cut, empty or of another list starts the count again, and the whole list ends the doubt at once. Ingest counts an answer once, even if it reads it again beside newer live states. If the last warning of a country leaves the list, it therefore ends about ten minutes later.

**An entry that can't be read ends no record.** A publisher may change the form of one field, and then every entry that uses it can't be read until the parser is mended. What can be read is published at once, and records that left the list end as usual. Of the rest

- a record whose entry still gives its ID stands as it was last read, for as long as it is listed. In a situation made of several source records, what the others say is written. Only the effects of the one that can't be read stand beside it, each with the time and place it had. If the situation takes its kind, place and time from that one, these stand as well, and the others give their present effects. Once that one is over and no other can be read, the situation has the time and place of its first remaining effect and the kind `other`, without the texts of the one that is over.
- a record that went missing just as more entries without an ID came may be one of them. It stands until it is listed by its ID again or no such entry is left, for at most three days for a situation and seven for a place.

A record's own expiry still counts. If the publisher says that something is over, it ends at once, even if nothing else of its entry can be read. It stands if the answer lists a second copy that can't be read and nothing shows that this copy is older. The live readings of a place expire as usual, and its prices lapse as those of a feed that stopped. `lastError` says how many entries can't be read, how many stored records stand because of them and since when. You don't have to do anything for the data to stay, but those records no longer follow the publisher. [Report the feed](https://github.com/OpenConditions/openconditions/blob/main/SUPPORT.md) if it goes on.

A validity end filters the result of a time query. It doesn't delete a record. The five-minute sweep marks records expired when their freshness deadline passes. For orphaned feed records it allows at least an hour since the last answer that stated them. If the endpoint they come from is polled less often, it allows two of that endpoint's intervals and a little more, so that one failed poll ends nothing. Other endpoints of the feed don't change that time. A busy source waits for another sweep. Once the publisher confirms orphaned records, the next poll publishes them again, even if the answer says that nothing has changed. A record past its own deadline stays expired.

`OPENCONDITIONS_HISTORY_DAYS` defaults to seven. The sweep removes older revisions except the latest. Once the tombstone itself passes that age, cleanup removes the record, revisions, bindings, queued work and associated crowd evidence and votes. On-demand records are cache entries. Each stands until its own expiry, whatever became of other requests to the source, and can then disappear without leaving a revision.

### Local and peer records

What peers send is stored apart from your own records, in tables whose names start with `peer_`. It never enters your readings' history, hourly averages, fused values, crowd evidence or archive, and never goes to another peer. Each source has [one origin](federation-onboarding.md#choose-or-switch-the-origin-of-a-source), either your own collection or one peer. While a source is read from a peer, your own records of it stay stored but aren't shown.

Use the [API](api.md) or the [SQL functions for received records](federation-onboarding.md#read-what-you-receive-in-sql). They hide a record when its deadline passes, its grant ends or you choose another origin. A background job then deletes what nobody is shown any more. See [erasure requirements](federation-gdpr.md).

Crowd evidence can change confidence, eligibility and expiry without creating a new record revision. It does create a new [publication version](#publications-and-events). The history window alone cannot tell you when a reporter's key or a signed vote disappears. Check [report retention](contributions.md) and [privacy limits](crowd-reporting-limitations.md).

### Publications and events

Each source has a publication version in `source_publication`. A transaction that changes anything a reader can see locks the source, raises its version by one and stamps the changed situations, features, offers and latest readings with it. A poll that changes nothing visible leaves the version alone. A row also keeps the number it got when it was first stored. A record or series that returns after its removal gets a higher one.

Unchanged records stay current without being rewritten. What was in effect stands until the first of the endpoints it comes from has gone too long without an accepted answer, here and [at a peer](federation-protocol.md#checks) alike. `source_endpoint` holds that time for each endpoint.

Cleanup can remove the last trace of a withdrawn record. The source's `repair_floor` then rises to the version that ended it. Someone who last read the source at a lower version has to compare everything it holds. The same applies when the source's `epoch` changes after a database is restored.

Situations also have ordered events in `federation_outbox`, whether or not any peer reads them. An event carries the public record as it was at that change. The change and its event commit together. Set [`OPENCONDITIONS_EVENT_CLASSES`](configuration.md#storage-and-retention) to add features or offers, of every source or of single ones. Readings have no events. A class has events from the moment you add it. Earlier changes aren't added afterwards, and peers are told so. Ingest removes events after 37 days.

Catalogue changes can require a background reconciliation. A source that becomes restricted, or that you [read from a peer](federation-onboarding.md#choose-or-switch-the-origin-of-a-source) from now on, stops publishing changes immediately, and deletions still go to peers that might have copies. Interrupted reconciliation resumes on boot.

## Observations

`observation_latest` keeps one current reading per subject, property, qualifiers and source. Its series ID stays stable when the reading changes. Each raw sample in `observation` refers to the version of the subject, location and publisher details in `observation_descriptor` that came with that reading. If a station moves, earlier samples keep their original coordinates and credits.

Use whole milliseconds for observation instants, interval boundaries and forecast issue times. Ingest rejects finer times because two distinct readings could otherwise share an ID. Extra trailing zeroes are fine. For example, `.123000` and `.123` represent the same fraction of a second.

The [registry](registry.md) decides which readings have history. `changeOnly` suppresses duplicate results. `latestOnly` keeps no history. A reading can have both policies and stay valid while its source continues to poll. Transient detections such as `fire.frp` disappear at expiry. On-demand and fused readings have no series history.

In the production registry only `traffic.speed` retains history. Site speeds keep one day of raw readings. Lane and vehicle-class components only keep the latest. Hourly summaries retain count, range, mean and a 2 km/h histogram for 35 days by default. The daily retention setting applies only to properties configured for daily summaries.

Raw history is partitioned by UTC day. A day of speeds is cut further into 24 hours, so a poll writes to one small index and finished hours stay untouched. A job creates partitions ahead of time and then closes the hours that are over. It runs as ingest starts, every hour, and at once if the summaries are so far behind that polls are held. A speed dated after the next UTC day can become the latest reading but is left out of the history.

The job waits at least six hours after a period ends before closing it. Once the job closes an hour, its history stays as it is. A later measurement or correction for that hour, including a change to credits alone, is left out of the raw samples and the summary. It can still become the latest reading. Check the ingest log for the number left out.

Closing an hour never makes a poll wait, and dropping a day holds one up for a quarter of a second at most. If a poll is writing to the history, the job steps back and tries again after 13 to 23 seconds, and other sources keep publishing. If the host's clock ran ahead and is right again, the next run takes back what was closed too early. Readings taken before that run are missing from the history but were shown as the latest. A clock more than a day ahead also drops raw readings. The hour it ended too early then keeps the summary made of more readings.

Ingest drops a day of raw readings only after retention expires and the rollup has processed them. If a rollup falls behind far enough to prevent a scheduled drop, ingest can pause writes to that history. `instance status` and the [administration API](administration-api.md) list such work as overdue once it was missed more than once. Check `observation_rollup_progress.finalized_before` for the period named in the error. Leave the raw partitions in place and check that the next rollup advances the timestamp past the affected day. Polls can resume once the job catches up.

Use [the series API](api.md) to check what a client can read. Pass `next` back as `cursor` with the same query. Each page keeps the first page's resolution, even when the start of the range has aged out of raw history. Retention still applies at the time of each request, so a later page can be empty. A request for unsupported history returns HTTP 400.

A missing reading leaves a channel in place. If a complete flow poll reports a site and removes a channel from its inventory, ingest expires the channel's last reading unless the publisher gave it a deadline or the reading is still in the future. A partial poll cannot establish that a channel has gone.

Every five minutes the sweep checks a batch of series, descriptors and credit receipts. An expired bulk reading, a speed series whose site has disappeared or a volume or occupancy channel at a vanished site can be removed after the [history window](#revisions-and-lifecycle) once its samples, summaries and dependent measurements are gone. The sweep keeps descriptors while raw readings refer to them and keeps receipts used by current readings, descriptors, summaries, baselines or road profiles.

### Speeds on road segments

Every five minutes ingest derives the speeds for maps and routing from the latest readings into `segment_speed`. It writes only the intervals that changed, including those with just a newer observation time, credit or permission, and removes the ones that ended. `segment_speed_publication` says when the last refresh completed, on which road graph and whether it includes travel times. The speeds and this record commit together. The traffic tile, `/segments.geojson` and `/segments/speed.csv` show speeds only for the current ready graph when the refresh completed less than 15 minutes ago. A future `published_at` also hides speeds. A measured interval and any estimate it supplies expire as soon as the first contributing reading expires, even if the refresh completed more recently.

### Write batches

A publisher that gives its stations new IDs with every poll would fill a small server. For feeds whose stations keep their IDs, ingest therefore holds back a poll that stores far more new series than the network gives reason for. It checks each flow property separately for sites and their channels. A day is the current UTC hour and the 24 hours before it.

| What a poll brings                                               | What passes at once in a day                                                 |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| New series in place of others that a complete list no longer has | Up to half of the series known before                                        |
| New series                                                       | As many as were known before, or 100 if that is more                         |
| Known series with a new description, such as another credit      | Four times as many                                                           |
| Bytes of new descriptions                                        | Four times what the whole network takes, or 1 MiB per source if that is more |

The size known before is that of the last complete list, so it follows a network that grows or shrinks. A feed that never sends one is measured by its first count of the day. The first list of a feed or of an added output doesn't count, and neither do known stations that return after an outage. Forecasts count only towards the bytes.

**What is real gets in by itself.** Once most of what is new has come in three polls that span at least ten minutes, the poll is published, and later ones are measured by its size. The stations may come back one after the other, and a few may be missing each time. At most four such changes are published in a day, so a network whose IDs change every hour can't grow without bound. IDs that change with every poll stay out for as long as that goes on.

While a poll is held back, what is stored stands until it expires. `lastError` in [`/feeds/status`](monitoring.md) says what came, why it waits, how many polls have brought it so far and what happens next. You don't have to do anything. Set [`renewsIds`](adding-feeds.md#updates-and-withdrawals) only if the publisher routinely assigns new IDs.

No confirmation takes a source above the observation limit that follows. The message names it.

A poll can contain up to 100,000 records of a class and, by default, one million observations. An over-limit poll leaves the previous publication intact. [Write batch size](configuration.md) limits rows per bulk statement inside the transaction. Lower it on each affected process if large records exhaust PostgreSQL memory. Check that the poll still fits its interval. The setting doesn't bound bytes, index work or statements that send only IDs.

## Read API

For requests and filters, see [Read the API](api.md). To follow a database query, start with the reader in [core](https://github.com/OpenConditions/openconditions/tree/main/packages/core/src).

| Route                   | Reader                   | Main tables                                  |
| ----------------------- | ------------------------ | -------------------------------------------- |
| `/situations`           | `listSituations`         | `situation`, `situation_effect`              |
| `/situations/{id}`      | `readRecord`             | `situation`, `record_binding`                |
| `/features`             | `listFeatures`           | `feature`                                    |
| `/features?canonical=1` | `listCanonicalFeatures`  | `feature_canonical`, `feature`               |
| `/offers`               | `listOffers`             | `offer`                                      |
| `/observations/latest`  | `listLatestObservations` | `observation_latest`                         |
| `/observations/grid`    | `readGrid`               | `observation_latest`                         |
| `/observations`         | `readSeries`             | `observation_latest`, `observation`, rollups |
| `/history/{class}/{id}` | `readRevisions`          | The class's revision table                   |
| `/coverage`             | `readCoverage`           | Record tables, `source`, `source_status`     |

Canonical features combine visible members only. `provenance.derivedFrom` lists members and `mergedSources` credits other suppliers. For properties that support fusion, `canonical=1` selects a combined reading. A public result can use `@fused` when all contributors are public, otherwise it needs a separate `@fused-public` result from eligible contributors. If no public location or result is available, the reading can be absent.

Changes to restrictions, source tier or licence classification can trigger a background refresh of affected clusters. While it runs, a public reader may see individual readings before a combined result becomes available. If you [choose another origin for a source](federation-onboarding.md#choose-or-switch-the-origin-of-a-source), the combined readings follow within about a minute. Once a peer is chosen, they prefer your other sources. When the peer's records are shown, your own readings and locations of that source no longer count. Check [licensing](licensing.md) before reusing data.

### Exact fire-density cell suppliers

Each `/observations/grid` cell is `[longitude, latitude, count, sum, max]`. Match it by position to `cell_contributors`. The numbers and credits come from the same database snapshot. `native_sources` lists the feed IDs counted in that cell. `sources` and `contributors` identify [display credits](speed-coverage.md#selected-display-contributors). Two credits can share a source ID.

If `lineage_complete` is false, known credits may still be present. Wholly unknown cells omit the display fields. The collection's source list cannot identify the suppliers of a particular cell.

### Readings by stated confidence

`minConfidence` on latest and grid requests accepts `low`, `nominal` or `high`. Fractions below 0.3 count as low, below 0.8 as nominal and the rest as high. Supplier classes (including `l`, `n` and `h`) count too. When both are present the lower class decides. Readings with neither remain in the result. The filter applies before aggregation and credit selection.

### Captured credits on expanded readings

An observation returned through `expand=latest` carries its own `provenance` with attribution and any upstream or merged credits. Credit it separately from the feature. Native contributor IDs help with filtering but don't establish historical rights.

### Historical attribution

A sample's `extra.provenance.creditReceiptId` refers to an immutable `contributor_receipt`. The reader uses that snapshot even if a publisher later changes its terms. Missing or incomplete evidence stays unknown.

A rollup keeps distinct receipts for its samples and counts each measurement once. `/observations` returns `provenance` and `lineageComplete` for each bucket. Public responses omit the whole bucket when evidence is incomplete or any captured licence disallows public use. Operator responses can include incomplete buckets. `X-Data-License` describes the returned page.

## Raw payloads

Where allowed, [ingest](ingest.md#raw-payloads) stores distinct decoded responses as compressed blobs indexed by source and hash. The attempted poll ID ties files to a fetch. A repeated response reuses the existing blob. These files are private and separate from [public archives](archive.md).

No raw file is kept of a source that denies retention, or while an [erasure](federation-gdpr.md) of one of its records stands. What was kept before is deleted from every volume that ever held files of the source, unfinished and cached downloads included. A volume whose process is not running stays pending. [`raw purge`](ingest.md#raw-payloads) lists what is left.

| `rights.retention` | Eviction policy                                                                                                                      |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| `false`            | Skip raw storage.                                                                                                                    |
| Unset              | Keep the hot window and protected files.                                                                                             |
| `true`             | Also keep hourly samples for situation feeds through 14 days and flow feeds through seven. Reference tables retain the newest files. |

The hot window defaults to 48 hours. Protected files include the newest three per source, pinned blobs, the latest publication and bases for retained deltas. With retention enabled, reusable responses per URL also have protection. A quiet source can keep its last files indefinitely.

The [space budget](configuration.md#storage-and-retention) is a target per process directory. Eviction shortens the hourly windows, first for flow and then for situations. It then samples every six hours, then daily, before cutting into the hot window. Check `source_status.raw_hot_evicted_at` for that last case. An index row can outlive the file until the history window passes. Check [both volumes](ingest.md#a-second-ingest-process) before assuming a file is gone.

### Replay

Use [`raw replay`](ingest.md#raw-payloads) for situation feeds. Replay checks that the archive can reproduce the original roles, payload order and facts the reader used. Poll history keeps the role boundaries and an input digest for 31 days. Eviction can remove the files sooner.

For a reproducible snapshot, replay runs the current reader at the original attempt time with the configured OpenLR resolver. It compares content hashes with the last live revision before the next attempt and reports unchanged, changed, new, missing and unplaced records. Replay leaves the stored publication unchanged.

An `unavailable` result gives no comparison. Check that the archive volume holds every file and that the reader still takes the same inputs. Replay skips polls that need separate reference tables, session receipts, message history or state, and polls that covered only part of the live set.
