---
title: Plan storage and load
description: Keep only the data you need, see what a selection takes to run, declare limits and measure your own hardware.
---

# Plan storage and load

One national traffic feed can write more than hundreds of event feeds. Before you approve feeds, decide what you need from them and how much your machine may take. These steps use the [`instance` command](feeds.md#approve-feeds).

## Keep only what you need

Some feeds deliver several kinds of data in one file. You can keep a part of it and leave the rest out. Everything stays available and you can change the selection at any time.

| Output        | What you get                                                                                          |
| ------------- | ----------------------------------------------------------------------------------------------------- |
| `speeds`      | Speeds and levels of service of each measurement site. Routing and the speed map read these.          |
| `volumes`     | Vehicle counts and occupancy of each site.                                                            |
| `channels`    | Readings of each lane and vehicle class. Needs `speeds` or `volumes`. This is often the largest part. |
| `overlays`    | Congestion worked out from the levels of service and shown as road events.                            |
| `history`     | Past speeds, hourly summaries, and what is made from them such as weekly profiles. Needs `speeds`.    |
| `traveltimes` | Journey times along routes, for feeds that publish them.                                              |

Preview a smaller selection for a feed you have approved.

```bash
instance preview --outputs nl-ndw-flow=speeds,overlays,history
```

The preview lists what the change adds and removes, how many readings go, what stops with them, and which federation peers gain or lose data under the grants they already have. Apply it with the command it prints. An output that the feed does not offer is refused with the list of those it does. `--outputs <feed>=all` goes back to everything.

**Removal is final.** After you apply, ingest deletes the readings you left out and their history in the background. Until it finishes, the whole feed stops polling and its current data stays out of reads, exports, federation and traffic tiles. Other feeds can continue. If the process restarts, cleanup resumes. If the feed lost approval, review it again before expecting cleanup to finish. Check `/feeds/status` for the next successful poll.

Archive files from earlier nights keep them until those files [expire](archive.md). Old versions of a site can show its lanes until the revision history ends, seven days by default. If you add an output again, it starts empty with the next poll.

The download stays the same size. A site's speed is still weighted over all its lanes before the lanes are left out, so the remaining values do not change.

### Collect a feed for routing only

By default a feed is collected for whatever it can serve. To poll a feed only if routing can use it, run `instance preview --uses <feed>=routing`. If routing takes nothing from the feed, it is not polled, and the preview says why. For example, a counter that measures at a single point gives no speed for a stretch of road. The feed's status is then `unused`. Some formats can hold both kinds of place. Such a feed is polled first and checked again with your next change or the next start of ingest. A grant a [federation peer](federation-onboarding.md) holds for such a feed changes nothing. A peer receives a part of what you collect for yourself, so the preview and `instance status` say that the grant brings it nothing new. To collect the feed for peers as well, run `--uses <feed>=display` or `--uses <feed>=all`, which takes the limit back.

## See what a selection takes

Every preview ends with the totals. Add `--costs` for each feed, or run `instance costs` for the feeds you have now.

```bash
instance costs
```

Each figure is a range with its source in parentheses.

- **declared** comes from the feed's definition, such as its interval and request limits.
- **measured** uses up to 300 of the feed's polls in the last seven days. Where these do not show the size of an answer, because it did not change or was not asked for, the trial tells it. A slower endpoint, such as a station list, counts at its own interval.
- **unknown** means that neither can tell. A new feed has no measured downloads, writes or storage until it has been polled. The total then shows a lower bound.

Database writes count the database's write-ahead log while a poll is stored. Other work at the same time is included, so the low end is closer to the feed's own share. Device writes stay unknown until you [measure them](#measure-your-own-hardware). The reader figures show how much heap readers of each size may use together. The ingest peak includes the parent, children and buffers in each Linux cgroup. The CPU figure includes work that ran in that group at the same time. Ingest reports CPU and peak memory as unknown when it cannot read the cgroup v2 counters.

Most publishers offer one file for their whole area. Tell the instance which area you need, as west, south, east and north, and the preview names the feeds that fetch more than that. The area does not filter the download. The preview reports a feed as inside only when its declared bounds fit. The percentage counts live features, situations and offers, plus the latest reading of each series. A record counts as local only if its entire geometry lies inside the area. The percentage stays unknown if any of these records lacks a location. Even 100% says nothing about where the next incident will be.

```bash
instance preview --area 4.7,52.2,5.1,52.5
```

No estimate contacts a publisher.

## Declare limits

The service can see the free space of its own volumes. It cannot see how much room your database has or what the disk under it writes, even if both run on the same machine. Declare the limits you want it to keep.

```bash
instance preview --limit database=200GB --limit downloads=50GB
```

| Limit             | Meaning                                                                                   |
| ----------------- | ----------------------------------------------------------------------------------------- |
| `database`        | The space available to the database, including working space and reserves.                |
| `reserve`         | The part of `database` kept free for control, withdrawals and repair. A tenth by default. |
| `maintenance`     | Room in `database` for checkpoints, vacuum and repair. Five percent by default.           |
| `cpu-ms`          | Ingest CPU time in milliseconds per day, as a whole number.                               |
| `peak-memory`     | Combined peak memory of the ingest roles.                                                 |
| `peer-egress`     | Federation payload bytes per UTC day.                                                     |
| `database-writes` | Write-ahead log in a day.                                                                 |
| `device-writes`   | Writes to the disk in a day. Needs `device-factor`.                                       |
| `device-factor`   | Bytes the disk receives for each byte of log, as you measured it.                         |
| `downloads`       | Downloads in a day.                                                                       |

An apply that adds load is refused if even the low end of the range passes a limit. Adding feeds or outputs also requires room for the current database, outstanding reservations, staging, temporary copies, write-ahead log, growth, maintenance and the safety reserve. Growth includes what the history of all your feeds is still to come to. History that is stored already counts once, as part of the current database, and the room that deleted rows and deselected feeds leave in its tables is used again. For a day of speed history allow up to 49 hours of samples, since the oldest day stays until its last hour expires and another hour passes. A late rollup can keep it longer. At first, when database statistics are missing, the trial budgets 1 KiB per sample or hourly summary. You can always remove feeds or outputs. `--limit <name>=none` removes a limit.

Some costs nobody can tell in advance. The preview lists them under `To accept, or to try with less first`, and an apply is refused until you accept them. This happens in three cases.

- A new feed brings a lot of data and has never been stored here. This includes traffic measurements. Adding unmeasured outputs such as lane detail or history also needs acceptance, even for an approved feed.
- One change adds ten or more new feeds whose writes and storage are unknown.
- The high end of a total passes a limit you declared, and the change raises it.

Start with fewer feeds or outputs and look at the costs after a day. If you accept the risk, add `--accept-uncertain-cost`, which the printed command already contains. If the list changes before you apply, run the preview again and check the new risks. The decision records what you accepted. Other unknown costs stay a warning.

## Choose how much to read from a peer

Every reading carries the time it was measured. In a dense source, such as the speeds of a national road network, almost every reading is therefore new with every poll, and a [federation peer](federation-onboarding.md#select-a-source) receives all of its selection again. Situations, sites and offers that stay the same aren't sent again.

| Readings in the selection | Sent for each poll | Work at the publisher | Work at the subscriber |
| ------------------------- | ------------------ | --------------------- | ---------------------- |
| 1,000                     | 1.1 MB             | 0.2 s                 | 0.2 s                  |
| 8,000                     | 9.2 MB             | 1.0 to 1.2 s          | 2.4 to 2.8 s           |
| 65,000                    | 74 MB              | 8 to 14 s             | about 20 s, estimated  |

These times come from a laptop that ran both databases. A server with a slow disk takes longer. If nothing changed, looking through 65,000 readings takes the publisher less than a second and sends about 11 kB.

**Select at most 5,000 readings of a source that is polled every minute.** That is about 6 MB a minute and 8 GB a day, for each peer that reads it. At five minutes between polls, 25,000 readings are the same load.

**As a publisher, multiply by your subscribers.** Every one of them gets its own pages. One source, polled every minute and read by 50 peers, takes this much.

| Source                                  | Requests a minute | Sent in a day |
| --------------------------------------- | ----------------- | ------------- |
| Nothing changes                         | 50                | 45 MB         |
| 500 situations, 20 change, with history | 150               | 3.5 GB        |
| 5,000 readings, all new                 | 400               | 425 GB        |

For the last row, a laptop that also runs the database answers all 50 peers within about 15 seconds of each poll, with the default number of connections. Every minute this takes about 7 seconds of processor time in the federation service and 15 in the database. A slower machine takes longer in proportion. If it needs more time than there is between two polls, your subscribers fall behind, so offer them smaller selections.

[Compression at the proxy](federation-onboarding.md#openmapx-network-and-archive) makes readings about eight times smaller. Pages are made a few at a time, so with many subscribers also [raise the number of connections](federation-onboarding.md#database-connections). To stay within a limit, offer each peer [only an area](federation-onboarding.md#select-a-source).

1. Set `properties` to what you use, such as `["traffic.speed"]`, and `area` to the region your users travel in.
2. After the first read, run `node dist/admin.js received` in the federation container. It shows how many records the selection holds.
3. If there are more, choose a smaller area. Several selections that share the same region between them cost as much as one.

A whole national speed source that is polled every minute isn't suited to federation. If its terms allow it, collect it yourself. The publisher can protect itself with the [`peer-egress` limit](#declare-limits) or offer [only an area](federation-onboarding.md#select-a-source).

## Qualify a high-volume feed

Declare a database limit before the first poll. Preview the feed with the outputs you want and check its terms and working space. For example, from a checkout you can preview the following selection without contacting its publisher.

```bash
instance preview --approve fi-fintraffic-flow --outputs fi-fintraffic-flow=speeds,history --limit database=200GB --costs
```

Applying the printed command authorizes ingest to contact the publisher. The next scheduled poll is then a trial, which measures what the feed takes here. A trial and every later poll keep to the limits in the acquisition plan and the feed definition. Where both specify a limit, the tighter one applies. For each missing limit, ingest uses the corresponding default of 512 requests, 512 MiB of responses or 300 seconds. For example, [Italy's PUN inventory](pun-qualification.md) allows four hours by default to read thousands of municipal files. Ingest checks the space before starting and as the work progresses. At the end of a trial, the history that this and all other feeds are still to build up has to fit as well. Later polls go by the room that is really left. If the network grows or you keep summaries for longer, `instance costs` warns as soon as the limit no longer holds everything that is to come. Hourly summaries more than a day behind hold high-volume polls until the primary has caught up, which it does as it starts.

Run `instance costs` and look for `qualified`. The trial reports the transfer and time for that poll, plus bytes per inserted or updated record if any changed. Records that the reader has to skip or that come too late do not fail it. `/feeds/status` counts them in `lastRejected`. For a rolling bulletin, the measurement covers the messages in the window, also those the reader withholds because of what they say. An alert missing from the window may still be active. A restore may also need another base download, a quota reset and time to refill history. Measure those separately.

A measurement stands until the feed is read another way. A new importer, other outputs or a move to the other worker lead to a new trial by themselves. A changed rate or interval, a pause or a few weeks switched off do not.

- `required` means the next poll is a trial. If it does not come, check the database limit and the reason in `instance status`.
- `running` means the trial is underway.
- `failed` means the last trial ended without a measurement, for example because the publisher was busy or the process crashed. The next one begins by itself, after ten minutes at first. Each further wait is three times as long, up to a day. Road events, warnings and other situations wait an hour at most. `instance costs` shows when. If you stop ingest normally during a trial, that one does not count and the next start begins it again.
- `over limit` means the feed was measured and does not fit a limit you declared. It sends no more requests. `instance costs` names the limit, the excess and what you can change. The feed goes on with its next poll once it fits, for instance after you raised the limit or paused another feed. For `peak-memory` a trial only answers for a peak that its own poll raised.

While a trial waits for live status, daily station lists and prices still arrive at their own intervals. If the process crashed during the last trial or its publication was rolled back, the whole feed waits. Once you have fixed the cause you can skip the wait. Run `instance pause <feed> --reason "<why>"`, check the version with `instance feeds <feed>`, then run `instance resume <feed>=<version> --reason "<why>"`.

## When space runs out

Without a `database` limit, high-volume feeds wait and other polls lack database size protection. Ingest checks space every 30 seconds and again when reserving room for a job. Jobs on the same volume share their reservations across ingest roles. When room gets tight, work stops in this order.

| Room left                  | What stops                                                                           |
| -------------------------- | ------------------------------------------------------------------------------------ |
| Less than two reserves     | New raw files, nightly archives, road graph rebuilds and requests to on-demand feeds |
| Less than the reserve      | Polls of readings, facilities and prices                                             |
| Less than half the reserve | Polls of road events, warnings and other situations                                  |

A reservation needs a fresh reading. If ingest cannot read a volume for 90 seconds, it also treats that volume as having less than two reserves. A failed check during a write can hold the poll before publication.

Set a `database` limit for scheduled road graph rebuilds, speed refreshes, route matching, baselines and weekly profiles. These jobs also wait when less than two reserves remain in the database.

Check the free space on the volume that holds the ingest process's temporary directory. A road graph rebuild stages the replacement regions there before changing the active graph. For PBF extracts, leave room above the reserve for the download limit (`OPENCONDITIONS_DOWNLOAD_MAX_BYTES`, 8 GiB by default), another 16 MiB and any files already staged. Ingest checks the volume again as files grow. If the staged replacement fails the space check, the current graph stays active.

Ingest keeps deleting expired data, applying withdrawals and answering reads from storage. A feed that stands still has `lastOutcome` `held` in `/feeds/status`. `instance status` adds [what it waits for](#what-a-held-feed-waits-for). Its records expire as usual and are never shown as current. Nothing you selected is thinned out. Work goes on by itself once there is a quarter more room than the point where it stopped. A feed whose last poll needed more room than there was waits until that much is free, and for a day at most, since its publisher may have sent far more than usual once. An archive or rebuild that could not start runs once it has room.

The raw file and archive volumes are checked in the same way, with a reserve of a tenth of the volume and at most 5 GiB. A full raw volume stops raw files and never the polls, except for feeds that build on files they keep there.

### When a day's limit is used up

Ingest adds up what the last 24 hours really took, including retries, failed polls and other jobs such as baselines. While that is past a limit for downloads, database writes, device writes or CPU time, as many feeds wait as it takes to make up for the excess, starting with the one that took the most. All other feeds go on. An unusually large answer counts once and is forgotten after a day.

Road events, warnings and other situations count but never wait for these limits. If you need a hard limit, set it in the network or on the machine.

`instance status` shows the reason. It names the limit and how much the feed took. Ask for the feed less often, keep fewer of its outputs or raise the limit.

A CPU, memory or device limit needs the matching measurement. Without it, feeds other than situations wait and say what is missing. A feed whose poll raised the ingest process past the memory limit waits a day.

Keep separate allowances for PostgreSQL, other services and full recovery, and check actual disk and network counters on the host.

### Deliveries to peers

The peer budget applies at delivery. An unused grant does not stop local polls. Each signed data response and public journal page reserves its payload bytes before sending. Retries count again. When a page no longer fits, requests return HTTP 429.

For [signed pulls](federation-protocol.md#5-reading-a-source), check the `Federation-Reason` header. With `delivery-day-spent`, the response can fit on a fresh day. With `delivery-too-large`, even the full daily allowance falls short. The error gives the response size in bytes. Ask for fewer grants or [narrow the selection](federation-onboarding.md#select-a-source) that needs the large page. If a single record still takes too much, the publisher can raise `peer-egress` to cover the page and the day's other traffic. [Check the exchange](federation-onboarding.md#check-the-first-exchange) again after the change.

The total of deliveries to peers resets at midnight UTC. Checks, refusals and erasure controls still go through and count toward the total. After a restore, a configured limit pauses data delivery until the next UTC day. The count excludes headers, connection traffic, static archive downloads and traffic added by a proxy. Use host counters for your full network bill.

To make room, narrow outputs, deselect feeds or shorten [retention](configuration.md#storage-and-retention). PostgreSQL reuses the space of deleted rows and rarely gives it back to the disk, so the reported size may stay the same. Raise the limit if the disk has room. For alerts, see [storage pressure](monitoring.md#metrics).

### What a held feed waits for

`instance status` prints a `held` line under each approved feed whose last poll could not run. The administration API gives the same reason as a code.

| Code          | What it waits for and what to do                                                                                                                                       |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `no_limit`    | A high-volume feed needs a database limit. [Declare one](#declare-limits).                                                                                             |
| `no_room`     | Too little room is left. Free storage or raise the limit. It goes on by itself once there is enough.                                                                   |
| `unmeasured`  | The room could not be measured. Check the database and the volumes.                                                                                                    |
| `rollups`     | The hourly summaries are more than a day behind, as after a long stop. Ingest catches up by itself. If it does not, check the log of its primary process.              |
| `budget`      | A day's limit is used up, the feed does not fit a limit, or a figure for one is missing. The line names it. [Ask for less or raise it](#when-a-days-limit-is-used-up). |
| `allowance`   | One poll took more requests, data or time than it may.                                                                                                                 |
| `trial`       | The poll that measures it ended without a measurement. [The next one begins by itself](#qualify-a-high-volume-feed), and the line says when.                           |
| `interval`    | An endpoint the feed needs may not be asked again yet. The line names it and the time. Nothing to do.                                                                  |
| `interrupted` | The poll was interrupted. The next one starts over.                                                                                                                    |

### If the disk is already full

On a full disk PostgreSQL first refuses writes and new connections, and stops once it cannot write its log. Ingest ends soon after. Until the database can write again, nothing can be changed, not even to deny a feed. The steps are for the bundled database under Compose, from the project directory.

1. Stop everything, so that nothing restarts in a loop or serves old data.

   ```bash
   docker compose stop
   ```

2. Free a few gigabytes on the disk that holds the database. Start with what has nothing to do with OpenConditions, such as unused container images (`docker image prune`) and old logs, or enlarge the disk. **Never delete files in the database's own volume.** Files under `pg_wal` look like logs, and the database cannot start without them.

   ```bash
   docker system df
   df -h
   ```

3. Start only the database. It repairs itself from its log and reports healthy.

   ```bash
   docker compose up --detach --wait postgis
   ```

   It can report healthy and still lack room. Run `docker compose logs --since 1m postgis`. If it says `No space left on device`, stop it again and free more.

4. Keep ingest stopped and reduce the load before it writes again. Look at the size of the database, then set a limit below what the disk can give it. Narrow or deselect the large feeds in the same change. `instance costs` shows which those are.

   ```bash
   docker compose exec --user postgres postgis psql -X -d openconditions \
     -c 'SELECT pg_size_pretty(pg_database_size(current_database()))'
   instance() { docker compose run --rm --no-deps ingest node dist/instance.js "$@"; }
   instance costs
   instance preview --limit database=40GB --deselect nl-ndw-flow
   ```

   Apply it with the command it prints.

5. Start the services and check them.

   ```bash
   docker compose up --detach --wait
   instance status
   ```

Ingest then deletes what has expired or was deselected. PostgreSQL uses that room again for new data. The database file stays as large as it was, except that past days of speed history give their room back to the disk. Feeds that don't fit under the limit are `held`. If the limit leaves no room at all, raise it or deselect more.

## Start from a preset

A preset writes a set of choices into a configuration file for the feeds you have selected. Edit the file, then preview and apply it like [any other](feeds.md#keep-the-selection-in-a-file).

```bash
instance preset regional --area 4.7,52.2,5.1,52.5 > configuration.json
```

| Preset      | Outputs                                                       | Raw files |
| ----------- | ------------------------------------------------------------- | --------- |
| `regional`  | `speeds`, `overlays`, `history` and `traveltimes`             | No        |
| `national`  | The same and `volumes`                                        | Yes       |
| `publisher` | `speeds`, `volumes`, `overlays` and `traveltimes`, no history | No        |

`channels` is in none of them. Add it where you need lanes.

## Measure your own hardware

A short test on a laptop says little about a server's disk. This procedure runs on your real machine from a [source checkout](development.md) with access to the ingest database. It reads counters and changes nothing in the database. The disk counters need Linux.

1. Find the disk that holds the database, for example with `lsblk`, and choose an output directory on another disk.
2. With ingest stopped, watch what everything else on the machine writes. One hour is enough if the other load is steady.

   ```bash
   export DATABASE_URL='postgres://…'
   pnpm qualify:capacity watch --name idle --out /mnt/other/capacity --hours 1 --device nvme0n1
   ```

3. Start ingest and wait until every feed has been polled. Watch a full day.

   ```bash
   pnpm qualify:capacity watch --name baseline --out /mnt/other/capacity --hours 24 --device nvme0n1
   ```

4. Change one thing, such as the outputs of a feed. Wait until the status shows it, then watch another 24 hours from the same time of day under the name `candidate`.
5. Compare the two.

   ```bash
   pnpm qualify:capacity compare --out /mnt/other/capacity --idle idle baseline candidate
   ```

The table shows a day of each layer. The device, the container, the write-ahead log and the tables overlap, so **never add them up**. Rows written are grouped by what they hold, such as latest readings or samples. The command also prints the `device-factor` to declare. It exits with 1 and says `Not a match` if the windows differ in length, time of day, number of polls or in more than one setting, or if the database restarted. Repeat such a window.

For the container's own writes and its highest memory use, add `--cgroup` with the cgroup v2 directory of the database container. If your disk reports lifetime writes only through another tool, have it write the byte count to a file and name that with `--device-bytes-file`. Compare the disk's own wear counter over weeks before you estimate its lifetime.

### Time a recovery

Do this on a test copy or in a maintenance window, as it stops the database without a clean shutdown.

```bash
pnpm qualify:capacity recovery --name crash-1 --out /mnt/other/capacity
```

When the command asks, kill the database, for example with `docker kill`, and start it again. The result has the time until the database answered, the time until each feed was read again, and any publication that was committed before and is missing after. `lost` and `missing` should be empty.
