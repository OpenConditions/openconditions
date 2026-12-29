---
title: Locate a DATEX report without coordinates
sidebar_label: Location tables
description: Diagnose skipped geometry and check the edition, precision and usage limits of German and Dutch location references.
---

# Locate a DATEX report without coordinates

A poll can finish successfully even if the parser can't place some reports. Check `lastSkipped.no_geometry` for that [feed](feeds.md#check-the-result) and look up the reason in the ingest log. [Inspect a sample](feed-inspection.md) before adding a new location table. The response may already contain coordinates.

## Check the coordinate system

The reader looks for published geometry first. Fallbacks include a sequence of at least two plausible WGS84 pairs in an extension and a single display position with finite `latitude` and `longitude`. A display point gives a marker position, not the length of a closure.

If a publisher uses projected coordinates without naming the projection, set `srsName` on the feed descriptor after checking the publisher's format. For example, Mecklenburg-Vorpommern can prefix a UTM easting with zone 33. Reading `33342865` as degrees puts the position outside the valid range and the parser rejects it.

## The TMC location table

Alert-C references identify points by country, table, edition and code. A code can move to another road between editions. Germany's bundled [BASt Location Code List](https://www.bast.de/DE/Themen/Digitales/HF_1/Massnahmen/LCL/location-code-list.html) is edition 22.0, licensed under CC BY 4.0. Retain the Bundesanstalt für Straßenwesen (BASt) credit in `location.locationTable`.

A German reference to another edition can resolve only when every resolved point matches a road the report names. For a linear reference, check both ends. `viaRoadMatch` marks this fallback. A missing edition, unnamed road or disagreement prevents it. A distance along a state road network requires the corresponding network data.

A linear location follows the table's point chain. Adjacent codes can be kilometres apart. Check [binding and direction](graph-binding.md) separately before using a location for routing.

## Dutch VILD point fallback

The [bundled VILD tables](https://github.com/OpenConditions/openconditions/tree/main/packages/roads/src/tmc) cover Rijkswaterstaat / NDW editions 6.13.A and 6.14.A (CC0), because the NDW feed refers to both. A reference must name country `8`, table `6.13` or `6.14`, and version `A` exactly. Its code is looked up only in the edition it names, since a code can move, appear or disappear between editions. Only Method2 points without offsets or secondary locations qualify. Dutch RDS-TMC references and other VILD editions can't use this fallback.

Supplied geometry takes precedence. Table points carry `fuzziness: low_res` and `location.locationTable`, whose `version` is the edition used. GeoJSON preserves them. DATEX can carry the original Alert-C reference. [TraFF](traff.md#direction-and-wire-precision) can mark the point `LOW_RES` when the other export checks pass. These points cannot establish a routing restriction.

## Records that still cannot be placed

| Logged reason                           | What to check                                                                       |
| --------------------------------------- | ----------------------------------------------------------------------------------- |
| `no-alertc`                             | Inspect the logged location element and its children for another reference system.  |
| `no-reference`                          | Code zero is a placeholder. Look for actual coordinates.                            |
| `no-table`                              | Verify the country and table. Check redistribution rights before adding a snapshot. |
| `version-missing` or `version-mismatch` | Check the publisher's edition and any road reference.                               |
| `unknown-code`                          | Look up the code in the declared edition.                                           |
| `unsupported-reference`                 | Check for an unsupported form such as an offset or second VILD location.            |

To test the German resolver against records carrying both a reference and coordinates, export the CSV using the SQL in [validate-tmc-table.ts](https://github.com/OpenConditions/openconditions/blob/main/scripts/validate-tmc-table.ts). From a [built checkout](development.md), run `pnpm exec tsx scripts/validate-tmc-table.ts ground-truth.csv`. [The VILD import notes](https://github.com/OpenConditions/openconditions/blob/main/docs/location-reference-research.md) include source hashes, licence evidence and reproduction steps.
