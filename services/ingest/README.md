# Ingest

This service polls feeds, publishes records to PostgreSQL and serves the [read API](../../docs/api.md). [Run one feed locally](../../docs/getting-started.md) or [configure a persistent instance](../../docs/configuration.md).

## Feeds and credentials

Ingest contacts no publisher until you [review and approve a feed](../../docs/feeds.md#approve-feeds) with the `instance` command. [Update its importers](../../docs/importer-releases.md) with the same command. Then [set its credentials](../../docs/feeds.md#credentials). See [Overpass settings](../../docs/configuration.md#credentials) for OpenStreetMap requests.

## OAuth2 logins

Use [`feed-auth`](../../docs/ingest.md#oauth2-logins) to sign in, import a grant or check expiry.

## Configuration under OpenMapX

[Apply service settings and rotate credentials](../../docs/configuration.md#configuration-under-openmapx) from the host.

## A second ingest process

[Move feeds to a worker or retire one](../../docs/ingest.md#a-second-ingest-process). Keep each process's raw files on its own volume.

## Rolling deployments

Check [when a replacement can overlap](../../docs/ingest.md#rolling-deployments). Use a [stopped upgrade](../../docs/backup-restore-upgrade.md#upgrading) for schema changes.

## Raw payloads

[Inspect, replay and retain files](../../docs/ingest.md#raw-payloads). Before marking files missing, [check all ingest volumes](../../docs/backup-restore-upgrade.md#3-reconcile-the-restored-data-while-stopped).
