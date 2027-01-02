# @openconditions/hazards

The [hazards domain](src/descriptor.ts) builds alert and natural hazard situations and `fire.frp` readings. Check the [provider limits](../../docs/provider-coverage.md) before treating an area without records as clear. Keep [licence and source evidence](../../docs/adding-feeds.md#licences-and-terms) for the observation and any geometry added separately.

## Alerts

The [CAP reader](src/cap/) handles Common Alerting Protocol 1.2 messages. Within one parse, updates and cancellations supersede referenced messages. Their reference chain determines the group. The generic `cap` format reads the `alerts` role and can use `index` for file listings and `areas` for warning cells. Review the [Canadian access restrictions](../../docs/provider-coverage.md#canadian-alerts-and-weather) before using any Datamart listing.

NWS GeoJSON uses CAP fields and can place a zone-only warning using the `zones` role. An NWS `ends` later than `expires` extends that alert. [NSW RFS](NSW-RFS.md) uses incident numbers across message revisions. [JMA](../../docs/jma-ingestion.md) reads native XML, with a separate [rights and lifecycle implementation](src/jma/).

MeteoAlarm resolves EMMA codes through its region file and other codes through a checked-in alias table. Unresolved regions can keep codes without geometry. To refresh the data from the repository root, run the appropriate command and review the diff.

- `pnpm tsx scripts/gen-meteoalarm-aliases.ts` reads the Redistribution Hub's CSV. Pass `--from FILE` to use a local copy.
- `pnpm tsx scripts/gen-hr-county-shapes.ts` downloads and simplifies Croatia's county boundaries to about 100 metres. It requires `unzip`. Use `--from FILE` for an extracted `AdministrativeUnit.gml`. For these NUTS3 locations retain the DGU credit, dataset date and link, and modification notice for “Upravne jedinice INSPIRE” under the [Croatian Open Licence](https://data.gov.hr/otvorena-dozvola).

## Fire, smoke and earthquakes

NASA FIRMS and EUMETSAT SLSTR supply transient fire radiative power readings per pixel. A detection cannot establish the extent of a fire. WFIGS combines incidents and available perimeters by IRWIN ID. EFFIS provides burnt areas and NOAA HMS supplies smoke polygons by density.

USGS combines recent and windowed GeoJSON by shared identity. [GeoNet](../../docs/provider-coverage.md#geonet-earthquakes) combines history and preferred QuakeML solutions. For a rejected revision, compare the event, preferred origin and preferred magnitude clocks with [the worker's acquisition checks](../../services/ingest/src/pipeline/geonet-checks.ts). An unselected magnitude cannot advance a solution. The worker preserves the previous records and cursor on conflict.

EONET and GDACS omit categories supplied by direct sources. Check the [format implementations](src/formats/) before adding a second copy of the same event.
