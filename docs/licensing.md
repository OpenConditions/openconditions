---
title: Check permissions and credit publishers
sidebar_label: Permissions and credits
description: Decide what you may display, store and share, then keep the right notices with individual records, images and derived results.
---

# Check permissions and credit publishers

OpenConditions doesn't relicense the data it collects. Check the provider's terms for your intended use. The [software licences](https://github.com/OpenConditions/openconditions/blob/main/LICENSING.md) cover the code. OpenStreetMap-derived data has separate ODbL obligations.

## Check a source before using it

For example, to review Finnish road events on a [local server](getting-started.md), run:

```bash
curl -fsS http://127.0.0.1:4100/sources | jq '
  .sources[] | select(.id == "fi-digitraffic-events") |
  {attribution, license, licensing, terms, notice, permissions, restricted}'
```

Read the linked terms and evidence. Check each use separately, including display, retention, commercial use, redistribution and redistribution of derived results. Treat `unknown`, `NOASSERTION` and missing evidence as unresolved. A feed with no account requirement can still limit reuse. Permission to display a camera location doesn't grant permission to copy its images.

Each use is checked where it is exercised. Denying one takes effect at once:

| Denied use     | What stops                                                                                                                             |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `display`      | Every read of the source, with operator access too, and everything worked out from it                                                  |
| `redistribute` | Public reads and exports, federation and the nightly archive                                                                           |
| `derive`       | Fused readings, grids, segment speeds, weekly profiles, free-flow speeds, derived congestion and routing outputs, for the operator too |
| `retain`       | Raw files, the documents pollers resume from, past states, federation and the nightly archive                                          |

For public products of several sources `derive` also has to be granted on evidence. Commercial use is not checked, because OpenConditions doesn't know who calls it.

What a peer sent follows the same table and the uses in its grant. A view shows only what was granted for display, and a grid counts only readings that may be worked into products, whoever measured them. Each output and the use it needs are listed in [the source](https://github.com/OpenConditions/openconditions/blob/main/packages/core/src/source-exits.ts).

The [administration API](administration-api.md), previews and setup exports hold counts, settings and the rights in force. They never contain a record of a source, whatever its uses are.

Some feeds relay records of other publishers. A record whose own publisher names a licence OpenConditions doesn't know, or one that bars redistribution or commercial use, is left out. The [feed status](feeds.md#check-the-result) names these publishers with their licence text under `unlicensedSources` and counts the records under `lastSkipped.unlicensed`. This applies to Open Charge Map and the MobiData BW charging and parking feeds. MobiData BW licenses its collections as a whole, so a source listed there as having none comes under the collection's. Open Charge Map doesn't, so there a record needs a licence of its own.

MobiData BW publishes a list of its sources with their licences, which OpenConditions reads once a day. A record whose source isn't in the list, or that names no source, is left out until a later list names it, with `not in the source list` as its text in `unlicensedSources`. A source listed without any statement on its licence counts as one with an unknown licence. If the list can't be read, the last accepted one applies. Without any list, nothing of the collection is published.

A publisher in a MobiData BW collection can also change its licence. If OpenConditions doesn't know the new text, it publishes nothing more from that publisher and ends its live values. Sites and prices stored under the earlier licence stay for 14 days, which leaves time to read the new terms. Check `unlicensedSources` when sites stop updating, and [report the text](https://github.com/OpenConditions/openconditions/issues) if it permits redistribution and commercial use. If the new licence is known to bar either, the stored sites end with the next poll.

Public reads, public exports, federation and the nightly archive exclude restricted sources. The record's own licence and all stated upstream licences must permit redistribution without share-alike terms. [Operator access](api.md#access-and-errors) can return additional records for private use. Recheck permissions before exposing results to other people or using data to calculate routes.

## Credit what you use

Keep the attribution in the returned record, including upstream publishers, `mergedSources` and required notices. The current catalogue may have changed since acquisition. `X-Data-License` alone can't identify the correct credit for an individual result.

### Traffic exports

Keep the licence header with the file and retain matching [JSON records](api.md#get-road-events) with their `provenance`. An export can omit records after selecting candidates for the header. The current `/sources` list omits children and disabled sources. Requests can also see different snapshots. If you can't match an exported item to its captured credit and terms, resolve that gap before redistributing it.

For example, [Fintraffic's terms](https://www.digitraffic.fi/en/terms-of-service/) require credit, the licence link and an indication of changes. When you translate a report, keep the original credit and notice and identify the translation.

| Result                              | Where to find its suppliers                                                                |
| ----------------------------------- | ------------------------------------------------------------------------------------------ |
| A feature with expanded readings    | Use the feature's own provenance and each reading's captured provenance.                   |
| A merged or derived record          | Include the upstream chain of each contributing source.                                    |
| A fire-density cell                 | Use [`cell_contributors`](storage.md#exact-fire-density-cell-suppliers) for that cell.     |
| A road line coloured by speed ratio | Include the [geometry and ratio credits](speed-coverage.md#selected-display-contributors). |
| An hourly total                     | Check [historical provenance](storage.md#historical-attribution) and its completeness.     |

Two credits can share a source ID but require different notices. Deduplicate identical complete credits only. If some evidence is missing, show known credits and resolve the gap before publishing. Don't substitute a current licence or every source in the collection.

## Read the licensing object

`license` is the reviewed policy ID. `licensing` describes what to display and preserves the declarations behind it. A binding covers a specific subject such as data, imagery, a style, software or a service.

```json
{
  "version": 1,
  "bindings": [
    {
      "scope": "data",
      "subject": "Selected measurements",
      "license": { "kind": "spdx", "expression": "CC-BY-4.0" }
    }
  ],
  "declarations": [{ "text": "CC-BY-4.0" }]
}
```

Preserve SPDX expressions, including alternatives. A custom grant carries a `LicenseRef-` ID, namespace, label, version if supplied and terms URL. Use that captured definition. Don't choose a branch of an `OR` expression for someone else or infer rights from a name alone. An upstream `source` snapshot can carry its own attribution. Keep its original dataset and issuing publisher links.

### Captured attribution placement

For an individual record, check `provenance.attribution.licensing.bindings[].attribution`. The catalogue calls this field `attributionPolicy`. Check each binding for the relevant surface (`map`, `content` or `image`). Follow explicit visible branding, prominence and issuer requirements. Only use approved `compactText` or a local logo where permitted. Keep notices verbatim and full credits, licence links, conditions and changes directly associated with the item. Use details only where permitted. A recording or export needs a way to carry credit without interaction.

When [adding a feed](adding-feeds.md#licences-and-terms), give each placement override a basis, review date, primary evidence URLs and a reason. The [reviewed policies](https://github.com/OpenConditions/openconditions/blob/main/packages/ingest-framework/src/reviewed-attribution-policies.ts) and source-specific metadata govern capture. For example, MeteoAlarm's national issuing service comes from the actual warning. A country code alone can't identify it.
