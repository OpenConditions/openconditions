---
title: Use Japan's earthquake and warning feeds
description: Share a JMA request budget, opt into incomplete warning coverage and interpret partial results after a restart.
---

# Use Japan's earthquake and warning feeds

The Japan Meteorological Agency (JMA) publishes rolling indexes of recent reports. OpenConditions can show earthquakes and warnings it has seen. **An empty response or a missing warning does not mean an area is safe.** Check [JMA's own information](https://www.jma.go.jp/) for current warnings.

## Set up the worker

The catalogue includes `jp-jma-quakes` and `jp-jma-alerts`. Neither needs an account. Every worker using the same public IP for JMA must use the same database and the same `OPENCONDITIONS_JMA_EGRESS_ID`. Pick a stable name for that connection. Separate databases or names split the accounting and can exceed the provider's limit.

1. Set `OPENCONDITIONS_JMA_EGRESS_ID` in the ingest environment. For warnings, also set `OPENCONDITIONS_JMA_WARNING_COVERAGE=incomplete` if you accept the limitations above. Without that exact value the worker refuses warnings. With [Compose](compose.md#other-settings-and-feed-credentials), put these settings in `ingest.env`.
2. Restart or recreate the worker.
3. [Review and approve](feeds.md#approve-feeds) the desired IDs, which starts polling. Check [feed status](feeds.md#check-the-result) and `/situations?source=jp-jma-quakes` or `/situations?source=jp-jma-alerts`. Expect `partial` and `JMA rolling-index coverage incomplete` even on successful publication. Look for an advancing publication time.

## Incomplete warning initialization and recovery

On the first successful warning poll, ingest records the observed weather and volcano reports and the incomplete coverage status in one database transaction. An empty index can initialize an empty state. A restart or a new version reloads the stored areas, releases and report positions. If the installed reader cannot read them, the poll fails without contacting JMA and the error names the stored version. Install a version that reads it. Deleting the state would forget past releases. Recent indexes refresh every minute and longer indexes hourly. They can fill some gaps after downtime. They cannot reconstruct a complete list of active warnings.

If you withdraw the `retain` use of a JMA feed, its polls stop. Ingest deletes the downloaded reports and empties the XML in the stored state. It keeps each report's clock, identity and release or cancellation, so a warning that ended does not come back when you grant the use again.

An omitted area keeps its previous warning until an explicit release or publisher expiry. A message cancellation has different semantics and fails a warning poll. Earthquake reports for one event can supply complementary fields. Cancelling one report family removes its contribution. Earthquake state ages out after 30 days by the source revision clock.

## If updates stop

The workers share a budget of 8,000,000,000 bytes per UTC day. Each request reserves up to 8 MB in advance. A retry costs another reservation. Failed transfers can leave the full reservation charged until the next UTC day. Restarting cannot reset the counter.

A two-minute poll accepts up to 1,000 selected messages per channel. Weather and volcano reports share a 16 MB input limit, including cached bodies, with room reserved for the next response. The private download cache has a 45-day horizon and a 25,000-entry limit. An oversized batch leaves the previous publication in place. Cache reuse alone cannot advance network freshness. If a JMA feed's files may no longer be kept, ingest deletes the downloads kept for it and refuses further polls of that feed. The scheduler skips [raw archival](ingest.md#raw-payloads) for JMA even when enabled globally.

## Supported reports and rights

The worker reads native JMA XML for earthquake families VXSE51 to VXSE53, weather VPWW55 to VPWW57 and volcano VFVO50. It preserves native shaking intensities and leaves unknown occurrence times unset. It supplies no warning area polygons or independent forecasts. Unsupported XML semantics can reject an entire poll.

Retain the credit “Japan Meteorological Agency; normalized by OpenConditions (CC BY 4.0)” and the [source and licence links](https://www.jma.go.jp/jma/en/copyright.html). OpenConditions is responsible for normalization under the [XML reuse notice](https://xml.kishou.go.jp/considerationforxml.pdf).

The [office and credit checks](https://github.com/OpenConditions/openconditions/blob/main/packages/hazards/src/jma/rights.ts) cover participating authorities as well as the publishing office. An unreviewed partner can block a report, including a release. For warnings the affected product, event and editorial office keep their last accepted content and expiry until a strictly newer permitted revision arrives. Other units can still publish. An unresolved rights check blocks the whole earthquake poll.
