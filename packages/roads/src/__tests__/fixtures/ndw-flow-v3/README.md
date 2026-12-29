# NDW DATEX II v3 flow fixtures

These samples come from NDW / Rijkswaterstaat's [site table](https://opendata.ndw.nu/snelheden_en_intensiteiten_configuratie_meetlocaties.xml.gz) and [measurements](https://opendata.ndw.nu/snelheden_en_intensiteiten_meetgegevens.xml.gz), captured on 16 October 2026. See the [NDW reuse information](https://www.ndw.nu/service/copyright) and the [feed's CC0 1.0 declaration](../../../../../../feeds/roads/nl.jsonc).

`sites.xml` and `measurements.xml` keep the headers, station revisions and two whole stations. `GAD02_Amstd_31_0` has 24 speed and volume channels with length bands, all-vehicle totals and zero-input speeds. `RWS01_MONIBAS_0010vwa0108ra` has four all-vehicle channels, including speeds without input counts. The reduction removed other stations and normalized namespace prefixes and whitespace with ElementTree. It left measurement values and metadata unchanged.

## Full capture provenance

The v2 and v3 snapshots differed by one minute in HTTP Last-Modified time. Measurement instants, aggregate speeds and volumes matched across 19,190 stations. Both yielded the same 145,464 channel keys and values apart from the lane field. The v3 capture had no lane assignments, compared with 143,989 assigned readings in v2. Station geometry differed at 2,873 sites. See [how to interpret the feed](../../../../../../docs/provider-coverage.md#ndw-traffic-speed) and [the publisher's conversion notes](https://mogin.nl/publicaties/Verkeersinformatie/Verkeersdata/vigerend/changelog.html).

| Decoded input                                              | Bytes       | SHA-256                                                            |
| ---------------------------------------------------------- | ----------- | ------------------------------------------------------------------ |
| `measurement.xml`                                          | 353,298,081 | `154c429d1301d153b0d98890894aa2a2c9c10566a1074ecc6b65714743f3fd1e` |
| `snelheden_en_intensiteiten_configuratie_meetlocaties.xml` | 147,095,451 | `0a07df0ecd4527b4f246db9e6de2d94413386f14fd6b678d1c58b7f6d525eb42` |
| `trafficspeed.xml`                                         | 52,528,547  | `b7220360c7ce12e363aa6e6b5806454baa5bbd0178599f7666bac9645df05c55` |
| `snelheden_en_intensiteiten_meetgegevens.xml`              | 69,646,745  | `b3adfa4a4fa6452c0a3c173aa06dc5dcd7ed4fb66dc7762f241dfd17e6804b52` |
