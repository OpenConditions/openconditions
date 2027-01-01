---
title: OpenConditions documentation
sidebar_label: Overview
slug: /
description: Find a road or weather feed, read current conditions from an API or run an OpenConditions instance.
hide_table_of_contents: true
---

# OpenConditions documentation

OpenConditions collects reports from independent publishers and serves them through one API. A map can show roadworks, a charging app can check for free connectors and a routing engine can avoid a reported closure. Each operator chooses which feeds to collect.

| Task                   | Where to start                                                                                                                                                               |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Check coverage         | [Find a feed](https://openconditions.org/feeds/), [check access](feeds.md) and [credit publishers](licensing.md).                                                            |
| Use an existing server | [Read the API](api.md), [follow live changes](public-stream-reconnect.md) or [get routing data](routing.md).                                                                 |
| Install                | [Try one feed locally](getting-started.md), [deploy with Docker Compose](compose.md) or [use OpenMapX](openmapx.md).                                                         |
| Run a server           | [Configure ingest](configuration.md), [plan storage and load](capacity.md), [set feed credentials](feed-credentials.md) or [back up and restore](backup-restore-upgrade.md). |
| Find a problem         | [Troubleshoot missing data](troubleshooting.md) or [monitor feeds](monitoring.md).                                                                                           |
| Share data             | [Collect reports](contributions.md), [connect a peer](federation-onboarding.md) or [publish an archive](archive.md).                                                         |
| Contribute             | [Set up a checkout](development.md), [add a feed](adding-feeds.md) or [explore the data model](model.md).                                                                    |

## Does an instance cover my area?

The [feed directory](https://openconditions.org/feeds/) lists sources the project knows about. On an individual server, check [`/coverage`](api.md#check-coverage) for a first estimate, then [query your area](api.md#get-road-events). A listed feed may need credentials, have no events in your area or only allow private use.

[How OpenConditions works](how-it-works.md) explains what runs on the server and where requests go.
