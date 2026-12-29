---
title: Find candidate feeds
description: Search public mobility catalogues and check whether OpenConditions already uses a distribution.
---

# Find candidate feeds

Use `feeds:discover` to find datasets worth investigating before [adding a feed](adding-feeds.md). It reads public metadata and the repository's regional definitions, including disabled ones. It leaves the feed catalogue unchanged and never downloads samples or subscribes to a provider.

From the repository root, build the domains once and choose the catalogues to query.

```bash
pnpm install --frozen-lockfile
pnpm build:domains
out=$(mktemp -d)
pnpm feeds:discover --catalog mobidrom --catalog latvia \
  --format markdown --output "$out/candidates.md"
```

Repeat `--catalog` for each of `mobidrom`, `belgium` or `latvia`, or omit it to query all three. For a machine-readable report, use `pnpm --silent feeds:discover`. The default is JSON on standard output. The output directory must exist. Paths under `feeds/` and files ending in `.jsonc` are refused.

A complete report exits with `0`. Exit `2` means some metadata was unavailable or unreadable. Check the diagnostics before drawing conclusions about missing sources. Exit `1` indicates a problem with the arguments, workspace, local inventory or output. For `workspace_build_required`, rerun the preparation commands above.

## How to read the queue

Each distribution starts at `needs_review`. One dataset can have several distributions, such as a file download and an MQTT subscription.

| Priority             | What to investigate                                                                                                                       |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `research_gap`       | The catalogue suggests a downloadable product with a public licence in an area and domain without known coverage. Verify the actual area. |
| `research_extension` | Compare with existing coverage. Does the source add sites, fields or fresher readings?                                                    |
| `review_constraints` | Check access, rights, transport, format and possible overlap with an aggregator.                                                          |
| `already_configured` | Follow the matched endpoint or CKAN dataset to the current feed before proposing another one.                                             |

For instance, a car park in North Rhine-Westphalia may already be in MOBIDROM's regional bundle. Check the publisher and site IDs. A matching title proves little. The comparison omits local overrides, resolved catalogue children and individual sites. A metadata update date says when the listing changed, so check the timestamps on the data itself.

A distribution's licence takes precedence over the dataset fallback, even when the distribution's declaration cannot be resolved. Check the exact licence version and any extra conditions. An `accessURL` may lead to a sign-up page, and even a CC0 listing may require a subscription. Verify access, publication rights and [withdrawal semantics](adding-feeds.md#updates-and-withdrawals) separately.

## What the adapters read

The [adapters](https://github.com/OpenConditions/openconditions/tree/main/scripts/lib/feed-discovery) request only the configured metadata URLs. They refuse redirects and never follow links supplied in a response. Each catalogue has 90 seconds and 30 MiB in total, with 30 seconds and 10 MiB per request.

- MOBIDROM and Belgium use CKAN `package_search` for public active datasets, up to 20 pages of 100 items. Changing counts, repeated IDs and premature empty pages make the result incomplete.
- Latvia uses the mobilityDCAT RDF/XML endpoint. The parser supports only a subset of RDF. Unsupported structures, unresolved catalogue references or exceeded bounds can leave gaps.

**Review reports before sharing.** The renderer removes contact fields and most query values, but paths and free text can still contain private details or credentials.
