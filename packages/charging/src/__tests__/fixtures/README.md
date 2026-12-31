# Charging fixtures

## Layout feeds

Live captures taken on 2026-10-06 between 02:11 and 02:14 UTC with
`curl -sS -m 60 -A "Mozilla/5.0"` (following redirects where the source
redirects), then trimmed to the records listed. Kept records are whole and
unedited; JSON was re-indented, CSV rows are as published with line endings
written as LF (the CSV reader takes CRLF and LF alike).

| File              | Source and licence                                                                                                                                                                                                                                 | Records kept                                                                                                                                                                                                                                           |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `be-vlg-mow.json` | https://geoserver.gis.cloud.mow.vlaanderen.be/geoserver/beleid/wfs?service=WFS&version=2.0.0&request=GetFeature&typeName=laadpunten_public&outputFormat=application/json&srsName=EPSG:4326&count=300&startIndex=0, Modellicentie Gratis Hergebruik | captured 2026-12-28 without the paging link: 50five at Schaliehoevestraat (two AC rows of one position), Medialaan (`semi-publiek`), Hagelberg (`ac_1_phase`) and Leuvensesteenweg (two DC rows, CCS); Alfen at Heidijk (no id); the collection header |
| `be-wal-spw.csv`  | https://geoservices.wallonie.be/geotraitement/spwdatadownload/results/c731a282-e378-49f3-8ab6-f9a90e7a5683/BORNES_RECHARGE_XY_31370.csv, CC BY 4.0                                                                                                 | `89b3a26e…` Namur (two connectors, the reprojection control point); `e1d3e1e0…` (150 kW); `fcd0395c…` (restrictions); `f9ac76b8…` (no operator, a garage); OBJECTID 12412 (no `EMPLACEMENT_ID`); BOM kept                                              |
| `hk-epd.geojson`  | https://portal.csdi.gov.hk/csdi-webpage/file-api?dataset_id=epd_rcd_1631080339740_69941&format=geojson&layer_name=geotagging, CSDI Portal Terms and Conditions of Use                                                                              | Yuen Chau Kok Complex (BS 1363 and Type 2); ELEMENTS Carpark (every DC standard); Shun Lee (Shopping Centre) Car Park (one Type 2)                                                                                                                     |
| `au-nsw.csv`      | https://opendata.transport.nsw.gov.au/data/dataset/be1c4de4-4517-4bd0-8a09-2965ddfc7179/resource/7bbb6461-e52d-4fe7-ace4-a15c30198de0/download, CC BY 4.0                                                                                          | OBJECTID 1 (`Upcoming`, `2x350kW & 2x175kW`); 16 (DC 50 kW); 324, 1099 and 1160 (three operators at one point, `Tesla Motors ` with its trailing space); 1006 (`AC` rating); 1070 (`22` without a unit)                                                |
| `au-vic.geojson`  | https://opendata.maps.vic.gov.au/geoserver/wfs?service=WFS&version=2.0.0&request=GetFeature&typeNames=open-data-platform:dcav_site&outputFormat=application/json&srsName=EPSG:4326, CC BY 4.0                                                      | `dcav_site.1` (`1 x CCS2, 1 x CHAdeMO`); `.14` (empty plug list); `.22` (every property null); `.137` (`Type 2` alone); `.144` (`CCS2` alone); `.33` (`… and …`); the collection header                                                                |

## Standard formats

### Shared with the decoders

The OCPI, OCPDB, NDW, Lithuanian and Digitraffic captures, and the DGT,
Slovenian, Lithuanian and Portuguese DATEX II ones, are read where the decoder packages
keep them (`packages/ocpi/src/__tests__/fixtures/`,
`packages/datex2/src/__tests__/fixtures/`; the test helpers `ocpiFixture` and
`datexFixture`); their sources, licences, capture dates and edits are in
those packages' READMEs.

### Live captures

Taken on 2026-10-06, trimmed to the records listed (kept records whole and
unedited, the envelope kept), and re-indented by the repository's formatter.

