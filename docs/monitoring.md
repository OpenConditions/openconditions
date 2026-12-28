# Monitoring with Prometheus

The ingest service can report the health of its feeds as Prometheus metrics. They are off by default. Set `OPENCONDITIONS_METRICS_PORT`, for example to `9464`, and the service answers `GET /metrics` on that port, to its own host only until you [open it](#who-can-read-the-metrics).

The JSON endpoints stay as they are: `GET /status` for health checks and `GET /feeds/status` for the full state of each feed, its last error included.

## Who can read the metrics

The metrics port listens on `127.0.0.1`, whatever address the API's `HOST` names, so only processes on the same host (in a container, the same container) can read it.

For a Prometheus anywhere else, set two more variables:

- `OPENCONDITIONS_METRICS_HOST`: the address to listen on, for example `0.0.0.0` in a container, or one private interface's address.
- `OPENCONDITIONS_METRICS_TOKEN` (or the file `OPENCONDITIONS_METRICS_TOKEN_FILE` names): a token of at least 32 characters, for example from `openssl rand -hex 32`. A request without `Authorization: Bearer <token>` gets a 401. This token reads the metrics and nothing else: do not reuse the operator token, which also reads restricted sources.

The service refuses to start if the address is not a loopback one and no token is set, or if the metrics port is also the API's. The port speaks plain HTTP, so keep it on a private network even with a token: do not publish it with Docker's `ports`, and do not route it through a public proxy.

The metrics name feeds, their domains, their poll outcomes and, for a feed that relays several aggregators, those aggregators. They never carry a record id, a URL, an error message or a credential.

## Metrics

| Metric                                                           | Type      | Labels                         | Meaning                                                                                                     |
| ---------------------------------------------------------------- | --------- | ------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| `openconditions_feed_poll_total`                                 | counter   | `feed`, `domain`, `outcome`    | Polls finished or skipped                                                                                   |
| `openconditions_feed_poll_duration_seconds`                      | histogram | `feed`, `domain`               | Duration of finished polls, from fetch to publication                                                       |
| `openconditions_feed_records_written_total`                      | counter   | `feed`, `domain`               | New, changed and restored records as stored; one unchanged or superseded is not                             |
| `openconditions_feed_poll_in_progress`                           | gauge     | `feed`, `domain`               | 1 while a poll runs, else 0                                                                                 |
| `openconditions_feed_last_success_timestamp_seconds`             | gauge     | `feed`, `domain`               | `lastNetworkSuccessAt` of `/feeds/status`; absent until the feed has succeeded                              |
| `openconditions_feed_freshness_deadline_timestamp_seconds`       | gauge     | `feed`, `domain`               | `freshnessDeadline` of `/feeds/status`; absent until a poll has set one                                     |
| `openconditions_feed_consecutive_failures`                       | gauge     | `feed`, `domain`               | `consecutiveFailures` of `/feeds/status`                                                                    |
| `openconditions_feed_last_rejected_records`                      | gauge     | `feed`, `domain`               | `lastRejected` of `/feeds/status`: records the last poll that parsed could not use                          |
| `openconditions_feed_last_skipped_records`                       | gauge     | `feed`, `domain`, `reason`     | `lastSkipped` of `/feeds/status`: records or values that poll left unread                                   |
| `openconditions_feed_status_refresh_timestamp_seconds`           | gauge     | none                           | When the gauges above that restate `/feeds/status` were last read from the database; 0 until the first read |
| `openconditions_feed_aggregator_records`                         | gauge     | `feed`, `domain`, `aggregator` | Records of the aggregator in the last payload that parsed; 0 once it is gone from it                        |
| `openconditions_feed_aggregator_unplaced_records`                | gauge     | `feed`, `domain`, `aggregator` | Of those, the records of a subject the feed's own base does not hold                                        |
| `openconditions_feed_aggregator_contradicted_subjects`           | gauge     | `feed`, `domain`, `aggregator` | Subjects it states otherwise than another aggregator does, published as unknown                             |
| `openconditions_feed_aggregator_newest_record_timestamp_seconds` | gauge     | `feed`, `domain`, `aggregator` | The newest time it gives a record; keeps its last value once the aggregator is gone                         |

`outcome` is one of `changed`, `validated_unchanged`, `complete_empty`, `partial`, `failed`, `skipped_overlap` (the previous poll was still running) and `missing_configuration`.

The counters and the histogram start from zero with the process. The gauges taken from `/feeds/status` are stored in the database and survive a restart. The service reads them with one small query every 15 seconds, whether or not anything scrapes it, so a scrape neither queries the database nor starts a poll. If the database cannot be read, they keep their last values and the refresh timestamp stops moving.

The rejected and skipped gauges describe one poll, not a sum. A feed that polls its statuses apart from its records alternates between the counts of the two kinds of poll, so compare them over a window rather than from one scrape to the next.

The aggregator gauges exist only for a feed whose records name the aggregator they came through, today `fr-irve-charging`. They are kept in memory: absent after a restart until the feed's next poll that parses. The source writes the names, so at most 20 per feed are reported, of up to 40 letters, digits, dots, dashes and underscores.

Only the feeds a process polls are reported. A feed that is disabled, on demand, or waiting for a credential has no metrics. With [a second ingest process](../services/ingest/README.md#a-second-ingest-process), set the port on both and scrape both: each feed is reported by the one process that polls it.

## Scrape configuration

```yaml
scrape_configs:
  - job_name: openconditions-ingest
    authorization:
      credentials_file: /run/secrets/openconditions-metrics-token
    static_configs:
      - targets:
          - openconditions-ingest:9464
          # - openconditions-ingest-heavy:9464
```

Leave `authorization` out when Prometheus runs on the same host and no token is set.

## Alerting rules

These are starting points. Adjust the durations to your feeds: some are polled every minute, others once a day.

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

      - alert: OpenConditionsFeedOverlapping
        expr: increase(openconditions_feed_poll_total{outcome="skipped_overlap"}[1h]) > 3
        for: 15m
        labels:
          severity: warning
        annotations:
          summary: "{{ $labels.feed }} takes longer to poll than its cadence"

      - alert: OpenConditionsAggregatorSilent
        expr: time() - openconditions_feed_aggregator_newest_record_timestamp_seconds > 6 * 3600
        for: 15m
        labels:
          severity: warning
        annotations:
          summary: "{{ $labels.feed }} has had no new record from {{ $labels.aggregator }} for six hours"

      - alert: OpenConditionsAggregatorShrunk
        expr: openconditions_feed_aggregator_records < 0.5 * max_over_time(openconditions_feed_aggregator_records[1d])
        for: 30m
        labels:
          severity: warning
        annotations:
          summary: "{{ $labels.feed }} lost more than half of the records of {{ $labels.aggregator }}"

      - alert: OpenConditionsFeedStatusNotRefreshed
        expr: time() - openconditions_feed_status_refresh_timestamp_seconds > 300
        for: 5m
        labels:
          severity: critical
        annotations:
          summary: "OpenConditions ingest {{ $labels.instance }} cannot read feed status from its database"
```

A feed that has never succeeded has no freshness deadline, so `OpenConditionsFeedFailing` is the rule that catches it.

A feed stays fresh while one of its aggregators is silent, because the others still answer, so only the two aggregator rules show that. A small aggregator may have nothing new for hours: raise the six hours, or leave it out, if it fires without cause.
