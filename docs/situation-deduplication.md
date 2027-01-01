---
title: Combine duplicate reports for display
sidebar_label: Duplicate reports
description: Choose when to use dedupe=1 and understand why nearby reports can remain separate.
---

# Combine duplicate reports for display

Two authorities can report the same roadworks. Add `dedupe=1` to [a situation request](api.md#get-road-events) to show a single report when the evidence agrees. Omit it or use `dedupe=0` to inspect each source, track withdrawals or compare restrictions.

The result keeps one report's ID, geometry, effects and validity. `provenance.mergedSources` carries the other reports' source IDs, record IDs, attribution and upstream credits. The [stored records](storage.md) and individual lookups stay separate.

## Conditions for folding

Every pair in a group must come from different sources and be within 75 metres, or 250 metres with the same road reference after normalising case and whitespace. An intermediate report cannot connect two distant reports or two from the same source.

For a match on traffic effects, the reports must agree on classification, severity, certainty, plans, expiry and validity, including recurring periods and exceptions. They need at least one complete typed effect. Vehicle applicability, phases, lanes, actions, limits and affected features must agree. Missing details, unknown compliance or partially understood restrictions can keep reports separate.

Locations need `fuzziness: exact` and compatible directions, levels, carriageways and reference systems. Point coordinates can differ within the distance limit if altitude agrees. Lines, areas and effect geometries must match exactly. A positive or negative direction needs an identifiable axis, such as a road reference, an editioned Alert-C reference or the same OpenLR reference.

The first report in read order survives this match. Differences in translations, acquisition times, local effect IDs or the order of effects and phases don't decide it. Already combined reports stay separate to preserve nested credits.

## One measure from two publishers

A city and a motorway operator may describe the same works with different wording or validity. A second comparison looks for matching dates and overlapping extents. A street crossing a motorway can be zero metres away without following any part of it.

- The kinds must agree, treating roadworks and closure as one group. Compare the kinds of effect where present.
- Both reports must state a start and end. Normally each date must agree within 25 hours, capped at half the shorter duration. With at least half the headline words in common in a shared language, one date can differ by up to 31 days.
- At least 80% of one line must lie within 15 metres of the other, or 60% under the wider date rule. The shorter line must cover at least 30% of the longer. A point needs a matching headline and no conflicting road name.

The report covering the other survives. The service never drops a report with incompletely understood restrictions or unknown vehicle applicability. Two such reports stay separate.

## Queries, projections and limits

JSON, GeoJSON, JSON-LD and DATEX II compare records within a page, after public filtering and reporter redaction. Always follow the original cursor. A short page can have a successor, and another page may repeat a report. [TraFF](traff.md) and [CIFS](cifs.md) compare across their complete selections.

Comparing takes a limited time for each request. If very many finely drawn reports lie in one place, the service stops and returns the remaining ones as they are. `X-Dedupe` says `complete`, `partial` or, with `simplify`, `none`. Narrow the area if you need a complete result.

When you request `simplify`, the service returns simplified geometry and skips the comparison. The original extent is necessary to distinguish a short ramp from works along a corridor.
