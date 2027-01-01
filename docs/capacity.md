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

**Removal is final.** After you apply, ingest deletes the readings left out, with their history, in the background. They leave the API, peers and later exports within minutes for most feeds. Archive files from earlier nights keep them until those files [expire](archive.md). Old versions of a site can show its lanes until the revision history ends, seven days by default. If you add an output again, it starts empty with the next poll.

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
- **measured** comes from up to 300 of the feed's polls on your instance in the last seven days.
- **unknown** means that neither can tell. A new feed has no measured downloads, writes or storage until it has been polled. The total then shows a lower bound.

Database writes count the database's write-ahead log while a poll is stored. Other work at the same time is included, so the low end is closer to the feed's own share. Device writes stay unknown until you [measure them](#measure-your-own-hardware). Memory is the most that the readers of each size may use together.

Most publishers offer one file for their whole area. Tell the instance which area you need, as west, south, east and north, and the preview names the feeds that fetch more than that. The area does not filter the download. The preview reports a feed as inside only when its declared bounds fit. The percentage counts current records that lie entirely inside the area. It stays unknown if any record lacks a location. Even 100% says nothing about where the next incident will be.

```bash
instance preview --area 4.7,52.2,5.1,52.5
```

No estimate contacts a publisher.

## Declare limits

The service can see the free space of its own volumes. It cannot see how much room your database has or what the disk under it writes, even if both run on the same machine. Declare the limits you want it to keep.

```bash
instance preview --limit database=200GB --limit downloads=50GB
```

| Limit             | Meaning                                                                                    |
| ----------------- | ------------------------------------------------------------------------------------------ |
| `database`        | The size the database may grow to. Leave room on the disk for its log and temporary files. |
| `reserve`         | The part of `database` kept free for control, withdrawals and repair. A tenth by default.  |
| `database-writes` | Write-ahead log in a day.                                                                  |
| `device-writes`   | Writes to the disk in a day. Needs `device-factor`.                                        |
| `device-factor`   | Bytes the disk receives for each byte of log, as you measured it.                          |
| `downloads`       | Downloads in a day.                                                                        |

An apply that adds load is refused if even the low end of the range passes a limit. It is also refused if it adds a feed while the database is already inside its reserve. You can always remove feeds or outputs. `--limit <name>=none` removes a limit.

Some costs nobody can tell in advance. The preview lists them under `To accept, or to try with less first`, and an apply is refused until you accept them. This happens in three cases.

- A new feed brings a lot of data and has never been stored here. Feeds of traffic measurements always count as such.
- One change adds ten or more new feeds whose writes and storage are unknown.
- The high end of a total passes a limit you declared, and the change raises it.

Start with fewer feeds or outputs and look at the costs after a day. If you accept the risk, add `--accept-uncertain-cost`, which the printed command already contains. If the list changes before you apply, run the preview again and check the new risks. The decision records what you accepted. Other unknown costs stay a warning.

## When space runs out

**Without a `database` limit nothing stops the instance before the disk is full.** With one, ingest checks the room every 30 seconds and stops work in this order.

| Room left                  | What stops                                                                           |
| -------------------------- | ------------------------------------------------------------------------------------ |
| Less than two reserves     | New raw files, nightly archives, road graph rebuilds and requests to on-demand feeds |
| Less than the reserve      | Polls of readings, facilities and prices                                             |
| Less than half the reserve | Polls of road events, warnings and other situations                                  |

If ingest cannot read the free space of a place for 90 seconds, it treats that place as having less than two reserves and begins no large write there. Polls that were running carry on.

Ingest keeps deleting expired data, applying withdrawals and answering reads from storage. A feed that stands still has `lastOutcome` `held` in `/feeds/status` with the reason. Its records expire as usual and are never shown as current. Nothing you selected is thinned out. Work goes on by itself once there is a quarter more room than the point where it stopped. If a large download turns out not to fit, ingest drops it and fetches it again once it does. An archive or rebuild that found no room runs as soon as there is some.

The raw file and archive volumes are checked in the same way, with a reserve of a tenth of the volume and at most 5 GiB. A full raw volume stops raw files and never the polls, except for feeds that build on files they keep there.

**These checks cover free space, downloads and writes.** An apply compares the estimates with the limits you declared. While it runs, ingest enforces the size of the database and the space on its own volumes. It does not stop work when a day's downloads or writes pass their limit. It does not judge processor load, the memory of PostgreSQL, temporary files, or the room that the write-ahead log, a vacuum or a recovery needs. Leave room for those yourself.

To make room, narrow outputs, deselect feeds or shorten [retention](configuration.md#storage-and-retention). PostgreSQL reuses the space of deleted rows and rarely gives it back to the disk, so the reported size may stay the same. Raise the limit if the disk has room. For alerts, see [storage pressure](monitoring.md#metrics).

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
