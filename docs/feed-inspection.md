---
title: Inspect a captured situation feed
description: Reproduce a parse offline and trace a missing incident through validation, public filtering and export.
---

# Inspect a captured situation feed

If an incident disappears or changes shape in an export, compare its source bytes with the parser output and the records that reach each exporter. The inspector runs locally without a database, credentials or network requests. It accepts the `main` payloads of situation feeds only.

## Reproduce a sample

From the repository root, install dependencies and run `pnpm build` once. Use `jq` to read the report.

```bash
out=$(mktemp -d)
sample="$PWD/packages/roads/src/__tests__/fixtures/lta/incidents.json"
pnpm --silent --filter @openconditions/ingest inspect-feed sg-lta-events \
  --at 2026-06-28T10:00:00Z --payload "$sample" > "$out/sample.json"

jq '.inputs, .counts, .warnings' "$out/sample.json"
jq '.records[] | {id: .draft.id, validation, location: .canonicalPreview.location,
  effects: .canonicalPreview.effects, effectStates, projection}' "$out/sample.json"
```

The Singapore fixture produces three situations. All three pass validation and public filtering. To inspect just the first one, add `--id 'oc:situation:sg-lta-events:1id3hlp'` to the inspector command.

**Keep reports private until reviewed.** Drafts, the index and canonical previews can contain restricted source material even when every public export is empty.

## Use your own sample

Use the decoded bytes from [the original poll](ingest.md#raw-payloads). If the archive only has an index entry left, a fresh download cannot reproduce the old input. For an available compressed blob, use `zstd -dc` to decompress it into a protected file first.

- Set `--at` to the original fetch time including `Z` or a UTC offset. The inspector evaluates effects and exports at this instant. Record `git rev-parse HEAD` alongside a report to compare parser versions.
- Repeat `--payload` in the original order for pages from **one poll**. The report lists each input's SHA-256 and length. The limit is 64 regular files totalling 32 MiB decoded. These bounds do not limit parser memory or CPU.
- Use `--feeds-dir /absolute/local/feeds` for a local [catalogue override](configuration.md#catalogue-overrides). The inspector ignores the feeds an instance defines itself. Disabled and discovered feeds can be inspected without enabling them.
- To find an ID, add `--list` and pipe the result to `jq '.records[] | {id, kind, headline}'`. The index covers up to 20,000 drafts without validation or exports. Replace `--list` with `--id` for an exact match. A preview can contain up to 100 selected situations. Selection happens after parsing.

## Read the report

1. Compare `counts.parsed` with `selected`, `valid` and `publicEligible` under `counts`. Several source rows can form one situation. Check `accounting`, `rejectedByParser`, `snapshot` and `truncatedBySource` where available. Input without the list its format holds stops the inspection with an error. An empty parse can still mean that every record was skipped. Check the bytes and the snapshot contract before assuming the publisher withdrew every incident.
2. Compare each `draft` with `validation`. Invalid drafts stay in the report. Valid ones have a `canonicalPreview` with synthetic instance, revision and recording time. Check direction, geometry origin and each effect's own location. Coordinate order alone cannot establish travel direction.
3. Check `effectStates` at the chosen time and `projection.public` for [rights restrictions](licensing.md). A refusal here can leave exporter diagnostics empty. Only public-eligible previews reach `exports`.

### Explain XML losses

```bash
jq '.records[].projection | .traff.diagnostics[], .datex.diagnostics[],
  .cifs.diagnostics[] | {code, disposition, scope, path}' "$out/sample.json"
jq '.exports.geojson' "$out/sample.json" > "$out/situations.geojson"
jq -r '.exports.cifs' "$out/sample.json" > "$out/incidents.xml"
```

Use `.exports.traff` or `.exports.datex` to inspect the other XML formats. A null `reason` means the exporter emitted something. It can still omit an effect or reduce a field. Look up `path` as a JSON pointer into `canonicalPreview`. Use the stable `code` for comparisons.

| Example diagnostic                                                | What to compare                                                                                       |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `vehicle_specific_effect` or `restriction_evidence`               | Check which vehicles the restriction applies to and whether the target format can express that group. |
| `coarse_location`, `geometry_to_point` or `geometry_to_endpoints` | Compare the stored extent with the geometry each exporter kept.                                       |
| `unrepresentable_geometry`                                        | Look for a gap, a repeated vertex or a zero-length part in a TraFF line.                              |
| `unrepresentable_direction` or `direction_not_exported`           | Check whether the exporter withheld a message or omitted only the direction.                          |
| `effect_ended`, `effect_time_unknown` or `unsupported_timing`     | Check the evaluation time, recurring periods, exceptions and any inherited timing.                    |
| `field_precision_reduced` or `conflicting_effects`                | Inspect the emitted values. TraFF can round delays to whole minutes.                                  |

For a reproducible difference, try `fi-digitraffic-events` with `digitraffic/weight-restriction.json` in the same fixtures directory. GeoJSON preserves the vehicle restriction. The three XML exporters withhold the situation with `vehicle_specific_effect`. The diagnostics cover selected losses, so compare the actual output with the preview even when the list is empty.

## When the API differs

Check [feed status](feeds.md#check-the-result) and [replay the poll](storage.md#replay) to compare with stored revisions. The inspector has no reference tables, OpenLR resolution, [road graph binding](graph-binding.md), fusion or database history. A live response also depends on expiry, withdrawals, deduplication and query bounds. Run the [TraFF reader checks](traff.md#independent-reader-checks) to compare Java and CoMaps. Test the actual client separately for replacements, cancellations and reconnects.