- `oicp-data.json` and `oicp-status.json`: captured at 02:45:56 UTC with
  `curl -sS -m 120 -A "Mozilla/5.0" --compressed` from
  https://data.geo.admin.ch/ch.bfe.ladestellen-elektromobilitaet/data/oicp/ch.bfe.ladestellen-elektromobilitaet.json
  and
  https://data.geo.admin.ch/ch.bfe.ladestellen-elektromobilitaet/status/oicp/ch.bfe.ladestellen-elektromobilitaet.json.
  Licence: opendata.swiss terms of use, "terms_by_ask" (BFE / ich-tanke-strom.ch).
  - Move (`CH*CCC`, facilities written as strings, `"22.0"`): the five EVSEs
    `CH*CCI*E22075` to `E22079` at one spot of the CERN esplanade (no pool, one
    position), and `CH*CCI*E20277` (`Occupied`), `CH*CCI*E22459`
    (`OutOfService`), `CH*CCI*E22896` (`Available`); the five CERN EVSEs are
    `Unknown`.
  - M-Charge (`CH*MIG`): the pool `CH*MIG*P*321`, four DC EVSEs.
  - Fastned (`CH*FASTNED`): `CHFASE410051` (`EvseNotFound`).
  - The status file holds the status record of each of these EVSEs. No live
    EVSE was `Reserved` (Available 11,512, Unknown 1,518, OutOfService 1,226,
    Occupied 988, EvseNotFound 4); the test writes that status itself.
- `overpass-charging.json`: captured at 02:46:45 UTC with
  `curl -sS -m 90 -A "OpenConditions-OsmCharging/1.0" -X POST https://overpass-api.de/api/interpreter --data-urlencode 'data=[out:json][timeout:25];nwr["amenity"="charging_station"](48.98,8.35,49.05,8.45);out center tags;'`
  (the `Mozilla/5.0` agent was answered 406). Licence: ODbL 1.0, © OpenStreetMap
  contributors. 14 of the 127 elements: the ways 1225082333 (Tesla
  Supercharger), 1482920894, 1225078992 (`socket:chademo=0`,
  `150kW;300kW`) and 1151646807; the relation 19682362 (no sockets); the nodes
  3194635651 (`ref:EU:EVSE` list), 3194635652 (bicycles and cars),
  5549850413 (an e-bike charger, `motorcar=no`), 10825071354 (`bicycle=yes`,
  Schuko only), 4793460914 (`fee=no`, `authentication:none`), 11553945999
  (`socket:type2_cable`, bare outputs), 8715570050 (`access=customers`,
  socket voltage and current), 13743952752 and 10237871211. No element of
  this area, of Germany or of Europe (Overpass searches on the same day)
  writes a `socket:type2:output` in watts; the `11000 W` case is an element
  the test writes itself.

### Publisher formats

- `bnetza.csv`: captured at 05:39 UTC on 2026-10-06 with
  `curl -sS -m 300 -A "Mozilla/5.0" -L` from
  https://data.bundesnetzagentur.de/Bundesnetzagentur/DE/Fachthemen/ElektrizitaetundGas/E-Mobilitaet/Ladesaeulenregister_BNetzA_2026-09-01.csv
  (the link the download page carried that day; 55,559,083 bytes), CC BY 4.0
  (Bundesnetzagentur.de). The BOM, the ten preamble lines, the header row and
  CRLF line ends are kept; 12 of 116,443 rows, each whole: 1010338 (two
  points, EVSE ids), 1149546 (six points, Eichrecht keys), 1084823 (`In
Wartung`, no EVSE ids), 1085129 (`Kostenlos`, a cable plug), 1142486 and
  1150139 (plug and power lists in one slot), 1048651 (three points of two
  plugs), 1010374, 1148160 (a free-text EVSE-ID), 1137340 (`AC CEE
5-polig`), 1125796 (`Eingeschränkt` with weekday and time lists) and
  1033006 (no payment systems).
