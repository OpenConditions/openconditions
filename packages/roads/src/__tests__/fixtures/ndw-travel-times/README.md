# NDW DATEX II v3 travel-time fixtures

These samples come from NDW / Rijkswaterstaat's [route table](https://opendata.ndw.nu/reistijden_configuratie_meetlocaties.xml.gz) and [travel times](https://opendata.ndw.nu/reistijden_meetgegevens.xml.gz), captured on 29 December 2026 and published under [CC0 1.0](https://docs.ndw.nu/algemeen/data-gebruiksvoorwaarden/).

`routes.xml` and `readings.xml` keep the document headers and seven whole sites. The reduction removed the other sites and added a line break after each one. Every attribute and value is as published.

| Site                           | Why it is here                                                           |
| ------------------------------ | ------------------------------------------------------------------------ |
| `ABM01_1084_1086`              | A short city street with a middling timeliness score.                    |
| `RWS08_VZP_001`                | A fast road, main carriageway at both ends, every score above 99.        |
| `POV01_AFR_22a_A28`            | Runs from a main carriageway to an exit. The table states the end first. |
| `POV01_RWS1_OPR_32b`           | Marked faulty, with a duration of -1.                                    |
| `PGL03_N311-3_ri_1-2`          | A duration of -1 without an error: data for less than 60% of the route.  |
| `RWS01_MONIBAS_0281hrl0209ra0` | Made from loops, so it is not read. It states no travel time type.       |
| `GRT03_MORO_3043_2`            | Made from number plates, so it is not read. Its error has a duration.    |

| Decoded input                                       | SHA-256                                                            |
| --------------------------------------------------- | ------------------------------------------------------------------ |
| `reistijden_configuratie_meetlocaties.xml`          | `9b0f5f410d3ef114bf69068b95680f05fefab48e195455b832ef60300c64867b` |
| `reistijden_meetgegevens.xml` (published 19:27 UTC) | `65736b8cf648f4d9bb1a57d2c917f8eba7b7a089aa0b791ef71854dcf2131478` |
