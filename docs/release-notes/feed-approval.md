# Approve feeds before the server contacts a publisher

A new instance selects no feed and contacts no publisher. It used to poll every bulk feed that needed no key. On-demand feeds and the nightly Fintraffic requests follow the same selection. The nightly Overpass speed limit lookup is off unless `OPENCONDITIONS_OSM_MAXSPEED_FALLBACK=true`.

- The instance keeps its feeds, their settings and the installed importers in its database. The [`instance` command](../feeds.md#approve-feeds) previews a change and applies exactly what it showed, without a restart.
- `OPENCONDITIONS_INGEST_FEEDS`, `OPENCONDITIONS_INGEST_FEEDS_EXCLUDE`, `OPENCONDITIONS_HEAVY_FEEDS`, `OPENCONDITIONS_FEEDS_DIR`, `OPENCONDITIONS_FEEDS_REMOTE_URL` and `OPENCONDITIONS_FEEDS_REMOTE_ENABLED` have no effect. Remove them. [Assign feeds to the second process](../ingest.md#assign-the-feeds) and [define feeds of your own](../configuration.md#catalogue-overrides) with the same command. The OpenMapX extension has no setting for feeds.
- Every image carries an [importer release](../importer-releases.md) with its catalogue and installs it. Newer releases can be installed without a new image once the project publishes them.
- `ca-eccc-alerts` is disabled. Ingest refuses to search Canadian Datamart directory listings under any feed ID. There is no live Canadian alerts source for now.
- The kernel schema is 2.0. `provenance.sourceFormat` accepts any well-formed label, so an instance can hold records whose parser it lacks. Federation refuses peers on kernel 1. Upgrade both sides. The protocol stays at 0.3.

OpenMapX’s install check has to apply the feeds the acceptance program needs. Pass `--configuration --instance-id <id>` to the program and apply the file it prints with `instance preview --file` and `instance apply` in the ingest container.