- `irve-static.csv`: captured at 10:00 UTC on 2026-12-28 from
  https://www.data.gouv.fr/api/1/datasets/r/4ca78c71-4ea4-475d-bd3a-d4aef88f7bf8
  (the national access point's deduplicated consolidation, 132,939,184 bytes,
  184,553 rows), Licence Ouverte 2.0. The header and nine whole rows: the two
  PDCs of the station `FRBFCPVDIUF` (a tariff text); `FR073ERJ5G5279` and
  `FR073ESWBG5941` (`Mo-Fr 08:00-19:00`); `FR073E0HKH51125`
  (`Mo-Su 08:00-08:00`); `ATHTBE1012062` and `ATHTBE1012063` (one place, a station id
  each); `FRGFXED2240A001A01` and `FRGFXED2240A001A02` (`Non concerné` as the
  station id).
- `irve-tariffs.csv`: captured at 10:32 UTC on 2026-12-28 from
  https://www.data.gouv.fr/api/1/datasets/r/95b787a1-3c50-4bad-a51c-fa90ccc6661c
  (QualiCharge's OCPI tariff export, 19,275,296 bytes, 28,614 rows), Licence
  Ouverte 2.0. The header and three whole rows: the tariff of `FRBFCPVDIUF`'s
  two PDCs, and two of the versions of `FRSAST17310` (`DK*MON`), the later one
  first as in the file.
- `irve-dynamic.csv`: captured at 05:40 UTC on 2026-10-06 from
  https://transport.data.gouv.fr/resources/84098/download, Licence Ouverte 2.0.
  Four rows of 124,424: both PDCs of `FRBFCPVDIUF` (one out of service, one
  occupied; `+00:00` with microseconds) and the two `ATHTBE` PDCs (`Z`). The
  file holds 224,488 rows of which 57,155 repeat a PDC id. The feed now reads the
  file with its `origin` column, the aggregator of each row; the tests add it.
- `afdc.json`: captured at 05:44 UTC on 2026-10-06 with the documented demo key
  (`DEMO_KEY`, NREL's public demo key) from
  `https://developer.nlr.gov/api/alt-fuel-stations/v1.json?fuel_type=ELEC&country=all&status=E&access=public&limit=3&api_key=DEMO_KEY`:
  stations 1523, 6355 and 6405, the envelope kept. `afdc-more.json` is four
  more single-station captures from the same endpoint with the filters
  `ev_charging_level=dc_fast&ev_network=Tesla` (83915, Canada),
  `ev_connector_type=NEMA1450` (48640), `status=P` (63615) and
  `ev_charging_level=dc_fast&ev_connector_type=J1772COMBO&ev_network=Electrify America`
  (121703, a unit with a CHAdeMO and a CCS cable), their `fuel_stations`
  joined into one answer. Licence: NLR Developer Network terms. No capture
  has a unit of several ports; the test writes that unit itself.
- `nobil.json`: a documentation sample, not a capture. The first station is
  the datadump example of the NOBIL API documentation (v3.0, rev. 16.08.2026,
  https://info.nobil.no/images/API_NOBIL_Documentation_v3_20260816.pdf),
  with its string breaks mended and its escapes written as characters; the
  documentation writes a single connector's attributes directly under
  `attr.conn`. The second station (`NOR_09001`) is written for the test from the
  attribute reference (https://nobil.no/admin/attributes.php): the
  connectors keyed by index, as the data export writes them, with an EVSE id,
  a `Type 2 + Schuko` outlet and an RFID accessibility. CC BY 4.0
  (NOBIL by Enova).
- `eipa-*.json`: documentation samples, not captures. They are the example
  values of the EIPA reader documentation (https://eipa.udt.gov.pl/reader/docs),
  copied from the earlier OpenMapX fixtures (`pl-eipa-*.json`): the real files
  are issued on registration. One file per reader role: `eipa-pool.json`,
  `eipa-station.json`, `eipa-point.json`, `eipa-operator.json`,
  `eipa-dictionary.json` and `eipa-dynamic.json` (statuses stamped
  2026-07-29, which the tests use as the fetch time). The dictionary's
  charging modes, authentication and payment methods are the register's own
  tables (a 2024 copy of the reader's `dictionary.json` in
  github.com/m-wilkos/praca_inzynierska, `json/slownik.json`), not the
  documentation's abridged example, which numbered them differently; the
  points' charging modes are set to the matching ids (Mode 4 DC and Mode 3
  AC three-phase).
- `eipa-live.json`: nine pools of the served EIPA files with their stations,
  points, operators and dynamic records, downloaded at 15:57 UTC on 2026-12-30
  from https://eipa.udt.gov.pl/reader/export-data/ with a reader key and put
  into one file, a member per reader file. UDT allows reuse and asks to be
  named as the source (`feeds/charging/pl.jsonc`). Records are whole, but for
  repeated prices with the same date and amount at the Tesla points and the
  dictionary's countries, which are left out. 82881 has a price per minute,
  96964 (Tesla) a price history, 85063 a price of 163.00 zł, 85853 (Power Dot)
  two prices on one point, 105163 is suspended, 109230 has a start fee, 104899
  a minimum charge written as a price of 0, 88945 a point out of use, and
  84976 days cut into parts.
- `cynap.xml`: captured at 04:08 UTC on 2026-10-06 with
  `curl -sS -m 60 -A "Mozilla/5.0"` from
  https://fixcyprus.cy/gnosis/open/api/nap/datasets/electric_vehicle_chargers/
  (386,467 bytes, 171 points), CC BY 4.0 (Department of Electrical and
  Mechanical Services, Cyprus). The envelope as published and 6 of the 171
  `chargingPoint` rows, whole: `Petrolina GSZ Station (150kW)` (Type 2 and
  CCS on a 300 kW DC point), `OneTower 2301 (22kW)` (`unavailable`, no
  operating time), `CY*EVP*ELCA0003` (44 kW over two Type 2 plugs of 22 kW,
  access text), `CY*EVP*ENIC0007` (weekly hours written as a Python dict),
  `TEC-NICOSIA-ZINAS-KANTHER` (Type 2 listed twice) and `LIDL-L104` (three
  plug types, free-text hours).
- `chargy.kml`: captured at 04:08 UTC on 2026-10-06 with
  `curl -sS -m 60 -A "Mozilla/5.0" -L` from
  https://data.public.lu/fr/datasets/r/22f9d77a-5138-4b02-b315-15f306b77034
  (which redirects to Chargy's own KML export; 693,184 bytes, 526
  placemarks), CC0 1.0 (Chargy / data.public.lu). The document head and 6
  placemarks, whole and on the file's single line: Esch-sur-Alzette Brill
  (`CHARGING`), Lorentzweiler Parking Mairie (`OFFLINE`), SuperChargy
  Junglinster (`PREPARING`, 160 and 350 kW), SuperChargy Capellen direction
  Luxembourg (`UNAVAILABLE`, a device of three connectors), CFL multimodal
  (`FINISHING`, `SUSPENDED_EVSE`) and Cité Herrenberg III (`FAULT`). No live
  connector was `RESERVED`, `OCCUPIED` or `FAULTED`; the test writes those
  states itself.
- `evroam.geojson`: captured at 23:02 UTC on 2026-10-05 from
  https://services.arcgis.com/CXBb7LAjgIIdcsPt/arcgis/rest/services/EV_Roam_charging_stations/FeatureServer/0/query?where=1=1&outFields=*&f=geojson&resultRecordCount=2000
  (455,425 bytes, 638 features), CC BY 4.0 (Waka Kotahi NZ Transport Agency,
  EVRoam). 6 features, whole: OBJECTID 719366 (Ormiston, socketed and
  tethered AC groups), 719395 (bp charge Mangere, two CCS and two CHAdeMO),
  719417 (Paeratea, Type 1 CCS), 719705 (Waipapa, every group `Inoperative`),
  719878 (Epuni St, `Unknown` and `Inoperative`) and 719919 (Prestons,
  `is24Hours` `False`). Their `GlobalID`s and `OBJECTID`s are those of that
  day's reload.
- `tdx-station.json`, `tdx-live.json` and `tdx-rate.json`: captured in TDX's
  guest mode (no credentials; 20 calls a day per address) from
  `https://tdx.transportdata.tw/api/basic/v1/EV/{Station,ConnectorLiveStatus,ChargingRate}/City/Taipei?$top=10000&$format=JSON`,
  the stations and live states at 23:06 UTC on 2026-10-05, the rates at
  04:15 UTC on 2026-10-06. Open Government Data License, Taiwan, v1.0
  (交通部TDX平臺). The wrappers as published; the stations
  `33029464-STP6360001` (six Type 1 points of one gun each, no live state),
  `TPE0201U03` (two types, three points), `TPE0514` (two DC types, two guns
  per point, peak and off-peak rates) and `28371994-STP4900001` (one live
  state from 2026-01-05); every live row of the last three (16 of 1,627);
  and 7 of the 1,854 rate rows (two of `33029464-STP6360001`, all of
  `TPE0201U03`, the `C0094-1` and `C0095-1` connectors of `TPE0514`). No
  Taipei rate has a `DayType`; the weekday window is written by the test.
- `keco-info.json` and `keco-status.json`: documentation samples, not
  captures (the API needs a registered key). They are the JSON response
  examples of Korea Environment Corporation's OpenAPI guide
  (`한국환경공단_전기자동차 충전소 정보_OpenAPI활용가이드_v1.25.docx`, 2026-07-01,
  attached to https://www.data.go.kr/data/15076352/openapi.do), Korea Open
  Government License Type 1. The guide's JSON examples are not valid JSON
  (typographic quotes, no commas between items, `{생략}` for the elided
  items, stray spaces before the status example's values): the files hold
  the same fields and values in valid JSON, the values as the guide's XML
  examples write them. The tests add the chargers they need from the sample.
- `lta-batch.json`: a documentation sample, not a capture (DataMall answers
  only to a registered `AccountKey`). LTA DataMall API User Guide v6.10
  (1 Oct 2026, https://datamall.lta.gov.sg/content/dam/datamall/datasets/LTA_DataMall_API_User_Guide.pdf):
  §2.29 says the batch file returns every charging point "in a single file"
  and gives only its link; the record fields and example values are those of
  §2.28, Singapore Open Data Licence v1.0. The first location is the guide's
  example (`123 Road A`; the guide leaves the charger `id` blank, written
  here as the evId's registration code). The second, `45 Example Avenue`,
  is written for the tests from the same attribute table: a charger with a
  DC and an AC plug type priced per kWh and per hour and two evIds, one
  occupied and one available (the charger's own status 1), and a charger
  with one evId not available. The file's envelope is undocumented; it is written as
  DataMall's `{ "value": [...] }`, and the parser also takes a bare list.
- `lta-batch-live.json`: the same kind of sample in the live batch file's
  shape, written for the tests and not a capture. The shape is the one public
  readers of the file describe (December 2026: `motormetrics/motormetrics`
  `parse-batch.ts`, `hndrwn-dk/dailylah` `sources.py`): locations under
  `evLocationsData` beside `LastUpdatedTime`, `postalCode` without
  `locationId`, `operatingHours`, no charger `id`, AC/DC in `current`, the kW
  in `powerRating`, and the evIds under each plug type.
- `ocm.json`: full objects as the API returns them with `compact=false`,
  built from the public export `openchargemap/ocm-export` (commit
  `8e3bedca`, 2026-04-22): the records `data/LU/OCM-32021.json` (provider 26,
  Oplaadpalen.nl, CC BY-NC-SA 3.0), `data/SI/OCM-77677.json`,
  `data/US/OCM-7708.json` (provider 15, CarStations.com, no licence),
  `data/IE/OCM-311421.json` and `data/US/OCM-8538.json`. The export is
  written with `compact=true`, reference ids only; each id is replaced by
  the object of the same id in the export's `data/referencedata.json`
  (`DataProvider`, `OperatorInfo`, `UsageType`, `StatusType`,
  `SubmissionStatus`, `AddressInfo.Country`, and per connection
  `ConnectionType`, `StatusType`, `Level`, `CurrentType`), the shape the
  OpenAPI description's POI example shows. `MediaItems` and `UserComments`
  are left out. The API itself needs a key. Data licences per record as
  named by its `DataProvider`.

- `tii-dxp-static.json`, `tii-dxp-dynamic.json` and `tii-dxp-tariffs.json`: captured at 10:42 UTC on 2026-12-28 with `curl -sS` from https://dxp.tii.ie/ocpi/static, https://dxp.tii.ie/ocpi/dynamic and https://dxp.tii.ie/ocpi/tariffs. Licence: CC BY 4.0, Transport Infrastructure Ireland (TII), Data Exchange Platform. Six of the 1,286 locations, their EVSEs' statuses and the tariffs they name, each record whole and unedited; operators left without a record are omitted. ESB and ePower each have a location `35492516-…` (Tralee station) and EVSEs `1703` and `1704` (Tramore, Clonmel): 79 uids of that day's file belong to more than one operator. Weev's `268` is under the party `GB*WNI`, its EVSE ids bare numbers and its tariff with a VAT rate; EZO's Belmullet gives no `max_electric_power`.
- `ch-bfe-locations.json`, `ch-bfe-status.json` and `ch-bfe-tariffs.json`: captured between 10:22 and 10:40 UTC on 2026-12-29 with `limit=1000` and `limit=5000` pages of https://api.emobility-prod.prometheon.bfe.admin.ch/ocpi/locations, `/status?date_from=…` and `/tariffs`. Licence: opendata.swiss terms of use, "terms_by_ask" (BFE / ich-tanke-strom.ch). Six of the 10,258 locations, their EVSEs' statuses and the tariffs they name, each record whole and unedited, in the envelope of the role's first page. The two car parks of the Lucerne hospital (`CH*SIN`) share the EVSE uid `6b6f95fd-…`, which is `REMOVED` at one; IONITY Lully (`CH*IOY*249`) has tariffs with hours, and EVSEs whose state in the location list is older than their status; EVSE `1690` of Hotel Alpenland (`CH*SHE*430`) has no status record; the tariff `75115` that Fontaines-sur-Grandson (`CH*SUI*53543`) names is not in the API; Le Prese (`CH*AVI*420719`) lists no EVSE.
- `gr-myfah-static.json` and `gr-myfah-dynamic.json`: captured at 13:21 UTC on 2026-12-30 from the zip archives `GR.IDRO.static.data.latest.json.zip` and `GR.IDRO.dynamic.data.latest.json.zip` at https://electrokinisi.yme.gov.gr/public/static_files/. Licence: CC BY 4.0, Greek Ministry of Infrastructure and Transport, MYFAH (stated on data.gov.gr). Nine of the 4,396 locations and their records in the status file, whole and with their values unedited, reformatted. Akrata (`GR-WAV-S26182`, `GR-WAV-S65236`) lists the charge points `157410` and `157411` at both locations; Karenta Heraklion (`GR-PPC-Scs42359-L`) has the two that now stand at `GR-PPC-Scs42946-L`. Cafe Halfman (`GR-JLT-S350`) has a tariff with two parking prices and no condition; Cabino Coffee (`GR-EVZ-S0000207`) a `DEFAULT` tariff without a VAT rate and a connector without tariffs; Kotsovolos Menidi (`GR-PPC-Scs42231-L`) two prices on one connector. ELS Compact Charger (`GR-EMU-S11825…`) is not to be published.
- `gb-plug-locations.json` and `gb-plug-tariffs.json`: captured at 14:21 UTC on 2026-12-30 from https://plugcharging.co.uk/ocpi/2.2.1/locations and `/tariffs`, which need a key. Contains PLUG Charging data licensed under the Open Government Licence v3.0. Four of the 175 locations and the tariffs they name, whole and with their values unedited, reformatted. Gulf Garage (`102`) has a tariff whose idle fee only its text names; Telford College (`133`) connectors without a power and at 0 A; Elmwood (`58`) EVSEs whose status last changed on 16 November; the one EVSE of Hubject Test (`331`) is `REMOVED`.
- `ca-circuit-electrique.csv`: captured at 14:36 UTC on 2026-12-30 from https://data.lecircuitelectrique.com/stations/export_sites_fr.csv. Licence: CC BY 4.0, Circuit électrique, "Liste des bornes de recharge", Données Québec. The header and 45 of the 8,167 rows, whole and unedited. "Bibliothèque municipale" is the name of two sites, in Dupuy and Saint-Adolphe-d'Howard; Collège de Valleyfield has two positions 38 m apart; the two Dixville sites are 11 m apart, and Sherbrooke's Wellington Sud garage lists its levels SS2 and SS3 as two sites 4 m apart. `CEA-12727` is listed in Saint-Hyacinthe and Mont-Tremblant. The number ` CEA-16979` starts with a space. Manic 5 has fast chargers whose lowest price is per hour and others whose lowest is per kWh, which the file does not say.
- `nc-dimenc-stations.json` and `nc-dimenc-points.json`: captured at 16:32 UTC on 2026-12-30 from the two query URLs of `nc-dimenc-charging`. Licence: Licence Ouverte 2.0, Gouvernement de la Nouvelle-Calédonie, DIMENC, "Bornes de recharge pour véhicules électriques". Nine of the 66 stations and their 16 charge points, whole and with their values unedited, reformatted. The three CEGELEC stations (`NC-98800-2026-57-S` to `59-S`) stand about a metre apart; the charge points of Orphelina (`NC-98800-2022-5-S`) name three plugs each, and Parking Cook / Ferry (`NC-98800-2023-33-S`) has domestic sockets declared at 22 kW and a plug named `Autre`.
- `th-saraburi.csv`: captured at 10:49 UTC on 2026-12-31 from the URL of `th-saraburi-charging`. Licence: DGA Open Government License, Saraburi Provincial Energy Office (สำนักงานพลังงานจังหวัดสระบุรี), "สถานีชาร์จรถไฟฟ้า EV". The header and nine of the 64 rows, whole and unedited, with line endings written as LF. Phu Kao Lorm (`62f873af…`) lists two kinds of plug; the two PEA VOLTA rows (`b3062d2d…`, `8444016d…`) have the brand of the filling station; WHA SIL Office (`5a840e53…`) declares 120 kW on Type 2 plugs and Hin Kong (`544fef3e…`) 7.9 kW on its fast chargers; the three Supalai chargers are rows of their own, two of them at one point.
- `pun-uta.json`: public municipal shard (whitespace formatted for the repository) `https://cruscotto-italia.dati.gov.it/data/pun/092090.json`, captured 2026-11-07. Its 18 EVSEs include published and waiting-validation inventory, nullable parking and leading-zero postcodes. GSE/MASE PUN via Cruscotto Italia (AgID), CC BY 4.0 ex art. 52 c.2 D.Lgs 82/2005 (CAD). Normalized and deduplicated in tests; no availability interpretation. `pun-rome-excerpt.json` retains seven original rows from the Rome shard, including both exact duplicate pairs and removed/unknown/waiting-validation examples; the KPI block was omitted. The original Rome body was 2,297,432 bytes, SHA-256 `b5c33b226a963a54028e54c018916c6163e3a20e5792c141489d7d6ee7272eba`. Both shards name the extraction generation `2026-11-06T07:04:56.910583+00:00`; it is not an EVSE observation time. Synthetic manifests and modified edge cases in tests are not provider captures.
