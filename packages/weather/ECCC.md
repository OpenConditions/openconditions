# Canadian MSC/CA surface observations

[`ca-eccc-weather`](../../feeds/weather/ca.jsonc) joins GeoMet `swob-stations` and `swob-realtime` by MSC identifier. A station needs `data_provider=MSC` and `dataset_network=CA`. A reading must come from `msc-observation-atmospheric-surface_weather-ca-1.1-ascii` with `data_pvdr-value=MSC`. These labels identify the service and network. They establish no claim about hardware ownership. The parser excludes other networks, marine and partner datasets and unmatched observations. It preserves CRS84 longitude and latitude. Measurements belong to the station.

The [product overview](https://eccc-msc.github.io/open-data/en/msc-data/obs_station/readme_obs_insitu/) applies the [ECCC Data Services End-use Licence](https://eccc-msc.github.io/open-data/en/licence/) to GeoMet observations. Use `LicenseRef-ECCC-Data-Servers-End-use` and retain “Data Source: Environment and Climate Change Canada”. The grant includes agreed contributor redistribution rights. It excludes unauthorized third-party rights, personal information and official marks. The adapter excludes records carrying additional originator notices in `data_attrib_not-value` pending review.

## Measurement policy

The [parser](src/formats/eccc.ts) follows the SWOB-XML guide v8.17, sections 4.5 to 4.7 and 6.5.3. It requires numeric QA100, exact units and finite values within physical bounds. Negative codes, QA0, 10, 15, 20, missing or unknown QA, strings and arrays fail this check. A supplied data flag excludes that measurement, including derived, estimated, adjusted, incomplete and trace values. Trace precipitation cannot establish zero. GeoMet advertises wind and precipitation flags. The projection cannot exclude qualifiers missing from temperature or humidity responses.

The supported readings are temperature (`Cel`), relative humidity (`%`), ten-minute mean wind speed (`km/h` divided by 3.6), wind direction (`deg`) and hourly precipitation sum (`mm`). Intervals end at the observation time. That timestamp must agree with `obs_date_tm`, cannot be in the future and must be less than one hour old. Readings expire one hour after measurement, including during outages.

When comparing revisions of a station channel, check observation time first, then correction level (`orig`, `CCA` through `CCZ`), then processing time. A conflicting tie rejects the publication. An explicit invalid value or suppression can expire a prior reading. The stored decision survives replay and restart. Missing channels alone have no such effect.

## Acquisition and publication

The worker requests metadata daily and readings every ten minutes with a 90-minute overlap. Earlier corrections may be missed. Requests allow one response per role, up to 1,000 stations or 2,000 observations and 8 MiB each. Counts, unique identifiers and actual features must agree. A continuation link or a partial response fails the poll. Use observation-date sorting alone. Multi-field sorting can return an empty response even with HTTP 200.

The worker updates metadata and readings under the same source lock. Invalid records or storage failures roll back publication and leave prior validators intact. Missing stations cannot be withdrawn by absence. Rights changes cannot replace a feature while old readings still carry the previous terms.

Back off or stop polling after persistent failures. The [MSC usage policy](https://eccc-msc.github.io/open-data/en/usage-policy/) asks clients making 86,400 requests per day or more to contact MSC. This feed uses GeoMet. The [Datamart restrictions for Canadian alerts](../../docs/provider-coverage.md#canadian-alerts-and-weather) apply separately.
