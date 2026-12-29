# Standalone Docker Compose files

Follow [Deploy with Docker Compose](../../docs/compose.md) for the release requirement, private `.env`, external database setup and [bundled PostGIS recovery](../../docs/compose.md#backing-up-and-restoring-bundled-postgis). The 0.12.0 image lacks the database preparation command. [Start from source](../../docs/getting-started.md) if the files still pin it.

## Optional services

Choose [profiles and credentials](../../docs/compose.md#optional-services) for a second ingest process, crowd reports, federation or OpenLR. Keep local overrides separate from the generated YAML files.

## Checking the deployment

Run `pnpm gen:compose` in the repository root to regenerate both files from the service manifests and the release's OpenLR image pin. Run `pnpm check:compose` to check for drift. To verify the images after publication, follow [Checking the deployment](../../docs/compose.md#checking-the-deployment).
