# Feed catalogue

Find a source in the [Feed Atlas](https://openconditions.org/feeds/). To run it, [choose and check feeds](../docs/feeds.md). To change what OpenConditions reads, [add or fix a feed](../docs/adding-feeds.md).

## Region files

Edit `<domain>/<region>.jsonc` for an existing format. The [ingest registry](../services/ingest/src/domains.ts) loads the domains. Each domain defines its own formats and parsers. Keep supporting files out of the region directories.

## Credentials

The [credential reference](../docs/feed-credentials.md) lists environment variables and signup instructions. Define shared fields in [credentials.jsonc](credentials.jsonc). See [credential naming and ownership](../docs/adding-feeds.md#credentials) before adding one. Keep secret values outside the repository.

## Licences and terms

Record [distribution-specific evidence](../docs/adding-feeds.md#licences-and-terms) in the feed, including required credits and notices. Check the [public API rules](../docs/licensing.md) and [coverage limits](../docs/provider-coverage.md). Revisit [pending reviews](rights-pending-review.json) when you obtain new evidence.

## Generic layouts

Use the [endpoint and mapping reference](../docs/feed-endpoints.md) for request budgets, pagination and field mappings. The schemas in [schema/](schema/) are generated.

## Checking the catalogue

Run `pnpm feeds:lint` and follow the [validation steps](../docs/adding-feeds.md#checking-the-catalogue) for changes to schemas or credentials. [Live checks](../docs/feed-liveness.md) contact providers.

## Sources not taken

Before proposing any of these distributions, check whether the publisher offers a different licence, an updated source or a documented API. These are reasons for excluding particular products. They do not determine the terms of a different distribution.

- **Roads and parking.** The 511NY Hub XML and Waze copies duplicate the richer CARS event feed. Check the Toll Collect and MOBIDROM bundles for overlapping lorry parks and municipal records. ParkenDD's scraper lacks clear rights for many cities. The Bamberg and Trier counters lacked coordinates and required written consent.
- **Charging.** Austria's E-Control charging API terms restricted modification and onward file or web service delivery and included logo, reporting and €10,000 penalty provisions. Check these independently of the fuel feed. Prefer [AgID's PUN mirror](../docs/pun-qualification.md) over the unlicensed ArcGIS layer, [TII](charging/ie.jsonc) over the stale ESB CSV, the licensed Hong Kong CSDI copy over an app backend, and KECO over the old Korean municipal download. Queensland's Electric Super Highway CSV lists 17 sites without plugs and has not changed since September 2022, while the network has 54. Malaysia's MEVnet, Putrajaya and Subang Jaya map layers state no licence, and no MEVnet record is dated after May 2025. The other Thai provincial lists read in December 2026 lack plugs, mix survey years or name a charging-station website as a source.
- **Cameras.** Florida and South Carolina required written permission for reuse. Pennsylvania prohibited republication and storage in retrieval systems. Mass511 prohibited scraping and used third-party streams. Preserve the distinction between an inventory, a player page, a stock photograph and permission to redistribute live images. Use the documented keyed NSW feed. The NPS API provides stock photographs, so use camera page links.
- **Hazards.** Check original publishers before adding aggregated alerts, duplicate fire detections or repackaged earthquakes. Some feeds omit source references, event codes or intensity. FIRMS Area queries would put a key in the URL while the bulk product supplies the same rows. The [Canadian Datamart access rules](../docs/provider-coverage.md#canadian-alerts-and-weather) also apply to directory requests.
- **Border waits.** Older CBP outputs omit fields and CBSA's JSON omits the date. A port can cover several crossings. The [crossing table](../packages/border/README.md) uses Wikidata's CC0 locations. Substituting OpenStreetMap coordinates would change redistribution obligations.
