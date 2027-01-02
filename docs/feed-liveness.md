---
title: Check a live feed
description: Probe a region file, interpret skipped feeds and warnings, and investigate a scheduled feed report.
---

# Check a live feed

For an installed instance, start with [feed status](feeds.md#check-the-result). Use the repository checker to find out whether a publisher still answers and the parser can read its response.

**This command contacts providers.** Check the terms and remaining quota first. Disabled feeds, including [Canadian Datamart alerts](provider-coverage.md#canadian-alerts-and-weather), are skipped without a request. For a parser change, try [a captured sample](feed-inspection.md) before requesting fresh data.

Run from the repository root with dependencies installed. Select a region file explicitly. Omitting all paths checks the whole catalogue.

```bash
out=$(mktemp -d)
pnpm feeds:check --keyless feeds/roads/lu.jsonc \
  --result "$out/check.json" --report "$out/report.md"
```

The result lists the feeds checked, skipped or unavailable. You can pass several region files or a domain directory. The output files are optional.

`--keyless` skips feeds that declare authentication or reference secret fields, even if credentials are present. Settings with public defaults remain eligible. Drop the flag only if you intend to use credentials from the [environment variables](feed-credentials.md). The checker cannot use credentials or a login stored in an instance.

## Read the result

| Outcome   | Next step                                                                                                                                                                                                                                                                                                                                                                           |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ok`      | Check record counts against the expected product and area. An on-demand probe covers one cell. Verify publication separately on the running instance.                                                                                                                                                                                                                               |
| `warning` | Inspect the endpoint, reference data and parser counts. A connection error, a timeout, an HTTP error or an empty result produces a warning and a successful exit. Some providers have nothing to report. A web page in place of data counts the same, as publishers often show their maintenance notices that way. So does a list of which the parser leaves out a part on purpose. |
| `error`   | Check the response format and any rejected records. A parse error or an answer the parser refuses fails the check, and so does a feed that needs more requests or bytes than its limits allow.                                                                                                                                                                                      |
| `skipped` | Check the reason. Disabled feeds, missing configuration, keyed feeds in keyless mode and deliberately unprobed formats have different remedies.                                                                                                                                                                                                                                     |

If the web page or HTTP error is still there in the next report, look for the publisher's notice of a new address. Some publishers refuse other countries or cloud addresses, so compare with a check from another network before you change the feed.

[Italy's PUN](pun-qualification.md) needs a coordinated national download, so the checker skips it. [Japan's JMA](jma-ingestion.md) requires persistent request accounting. The checker warns without downloading its reports. Use the actual worker's status for both.

## Compare the French charging files

Before changing the parser or an endpoint of [`fr-irve-charging`](provider-coverage.md#french-irve-charging), save a report from the current version. Then compare the changed version with it. The status file changes every few minutes, so run both close together.

**Each run downloads about 165 MB from public servers** and needs about 2 GB of memory. Set `DATABASE_URL` to the instance's database. The run publishes nothing. It reserves its requests there, so it and a poll of the feed never ask at the same time. It stops without asking while a poll runs, or where you denied the feed's display. Rebuild after switching versions because the script uses the built packages.

```bash
out=$(mktemp -d)
pnpm build:domains
pnpm exec tsx scripts/qualify-irve.ts --full-files --out "$out/before.json"
```

Switch to the changed version. Run the comparison in the same shell.

```bash
pnpm build:domains
pnpm exec tsx scripts/qualify-irve.ts --full-files \
  --baseline "$out/before.json" --out "$out/after.json"
jq '{counts, byStatus, rejected, skipped, problems}' "$out/after.json"
```

An empty `problems` list and exit code 0 mean that the records fit together and no total fell by more than a tenth. Compare `byStatus`, `rejected` and `skipped` with the first report yourself. A changed rule can move points between statuses without changing the totals. Explain the differences in the pull request.

| Field          | What it tells you                                                                                                                                                                   |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `health`       | The publisher's own state for each aggregator. Anything except `OK` is a problem on their side. Report it on [transport.data.gouv.fr](https://transport.data.gouv.fr/) if it lasts. |
| `aggregators`  | Rows and newest status for each aggregator. `unplaced` rows name a point that the national list lacks or gives no usable position.                                                  |
| `contradicted` | Points that read `unknown` because two aggregators disagree.                                                                                                                        |

The script checks the files. [Check the publication](feeds.md#check-the-result) separately on a running instance.

## Investigate a scheduled report

The [Feed liveness workflow](https://github.com/OpenConditions/openconditions/actions/workflows/feed-liveness.yml) runs on `main` on Mondays at 06:45 UTC and can also run manually. It checks the whole catalogue in keyless mode. The issue report can contain warnings even when the job succeeds.

1. Open the run summary and download the `feed-liveness` artifact within three days. Check the commit, attempt and coverage in `check.json`. A missing or incomplete result leaves coverage unknown.
2. Read `out.md` for the affected IDs and `execution.json` for reporting failures. Installation, build, validation or upload failures can fail the job independently of any provider.
3. Before closing a past report, compare its IDs with the feeds checked successfully. Removed, disabled, keyed and unprobed sources still need separate review.

Only a complete validated check with warnings or errors can create or refresh the bot's `feed` issue. The workflow leaves issue state to maintainers. Keep manual notes outside the managed section. An ambiguous issue match, changes inside that section, a missing label or a failed readback can stop reporting. Inspect the current issue and run evidence before retrying. An interrupted update may already have reached GitHub.
