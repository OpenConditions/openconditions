---
title: Monitor feeds with Prometheus
description: Enable a private metrics port, scrape each ingest process and alert on missed polls, stale data and everything that waits for you.
---

# Monitor feeds with Prometheus

For a quick check, use `GET /status` for the HTTP service and [`GET /feeds/status`](feeds.md#check-the-result) for each feed's last poll and error. Enable Prometheus metrics to track patterns and alert on failures. Metrics are off by default.

## Who can read the metrics

Set `OPENCONDITIONS_METRICS_PORT=9464` in [ingest settings](configuration.md) and restart the process. Choose a free port different from the API port. The listener binds to `127.0.0.1` regardless of `HOST`. Without a token, run this from the same host, or inside the same container as ingest.

```bash
curl -fsS http://127.0.0.1:9464/metrics
```

Look for `openconditions_feed_poll_in_progress` with a label for each scheduled feed. The labels include feed IDs, domains and poll outcomes. They exclude record IDs, URLs, credentials and error messages.

For a separate scraper, set `OPENCONDITIONS_METRICS_HOST` to a private interface address, or `0.0.0.0` inside a container on an isolated network. Ingest refuses a non-loopback listener without a token.

1. Generate a dedicated token of at least 32 characters, for example with `openssl rand -hex 32`. Keep it separate from the [operator token](configuration.md#http-access), which grants access to restricted records.
2. Set `OPENCONDITIONS_METRICS_TOKEN_FILE` to the protected file inside each ingest container, or supply `OPENCONDITIONS_METRICS_TOKEN`. With [Compose](compose.md#other-settings-and-feed-credentials), both processes read `ingest.env`, so mount the secret on both if you enable the same listener there.
3. Restart ingest. Expect HTTP 401 without `Authorization: Bearer <token>` and a successful scrape with it. The listener uses plain HTTP. Keep it off public proxies and published Docker ports.

## Scrape configuration

For Prometheus on the same private network as the standalone Compose services, mount a copy of the token in the Prometheus container and add this job. Include `ingest-heavy` only if you run [a second ingest process](ingest.md#a-second-ingest-process).

```yaml
scrape_configs:
  - job_name: openconditions-ingest
    authorization:
      credentials_file: /run/secrets/openconditions-metrics-token
    static_configs:
      - targets:
          - ingest:9464
          # - ingest-heavy:9464
```

For other deployments substitute the actual service addresses. For a scraper sharing the loopback interface without a configured token, use `127.0.0.1:9464` and omit `authorization`. Check each target with `up{job="openconditions-ingest"}`. Expect `1` for every configured process.

## Metrics

Each process reports the feeds it polls. A selected feed that it cannot poll until you do something has no poll series. It appears in `openconditions_feed_waiting` instead, with the [reason](#when-a-feed-waits-for-you). On-demand feeds have no poll series either, and appear there when they wait. A feed you paused, denied or never selected appears nowhere. A standby replacement can serve scrapes before it owns any polls.

| Metric                                                     | Type      | Labels                      | Meaning                                                                                                                                                                                                 |
| ---------------------------------------------------------- | --------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `openconditions_feed_poll_total`                           | counter   | `feed`, `domain`, `outcome` | Polls finished or skipped                                                                                                                                                                               |
| `openconditions_feed_poll_duration_seconds`                | histogram | `feed`, `domain`            | Duration of finished polls, from fetch to publication                                                                                                                                                   |
| `openconditions_feed_records_written_total`                | counter   | `feed`, `domain`            | New, changed and restored records, excluding unchanged or superseded records                                                                                                                            |
| `openconditions_feed_poll_in_progress`                     | gauge     | `feed`, `domain`            | 1 while a poll runs, else 0                                                                                                                                                                             |
| `openconditions_feed_last_success_timestamp_seconds`       | gauge     | `feed`, `domain`            | `lastNetworkSuccessAt` of `/feeds/status`, absent until the feed has succeeded                                                                                                                          |
| `openconditions_feed_freshness_deadline_timestamp_seconds` | gauge     | `feed`, `domain`            | `freshnessDeadline` of `/feeds/status`, absent until a poll has set one                                                                                                                                 |
| `openconditions_feed_consecutive_failures`                 | gauge     | `feed`, `domain`            | `consecutiveFailures` of `/feeds/status`                                                                                                                                                                |
| `openconditions_feed_waiting`                              | gauge     | `feed`, `reason`            | 1 for a selected feed that [waits for you](#when-a-feed-waits-for-you), absent for any other                                                                                                            |
| `openconditions_feed_status_refresh_timestamp_seconds`     | gauge     | none                        | When the four gauges above were last read from the database, 0 until the first read                                                                                                                     |
| `openconditions_importers_halted`                          | gauge     | none                        | 1 while `GET /status` says `"importers": "halted"`, else 0                                                                                                                                              |
| `openconditions_recovery_held`                             | gauge     | none                        | 1 while `GET /status` says `"recovery": "held"`, else 0                                                                                                                                                 |
| `openconditions_storage_pressure`                          | gauge     | `place`                     | How short of room the `database`, `raw`, `archive` or `scratch` (temporary files) is: 0 none, 1 tight, 2 full, 3 critical. The database appears once its [size is declared](capacity.md#declare-limits) |
| `openconditions_storage_free_bytes`                        | gauge     | `place`                     | Bytes left before the place is at its limit, its reserve included                                                                                                                                       |

`outcome` is one of these.

| `outcome`               | Meaning                                                                                                                       |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `changed`               | The poll stored something new                                                                                                 |
| `validated_unchanged`   | The publisher confirmed what is stored                                                                                        |
| `complete_empty`        | The publisher lists nothing now                                                                                               |
| `partial`               | Some of the answer is missing or unusable. What is missing goes stale                                                         |
| `failed`                | Nothing usable came                                                                                                           |
| `held`                  | Nothing was asked or kept, for want of room or because of a limit                                                             |
| `missing_configuration` | Credentials or a login were missing, and nothing was sent                                                                     |
| `skipped_overlap`       | The previous poll was still running. Check [memory and polling load](ingest.md#a-second-ingest-process) if this happens often |
| `superseded`            | A decision or another process ended the poll, and it stored nothing                                                           |

A poll is also `failed` if it asked a single endpoint and ingest could not trust the answer, for example a list that names a record twice. The other endpoints of the feed go on.

The freshness deadline moves with each accepted poll. It is never later than the time the feed's records would expire without another one. A feed whose publisher never lists everything goes by its last success.

The counters and histogram reset at process start. Ingest copies the last success, freshness deadline, consecutive failure count and what each feed waits for from PostgreSQL every 15 seconds. A failed refresh leaves old values in memory. Check the refresh timestamp before relying on them. Scrapes read memory without starting a poll or querying the database.

## When a feed waits for you

`openconditions_feed_waiting` names the one thing to do first. `instance status` has the details.

| `reason`      | Meaning                                                                                  | What to do                                                                                            |
| ------------- | ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `review`      | Its terms or requests are others than you approved, or it was never approved             | [Review it](feeds.md#when-a-feed-needs-another-review)                                                |
| `withdrawn`   | The publisher of its importer took that back                                             | [Install another release](importer-releases.md#when-a-release-is-withdrawn)                           |
| `problem`     | Its importer does not start here or does not fit this version of ingest                  | Read the `problem` line in `instance status`                                                          |
| `credentials` | A credential is missing, was revoked or cannot be read, or a login lapsed or was refused | [Enter it or log in](credentials.md#if-a-feed-still-waits)                                            |
| `held`        | Its last poll [had no room or was over a limit](capacity.md#what-a-held-feed-waits-for)  | Read the `held` line in `instance status`. Some holds end by themselves, so alert only once one lasts |

`openconditions_importers_halted` is 1 if [no importer runs](compose.md#if-no-importer-runs) in the process, so that nothing new comes in. `openconditions_recovery_held` is 1 if the instance was restored and [waits for you to have it go on](backup-restore-upgrade.md#have-the-instance-go-on). It serves nothing until then, and its feeds do not appear as waiting. `GET /status` keeps answering with HTTP 200 in both cases.

## Alerting rules

Adjust these examples to each feed’s polling interval. `consecutive_failures` counts only polls that ended as `failed`. A feed that never delivered whole data has no freshness deadline, so `OpenConditionsFeedStale` cannot see it and `OpenConditionsFeedNeverFresh` does. The `up` alert detects failed scrapes of configured targets. It cannot catch a target omitted from the configuration, such as a heavy process you assigned feeds to. It also covers a lost database: ingest ends within half a minute without one.

```yaml
groups:
  - name: openconditions
    rules:
      - alert: OpenConditionsIngestDown
        expr: up{job="openconditions-ingest"} == 0
        for: 5m
        labels:
          severity: critical
        annotations:
          summary: "OpenConditions ingest {{ $labels.instance }} cannot be scraped"

      - alert: OpenConditionsImportersHalted
        expr: openconditions_importers_halted == 1
        for: 10m
        labels:
          severity: critical
        annotations:
          summary: "No importer runs on {{ $labels.instance }}, and nothing new comes in"

      - alert: OpenConditionsRecoveryHeld
        expr: openconditions_recovery_held == 1
        for: 10m
        labels:
          severity: critical
        annotations:
          summary: "The restored instance behind {{ $labels.instance }} is held and serves nothing"

      - alert: OpenConditionsFeedWaiting
        expr: openconditions_feed_waiting{reason!="held"} == 1
        for: 15m
        labels:
          severity: warning
        annotations:
          summary: "{{ $labels.feed }} is not polled until you act: {{ $labels.reason }}"

      - alert: OpenConditionsFeedHeld
        expr: openconditions_feed_waiting{reason="held"} == 1
        for: 3h
        labels:
          severity: warning
        annotations:
          summary: "{{ $labels.feed }} has been held for hours"

      - alert: OpenConditionsFeedNeverFresh
        expr: openconditions_feed_poll_in_progress unless openconditions_feed_freshness_deadline_timestamp_seconds
        for: 2h
        labels:
          severity: warning
        annotations:
          summary: "{{ $labels.feed }} is polled and has never delivered whole data"

      - alert: OpenConditionsFeedStale
        expr: time() > openconditions_feed_freshness_deadline_timestamp_seconds
        for: 10m
        labels:
          severity: warning
        annotations:
          summary: "{{ $labels.feed }} is past its freshness deadline"

      - alert: OpenConditionsFeedFailing
        expr: openconditions_feed_consecutive_failures >= 3
        for: 5m
        labels:
          severity: warning
        annotations:
          summary: "{{ $labels.feed }} failed {{ $value }} polls in a row"

      - alert: OpenConditionsStorageShort
        expr: openconditions_storage_pressure >= 1
        for: 5m
        labels:
          severity: critical
        annotations:
          summary: "{{ $labels.place }} is running out of room, and work has stopped"

      - alert: OpenConditionsFeedOverlapping
        expr: increase(openconditions_feed_poll_total{outcome="skipped_overlap"}[1h]) > 3
        for: 15m
        labels:
          severity: warning
        annotations:
          summary: "{{ $labels.feed }} takes longer to poll than its cadence"

      - alert: OpenConditionsFeedStatusNotRefreshed
        expr: time() - openconditions_feed_status_refresh_timestamp_seconds > 300
        for: 5m
        labels:
          severity: critical
        annotations:
          summary: "OpenConditions ingest {{ $labels.instance }} cannot read feed status from its database"
```
