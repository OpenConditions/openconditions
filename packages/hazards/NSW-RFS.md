# NSW RFS Current Incidents

[`au-nsw-rfs-alerts`](../../feeds/hazards/au.jsonc) reads one EDXL-DE 1.0 distribution of CAP 1.2 messages. It accepts explicit Bush Fire and Grass Fire incidents with `IsFire: Yes` and the matching CAP-AU event code. Other known classes count as exclusions. A missing or unknown classification fails the poll. Fuel type alone cannot determine the incident class. “Under control” remains active.

The parser keeps CAP instructions, parameters, message identity and offset times. It groups revisions by the publisher's incident number. Only zero-radius incident circles supply points. An “Unmapped Incident” can appear at the centre of a local government area and receives `low_res` precision. Message time cannot date the geometry. The adapter omits polygons and burnt areas and never fetches the separate warning endpoint.

## Update rules

The feed polls every 30 minutes. Records expire at most one hour after source publication or earlier at message expiry. A 304 checks the clock in the held response. Expiry cannot establish extinguishment.

The catalogue enables `rfsCurrentSnapshotQualified` for incident text and anchor points. `situationsComplete: false` keeps omissions from withdrawing incidents. An excluded or missing record retains its original expiry. Empty responses fail. Reissued messages can update the same incident under a different CAP identifier.

Validate every message before filtering, including all parameter, event code and geocode pairs. An invalid document, foreign namespace, entity declaration, malformed value or explicit redistribution restriction rejects the response. A cancellation needs a known reference target. Update and cancellation cases in tests are constructed examples. Do not infer the publisher's real cancellation patterns from them.

## Credit and access

The catalogue relies on the [Current Incidents product's CC BY 3.0 AU grant](https://www.rfs.nsw.gov.au/fire-information/fires-near-me) and [Data.NSW entry](https://www.data.nsw.gov.au/data/dataset/nsw-rural-fire-service-current-incidents-feed) for this distribution. Other website wording restricts alterations and commercial distribution. Keep the product-specific evidence, [licence](https://creativecommons.org/licenses/by/3.0/au/legalcode) and [feed access conditions](https://www.rfs.nsw.gov.au/news-and-media/stay-up-to-date/feeds) together. The publisher reserves control over continued access.

Retain “© State of New South Wales (NSW Rural Fire Service). For current information go to www.rfs.nsw.gov.au.”, the product and licence links, notices and modification credit. Keep old warnings dated. `ControlAuthority` identifies operational responsibility. It cannot determine copyright ownership. Exclude branding, Bureau of Meteorology products, restricted third-party material, road effects and historical backfill.
