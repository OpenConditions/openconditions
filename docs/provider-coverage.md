---
title: Understand provider coverage
description: Check which signs, parking spaces, chargers, warnings and measurements a feed can represent and why records expire or go missing.
---

# Understand provider coverage

Use the [Feed Atlas](https://openconditions.org/feeds/) to find a source by area, then [check the feed on your instance](feeds.md). These notes explain cases where a missing record, a zero or a recent download can be misleading. Keep the full credit and any [display notice](licensing.md) from `/sources`.

## Canadian alerts and weather

**`ca-eccc-alerts` is disabled.** The [Meteorological Service of Canada's usage policy](https://eccc-msc.github.io/open-data/en/usage-policy/) requires AMQPS notifications for discovering new Datamart files and prohibits searching directory listings for them. The [alerts definition](https://github.com/OpenConditions/openconditions/blob/main/feeds/hazards/ca.jsonc) reads those listings, so an instance has no live Canadian alerts source. Records already stored expire as usual. Preserve their text and intent in each language under the [ECCC licence](https://eccc-msc.github.io/open-data/en/licence/). Ingest refuses the same method in a mounted or remote catalogue, under any feed ID, and feed checks skip the disabled feed. The 0.12.0 image predates this change and still polls the listings when it selects every feed.

`ca-eccc-weather` uses a different service, GeoMet. It includes selected MSC surface stations on network CA. Readings expire one hour after the observation. Failed quality checks can suppress a channel earlier. An unreported value or trace precipitation cannot be read as zero. See the [station and quality rules](https://github.com/OpenConditions/openconditions/blob/main/packages/weather/ECCC.md).

## NDW traffic speed

`nl-ndw-flow` reads [NDW / Rijkswaterstaat's](https://opendata.ndw.nu/) DATEX II v3.6 measurements and station table every five minutes. NDW gives the start of each measurement minute, so a reading marked 09:55 covers 09:55 to 09:56. A zero speed with vehicles observed can be real. A sample with no input vehicles cannot establish a stopped queue. When a site supplies a total across vehicles, counting the length bands again doubles the traffic.

If individual stations disappear, check the next poll. The files can arrive on opposite sides of a station revision. Ingest withholds readings until the references match. A channel number cannot supply a missing lane assignment. A station point alone cannot establish a road span. See [speed coverage](speed-coverage.md) and [NDW sample provenance](https://github.com/OpenConditions/openconditions/blob/main/packages/roads/src/__tests__/fixtures/ndw-flow-v3/README.md).

For truck limits on German roads, see [SEVAS restrictions](sevas.md).

## NDW travel times

`nl-ndw-traveltimes` reads the time a vehicle currently needs along each of about 59,000 predefined routes in the Netherlands. NDW publishes [travel times](https://docs.ndw.nu/producten/reistijden/) under CC0 1.0. Credit is optional, and the catalogue keeps it. The floating car data behind them is [restricted to road authorities](https://docs.ndw.nu/producten/fcd/) and never reaches your server.

```bash
base=http://127.0.0.1:4100
curl -fsS "$base/observations/latest?source=nl-ndw-traveltimes&property=traffic.travel_time&limit=1" | jq
```

Look for a duration in seconds under `result` and the start and end of the measured minute under `phenomenonTime`. The route itself is a [feature](api.md#find-facilities-and-readings) of kind `travel_time_route` with its line and NDW's stated length. The line's drawing order does not tell you the direction of travel.

**A time is calculated, not measured from end to end.** NDW works out how long each shorter stretch along the route takes at its current speed and adds up those times. A stretch's speed can rest on vehicles seen up to 30 minutes ago, and NDW fills gaps from neighbouring stretches. Read `measurement` before you rely on a value.

| Field             | Meaning                                                                                                                        |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `method`          | `reconstituted` for every time in this feed.                                                                                   |
| `routeLength`     | Length of the route the time is for, in metres. Use it with the time if you calculate a mean speed.                            |
| `availabilityPct` | Share of the route's length with data. NDW publishes no time below 60%.                                                        |
| `coveragePct`     | How well vehicles covered the route, scaled to 100. **It is not a number of vehicles.**                                        |
| `timelinessPct`   | How recent the data are. NDW describes 100 as up to 5 minutes old on average, 80 as 5 to 10 minutes and 0 as up to 30 minutes. |
| `expected`        | The time NDW normally expects at this moment. It can include everyday congestion, so do not use it as the time in free flow.   |

If NDW marks a time as faulty or has too little data, the next poll replaces the old time with a result of type `unknown`. The same happens to a time that names another revision of its route than the table on your server. Ingest then loads the table again after at least 15 minutes, and waits twice as long each time the table comes back unchanged. It normally loads it once an hour. A route that disappears from the table is withdrawn. If a download breaks off, or says nothing usable about most routes, the poll fails and changes nothing.

The same files hold times calculated from induction loops and from number plates. Ingest leaves both out. The loops already supply speeds to `nl-ndw-flow`, and many number plate routes have a length that contradicts their line.

A poll downloads 2 MB and the hourly table 12 MB, which expands to 143 MB. Allow about 1.5 GB of heap while a poll is written. Ingest writes one large feed at a time, so this poll waits for others such as `nl-ndw-flow`, and they wait for it. If that delays them too much, [move it to a second process](ingest.md#a-second-ingest-process). Travel times have no effect on maps or routes unless you [opt in to routing on them](speed-coverage.md#try-travel-times-for-routing).

## Caltrans lane closures

Choose `us-ca-caltrans-d01-events` through `us-ca-caltrans-d12-events` for California's [Lane Closure System](https://cwwp2.dot.ca.gov/lane-closure.html). Each district publishes current work and approved closures for the next seven days. The feeds poll independently every five minutes. They need no key. Credit Caltrans and check the [Conditions of Use](https://dot.ca.gov/conditions-of-use) before adding any third-party material. The feeds use agency closure data and keep no raw files.

Check `validity.status` in [the road events API](api.md#get-road-events). A scheduled start alone leaves a closure planned. Caltrans must report that work has begun before it can affect live routing. A cancellation, completion or expired window removes the closure. A newer district file can also withdraw a missing record. An empty file has no publication time, so it cannot withdraw or refresh earlier records. Even an indefinite closure expires 15 minutes after the last file timestamp that confirmed it.

A pair of coordinates marks the endpoints. Coincident endpoints give one point. Check [the ramp binding](graph-binding.md#slip-roads) for an entry or exit. A connector stays off routes because the two route fields can name the same highway even when the connector leads to another one. A full closure of a rest area, HOV facility or nearby surface street does not close the through lanes. Intermittent work and lane descriptions that do not establish which traffic is affected remain visible without imposing a continuous closure.

## Caltrans message signs

Use `us-ca-caltrans-d01-signs` through `us-ca-caltrans-d12-signs` for California's [changeable message signs](https://cwwp2.dot.ca.gov/changeable-message-signs.html). District 2 polls every five minutes, the others every minute. A failure in one district leaves the others running.

A display records what the poll observed. The text may have changed much earlier. Blank, out-of-service and unknown displays have no text. A sign's name and road position contribute to its ID. A corrected name can change that ID. Do not infer a road closure or an equipment fault from a missing sign.

Each sign and its display expire within 15 minutes of verification. Intermediary cache age can shorten this window. A missing sign, a failed response or HTTP 304 cannot renew it. A response without reliable age information can still contain stale text. The [Caltrans terms](https://dot.ca.gov/conditions-of-use) apply here to agency-owned location and display data. Preserve Caltrans credit and check third-party restrictions separately.

## Taipei off-street parking

`tw-tpe-pma-parking` joins the daily inventory with five-minute availability from [Taipei's off-street register](https://data.gov.tw/dataset/128435). Some sites have no live counts. A car count covers only cars. Motorcycle and bus counts are separate. Disabled and family spaces overlap the vehicle categories, so **do not sum the five counts**. Charging bays have a total without a free count, because a socket on standby can still have a car in front of it. Heavy motorcycles cannot be distinguished reliably and are omitted. Zero means zero. Negative or impossible values give no reading.

`UPDATETIME` describes the publication in Asia/Taipei. Individual counters may have updated earlier. Availability expires after 30 minutes at most. A repeated or older timestamp, even with a successful download, cannot renew it. Inventory must be less than two days old. Missing sites and categories retain their earlier records subject to expiry. A missing count says nothing about whether the site is open.

Keep the agency, year, release names, version and release statement in the [catalogue attribution](https://github.com/OpenConditions/openconditions/blob/main/feeds/parking/tw.jsonc) with the [Taiwan Open Government Data Licence](https://data.gov.tw/license). The register excludes curbside parking. Tariffs are source text only.

## Norway's parking register

`no-vegvesen-parking` provides active areas in [Statens vegvesen's conditional parking register](https://dataut.vegvesen.no/dataset/parkeringsregisteret). Registration does not guarantee public access. It provides no live occupancy, prices or opening hours. Paid and fee-free spaces form the total only when both counts are known. Accessible and charging spaces overlap it.

Each daily refresh checks the full national register against its map inventory. The unique IDs must agree across both responses. Deactivated, future and ended versions drop out of a valid replacement. A qualified empty pair can withdraw inventory, subject to shrink checks. A mismatch or failed request keeps the previous publication. A second HTTP 304 after an unconditional retry fails the poll.

The feed keeps selected structured fields and sets `rawRetention: "none"`. Neither full response is available for replay. The full request can use 256 MiB and 120 seconds, the map 16 MiB and 45 seconds. Avoid repeated national downloads. The feed checks the exact endpoint and acquisition settings before accepting a replacement. Preserve Statens vegvesen credit, the change notice and [NLOD 2.0](https://data.norge.no/nlod/no/2.0).

## Open Charge Map

`ocm-charging` combines entries by Open Charge Map's users with records imported from other registers. Each record comes under the licence of its own data provider, which `provenance.attribution` names with its publisher. Show both, as [Open Charge Map's terms](https://www.openchargemap.org/about/terms) require.

Records of a provider without a licence, or with one that bars redistribution or commercial use, are left out. A missing site can therefore still be on Open Charge Map's own website. The [feed status](feeds.md#check-the-result) names the providers left out of the last answer under `unlicensedSources`. The feed answers only with [operator access](api.md#access-and-errors).

## Danish GeoFA charging

`dk-geofa-charging` covers current public records of car charging facilities with public access. Planning status can identify planned or operational sites. It cannot tell you whether a plug is free. Coverage can omit nonmunicipal land. The feed supplies no tariffs, media or contacts.

A site can appear without individual charge points. To publish those components, the distinct charge point IDs must match the stated count and have unambiguous owners. A facility's energy use in kWh cannot supply a power rating in kW. Identical versions can coexist. Conflicting facility data rejects the download.

The WFS server can change during paging. Ingest checks counts before and after the daily download but cannot detect every concurrent edit. Missing facilities retain their earlier records until the earlier of two days or the administrative validity end. If a retained site still claims a charge point ID, check `lastRejected` and, with the operator token, `lastError`. The new claimant waits until the previous owner expires or returns in a poll. If every facility conflicts, the poll fails.

Keep the linked `@geodanmark` credit, normalization notice and [CC BY 4.0 licence](https://www.geodanmark.dk/home/vejledninger/vilkaar-for-data-anvendelse/). For Italy, see [PUN charging inventory](pun-qualification.md).

## Swiss BFE charging

`ch-bfe-charging` reads the Swiss Federal Office of Energy's public OCPI service. [The publisher](https://github.com/SFOE/ichtankestrom_Documentation/blob/main/How%20to%20access%20the%20data.md) requires source credit and prior permission for commercial use. Keep the visible attribution “Bundesamt für Energie BFE / ich-tanke-strom.ch”.

Locations and tariffs refresh every three hours. A connector can reference a tariff the API does not supply. Check the operator as well as the tariff ID. Live charge point states come from hourly status downloads with five-minute updates between them. The location list decides whether a charge point still exists. A status message cannot reinstate a removed point. If the provider returns HTTP 403, check aggregate traffic against the [per-IP limit in the feed definition](https://github.com/OpenConditions/openconditions/blob/main/feeds/charging/ch.jsonc).

## French IRVE charging

`fr-irve-charging` joins the [national charge point list](https://transport.data.gouv.fr/datasets/base-nationale-des-points-de-recharge-pour-vehicules-electriques-en-france-irve) with live status and QualiCharge tariffs by charge point ID. The list and tariffs refresh daily, the status every ten minutes. A point missing from the list has no site to attach its status to. Some operators give every car park in a town the same station ID. Points more than one kilometre apart then appear as separate sites.

Several aggregators can report the same point, each with its own delay. The newest status counts. If a different one is no more than two hours older, the point reads `unknown`. The time usually marks the last change, so a status can be days old and still correct. Older than 30 days, it gives no reading. A plug can have an older time than its charge point. When one aggregator is down, the others keep the feed looking healthy. [Compare the files](feed-liveness.md#compare-the-french-charging-files) to see each one.

Some operators mark a point as reserved for both disabled drivers and two-wheelers. That cannot be right, so OpenConditions leaves out both restrictions and the wheelchair access. A restriction to customers stays.

A point can have several tariffs, and the file does not say which applies. Most points have none. Tesla's congestion fee is a separate `congestion_time` price per hour, with the battery level and site occupancy it applies from. OpenMapX shows it with the energy price. Its cost estimates leave the fee out and say where it could apply. Keep the credit in the [catalogue attribution](https://github.com/OpenConditions/openconditions/blob/main/feeds/charging/fr.jsonc) with the [Licence Ouverte 2.0](https://www.etalab.gouv.fr/licence-ouverte-open-licence).

## Greek MYFAH charging

`gr-myfah-charging` reads the [public files](https://electrokinisi.yme.gov.gr/public/HelpMyfah/PublicData/) of the Greek transport ministry's register of charging infrastructure (MYFAH). Operators must report their public charge points to it. The publisher renews the locations daily and the status every ten minutes. Prices come in the status file, but OpenConditions updates them only when it checks the locations, every six hours. A status older than 30 days gives no reading.

Most prices are per kWh before 6% VAT. If a tariff gives no VAT rate, OpenConditions does not say whether its prices include VAT. The public files leave out the conditions operators set on their tariffs. DEI Blue's fast chargers often list two energy prices, and the file does not say which one applies. If one tariff has two prices for the same thing, such as free parking and then a parking fee, OpenConditions leaves it out. Some operators, including Blink and Lidl, publish no prices.

The register can still list a charge point at its old location after a move. If the old entry has not reported for 30 days and another entry with the same EVSE ID is newer, OpenConditions keeps only the newer one. Until then, a moved charge point can appear at both places. Regions and floor names are often wrong or cut short, so sites have no region and only numbered floors. Keep the credit in the [catalogue attribution](https://github.com/OpenConditions/openconditions/blob/main/feeds/charging/gr.jsonc) with the [CC BY 4.0 licence](https://creativecommons.org/licenses/by/4.0/), which [data.gov.gr](https://data.gov.gr/dataset/dimosios-prosvasima-simeia-fortisis) states for both files.

## British PLUG charging

`gb-plug-charging` covers the public charge points of one operator, [PLUG Charging](https://plugcharging.co.uk/open-data), across Great Britain. Many are in Cardiff. It does not include other British networks. Register for your own free key. PLUG's access terms make it confidential, for your use only, and allow 120 requests a minute. PLUG emails material changes to these terms to the address you register, at least 30 days ahead. Using the API after that accepts them.

Locations and status refresh every minute, tariffs every hour. The status time marks the last change. Older than 30 days, it gives no reading, so a charger that has been out of order for longer appears without a status. Prices exclude VAT and state the rate. A few tariffs add an idle fee that only their text mentions. OpenMapX shows the text, but its cost estimates cannot include the fee. The [Open Government Licence v3.0](https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/) allows republication and commercial use with the credit in the [catalogue attribution](https://github.com/OpenConditions/openconditions/blob/main/feeds/charging/gb.jsonc).

## Circuit électrique charging

`ca-circuitelectrique-charging` reads the [station list](https://www.donneesquebec.ca/recherche/dataset/liste-des-bornes-de-recharge) of Hydro-Québec's charging network in Québec and Ontario. The operator renews it every night. It includes no other Canadian networks. AFDC also lists most of these stations and names their plug types, but gives no prices for this network. The list does not name plugs or say whether a charger is available. The live status on the operator's map is not open data, and its [website terms](https://www.lecircuitelectrique.com/conditions-confidentialite) forbid automated access.

Prices include taxes. Level 2 chargers have a price per hour or per session. The station owner can also set different prices by time of day and a fee for staying plugged in after charging. The list has one price per charger and no field for either, so the real cost can be higher. Fast chargers have several prices that depend on power. The list gives one starting price without its unit or tier. It is per hour for some chargers and per kWh for others. OpenConditions therefore shows it as text and does not calculate costs from it. The operator's [price page](https://www.lecircuitelectrique.com/tarifs) explains all tiers. Accounts of partner networks pay an extra roaming fee.

The list has no site IDs. Chargers with the same site name and postal code form one site. Sites within 15 metres of each other are merged, and their chargers keep the original site name as directions. If the operator renames a site, OpenConditions treats it as a new one. Keep the credit in the [catalogue attribution](https://github.com/OpenConditions/openconditions/blob/main/feeds/charging/ca.jsonc) with the [CC BY 4.0 licence](https://creativecommons.org/licenses/by/4.0/).

## Portuguese charging

`pt-mobie-charging` covers the public charge points that operators report to Portugal's [national access point](https://nap-portugal.imt-ip.pt/nap/multimodalsupplydetail/148). The public company Mobi.e publishes the files. Locations refresh daily, status every ten minutes. The status file does not say when a charge point last changed, so a status carries the time the file was made. If the publisher stops renewing the file for an hour, its statuses are no longer read. Some sites have only a code as their name, such as `LSB-00380`.

**This feed has no prices.** The publisher lists fees per kWh, minute or charge but does not say what they cover. At some points they are the full price without a contract. At others they are only the operator's fee, and electricity, grid fees and tax come on top. The file also leaves out conditions, such as a time fee that starts only after 12 hours. Check the price on the charger or in the operator's app.

Expect about 200 MB for each new location file and 40 MB for each status, about 5.5 GB a day. The server does not compress them and can take over a minute to start sending the locations. The access point marks both files as free to access, with no licence or contract. Keep the credit in the [catalogue attribution](https://github.com/OpenConditions/openconditions/blob/main/feeds/charging/pt.jsonc) and review the [terms](licensing.md) before you republish the data.

## Polish EIPA charging

`pl-eipa-charging` reads the [EIPA register](https://eipa.udt.gov.pl/) of the Polish technical inspection office (UDT). Operators must report their public charging stations to it. [Register an email address](https://eipa.udt.gov.pl/reader/register) to get your own free key. UDT deletes an account that downloads nothing for 30 days. You can register again with the same address.

Locations and prices refresh every six hours, status every five minutes. The status time is the one the operator reported. Older than 30 days, it gives no reading. That affects about a third of the charge points. A station that UDT has suspended, or that its operator has closed for a period, is marked as temporarily closed. It has no status, even if it still reports one. The mark can be up to six hours late.

**A price per minute appears only as text.** The register does not say when such a fee starts. ORLEN's, for example, [starts after 60 minutes or 12 hours](https://orlencharge.pl/cennik/). Cost estimates leave it out, so a long stay can cost more. If a charge point has two energy prices, the register often does not say which plug or time each is for. The site then shows both as text, and that charge point has no price to calculate with. Other charge points at the site can still have one. The register does not say whether prices include VAT.

UDT allows commercial and other reuse. Keep the [catalogue attribution](https://github.com/OpenConditions/openconditions/blob/main/feeds/charging/pl.jsonc). UDT's [reuse rules](https://bip.udt.gov.pl/home/ponowne-wykorzystywanie-informacji-sektora-publicznego) ask for UDT's full name, a note that the data was processed, and a statement that UDT is not responsible for the result. The attribution contains all three. The rules also ask for the date the data was obtained: show each record's `freshness.fetchedAt`. If you use an excerpt in a text, quote it and name the source in a footnote.

## New Caledonian charging register

`nc-dimenc-charging` reads the [register of public charge points](https://data.gouv.nc/explore/dataset/bornes-de-recharge-pour-vehicules-electriques/) that operators must declare to New Caledonia's energy authority, DIMENC. It lists stations and the ID, plugs, power and opening hours of each charge point. The copy on data.gouv.nc lists only the stations, so OpenConditions reads the DIMENC's map layer behind it.

The register does not say whether a charger is available. An operator can declare a station before it opens, and nothing marks a closed one, so every site has an unknown lifecycle until the DIMENC removes it. OpenConditions does not publish the declared prices. They are undated text, and some only announce a planned price. The register also marks charge points as free or paid. OpenConditions leaves that out because some points marked free have a price, and others were only free at first.

A few entries are inconsistent. If a charge point's ID differs from its station's only in the postal code, OpenConditions still joins them. If the rest differs, the station keeps the number of charge points it declares, without plugs or power. Domestic sockets carry no power, because the declared one belongs to the whole charge point. A Type 2 plug can deliver at most 43.7 kW, so one declared above that carries no power either. Stations of one operator within 15 metres of each other form one site. Keep the credit in the [catalogue attribution](https://github.com/OpenConditions/openconditions/blob/main/feeds/charging/nc.jsonc) with the [Licence Ouverte 2.0](https://www.etalab.gouv.fr/licence-ouverte-open-licence). The licence also asks for the date of the last update. The records have none, so show each record's `freshness.fetchedAt` and link to the register, whose page gives the date.

## GeoNet earthquakes

`nz-geonet-quakes` combines the [GeoNet API](https://api.geonet.org.nz/) with the list of its earthquake catalogue. The recent list alone stops at 100 events, so every poll also takes the catalogue's text list of the last 72 hours, one line for each event, and of what was updated since the last poll. It then asks for the detail, history and solution of the events that are new or that these lists show to have changed. Every other event stays as it is. A poll without a change takes three requests and about 50 kB. One with a single changed event takes six. The lines are rounded to a second and a tenth of a magnitude, and the list of updates shows smaller changes. A line alone never ends or changes a record. Only the event's own answers do.

A poll reads at most 48 events this way, the newest and strongest first, and the next one goes on with the rest. Three days often hold about 170 events, so a new instance has them all after four polls, or about 40 minutes. A correction to a published event does not wait behind events nobody has read yet. An event the catalogue stops listing is checked at once and then every hour. An empty list, or a line with something missing, ends nothing.

After a great earthquake the catalogue can list thousands of events in three days. With more than 512, OpenConditions follows the strongest and leaves out those below a magnitude it sets for itself. The poll still succeeds and its records stay current. The feed status says how many events are left out and below which magnitude. The limit falls again once there is clear room. A published event below it stays as it was read until it expires, or until the list shows that it ended.

A preferred origin or magnitude correction can be newer than the event header. GeoNet has a new revision in one of its systems some minutes before the other. Until both agree, such an event stays as it was or waits for the next poll, and `lastSkipped.malformed` counts it. The others go on. If most of the events a poll reads contradict themselves, or a request fails, the poll fails and every record stays. A poll has five minutes.

The event time is the preferred origin. The record expires 72 hours after that instant. An explicit deletion or reclassification withdraws it earlier. An event missing from one response keeps its original expiry. An empty list gives no assurance of safety. Locality intensity is an estimate, separate from a maximum measured intensity.

Keep the Earth Sciences New Zealand / GeoNet [catalogue citation](https://doi.org/10.21420/0S8P-TZ38), sponsors, modification notice, [CC BY 3.0 NZ](https://creativecommons.org/licenses/by/3.0/nz/) and [disclaimer](https://www.geonet.org.nz/disclaimer). The grant covers earthquake parameters. Other products, including felt reports, basemaps and images, need separate review. For Japan, see [JMA earthquake and warning coverage](jma-ingestion.md).

## New South Wales fire incidents

`au-nsw-rfs-alerts` shows bush and grass fire incidents. A point may represent a local government area centre. It cannot show the fire perimeter, burnt area or warning zone. “Under control” remains active. An incident expires within an hour of publication or earlier if the source specifies. Disappearance cannot establish that a fire is out. Use [NSW Rural Fire Service](https://www.rfs.nsw.gov.au/fire-information/fires-near-me) for current information. Keep warnings dated and preserve the [required credit and notices](https://github.com/OpenConditions/openconditions/blob/main/packages/hazards/NSW-RFS.md).
