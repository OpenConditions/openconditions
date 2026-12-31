# @openconditions/border

The [border domain](src/descriptor.ts) maps each agency's queues to `lane_group` components of a `border_crossing` feature. Read `border.wait` for each queue and `facility.open_status` where CBP supplies it. A missing queue cannot establish a zero wait.

- `cbp-bwt` reads US-bound queues at Canadian and Mexican land borders. It distinguishes commercial, passenger and pedestrian lanes and the programs each serves. An N/A queue has no lane group. Wait times lack a date and some zone labels are unreliable. The adapter uses the crossing's time zone and checks the port clock against the simultaneous page times.
- `cbsa-bwt` reads the Canada-bound commercial and traveller waits in the English CSV. The office name identifies the crossing.
- [Granica](GRANICA.md) covers selected passenger and freight queues leaving Poland for Ukraine. It uses [separate crossing data](src/granica-crossings.ts).

## Update North American crossings

CBP and CBSA omit coordinates. Curate the Wikidata item, port numbers, office aliases and IANA time zone in [crossings.json](src/snapshots/crossings.json). The two agencies' records for the same crossing share that location and Wikidata ID. A port can cover several crossings. The parser rejects unmapped ports with queues.

Run `pnpm tsx scripts/gen-border-crossings.ts` from the repository root to refresh English labels and coordinates from Wikidata (CC0 1.0). Review distance warnings against the Bureau of Transportation Statistics port points (public domain). Append `--feeds` to query both agencies for unmapped ports and offices. Review the diff before [validating the catalogue](../../docs/adding-feeds.md#checking-the-catalogue).
