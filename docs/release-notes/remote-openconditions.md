# Choose where OpenMapX reads conditions

Fresh installs leave all OpenConditions services stopped. For local data, set a stable `instanceId`, enable and start `openconditions-ingest`, then apply the selection to the API. Start `openconditions-contributions-api` after ingest if you accept crowd reports. On upgrade, check the selected services and keep your existing instance ID and secrets.

To read another operator’s public data, set `remoteEndpoint` to their HTTPS API base URL. That operator receives the areas and records you request. The local operator token stays on your instance. A remote endpoint takes precedence over local ingest. It does not provide a local traffic feed, crowd submission or federation. See [Using OpenConditions with OpenMapX](../../README.md#using-openconditions-with-openmapx).
