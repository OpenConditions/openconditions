# Choose where OpenMapX reads conditions

Local installs still start ingest and the contributions API by default. Set a stable `instanceId` at install. Updating from 0.10.0 keeps your service selection, instance ID and secrets. Older hosts without `--skip-service` leave both services off on a fresh install. Enable them manually for local data.

To read another operator’s public data without running local services, pass `--skip-service openconditions-ingest --skip-service openconditions-contributions-api` to both preview and install on hosts that support these flags. Set `remoteEndpoint` to the operator’s HTTPS API base URL at install. Disable `crowd-reports` under **Admin → Integrations** when you skip the local contributions API.

The remote operator receives requested areas, filters and record IDs. The local operator token stays on your instance. A remote endpoint takes precedence over local ingest and does not provide a local traffic feed, crowd submission or federation. OpenMapX also routes without the extension. See [Using OpenConditions with OpenMapX](../../README.md#using-openconditions-with-openmapx).
