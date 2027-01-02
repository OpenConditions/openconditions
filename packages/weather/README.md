# @openconditions/weather

The [weather domain](src/descriptor.ts) maps current observations to `weather_station` features, individual `sensor_channel` components where available and `weather.*` or `road.*` readings. [Station helpers](src/station.ts) preserve measurement times and the interval a mean, sum or maximum covers. Check [the feed definitions](../../feeds/weather/) for the actual refresh schedule.

## Station lists and readings

- [FMI](src/formats/fmi.ts) joins Finnish station networks to observations from the weather multipoint coverage request. Review the configured bounding box and requested parameters together.
- [SMHI](src/formats/smhi.ts) checks Swedish core station metadata and latest-hour responses by parameter and unit. An active station moving between the two requires a metadata refresh.
- [ECCC](ECCC.md) reads Canadian GeoMet stations and quality-controlled current readings. Its source selection differs from the Canadian weather alert feed.
- [Digitraffic](src/formats/digitraffic.ts) reads Finnish road weather sites, station details and sensor values. Air readings belong to the station. Separate numbered surface sensors retain their own channels. Faulty, stale and unit-mismatched values drop out. A dry sensor gives no salt concentration or freezing point. Check the [sensor table](src/formats/digitraffic-sensors.ts) for codes and windows.

## DWD CDC current observations

[DWD](src/formats/dwd.ts) reads four ten-minute products in `now/` covering temperature, dew point, humidity, mean wind, maximum gust and precipitation amount. `RWS_10` sums precipitation over the preceding ten minutes. Do not treat it as a cumulative counter or rate. `-999` means missing, and zero is valid. The parser keeps quality codes without claiming certification. It selects each channel's latest usable measurement within an hour. Future or invalid UTC timestamps reject the update.

The [catalogue](../../feeds/weather/de.jsonc) requests daily station tables and hourly directory listings. It tracks ZIP names, modification times and sizes and revalidates unchanged versions after an hour. A ten-minute measurement interval does not guarantee ten-minute updates. Local limits cap each product at 1,600 archives and the poll at 240 request starts per minute, 3,000 requests, 16 MiB and 20 minutes. Exceeding a budget rejects the update.

The acquisition cache under `OPENCONDITIONS_RAW_DIR/acquisition` has a 32 MiB cap. Ingest discards stale entries after a day and invalidates the cache on configuration changes. A restart reserves an initial pacing window. Neither cached bytes nor HTTP 304 can renew observation expiry.

The station table can lag by one UTC day. The parser tolerates this delay without extending reading expiry. Conflicting coordinates reject the generation. The adapter cannot reconstruct historical station moves. A missing ZIP or directory entry cannot withdraw a station. See [sample provenance and credits](src/__tests__/fixtures/dwd/README.md).
