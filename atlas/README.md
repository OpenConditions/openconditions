# Feed atlas

`<domain>.json` is the public commons snapshot of one domain's feed catalogue
(`roads.json`, `fuel.json`, `parking.json`, `charging.json`, `cameras.json`,
`hazards.json`, `weather.json`, `vehicles.json`, `border.json`): the answer, for
roads, fuel, parking, charging, cameras, hazards, weather, vehicles and border
waits, to the Mobility
Database and Transitland feed registries. Each file holds two views of the same
catalogue:

- `files`: the catalogue's own files, keyed `<domain>/<region>` for each region
  file and `credentials` for the shared credential groups those files use. The
  region files are copied as written in `feeds/`, `$schema` included, so a
  reader can check them against the schemas. An instance does not read the atlas:
  its catalogue comes with its [importer release](../docs/importer-releases.md).
- `feeds`: every feed as the loader resolves it (derived id, country, coverage,
  rights, cadence), each catalogue parent followed by all of its children,
  approved or discovered, under their child ids (`us-wzdx-<hash>-events`,
  `de-autobahn-<road>-<service>-events`). `file` names the region file it is
  written in.

## Source directory

[`directory/review.json`](directory/review.json) decides which of these sources the public [source directory](../docs/source-directory.md) lists. Each one is under `include` or `withhold` by name, so a new feed stays out until someone decides. Entries under `include` can correct the name, publisher, coverage, evidence or access. `leads` and `unavailable` hold sources written down by hand, and `removed` keeps a source out for good. Run `pnpm gen:directory` after a change and read the diff. `pnpm check:directory` fails while a source is undecided or the page is out of date. Neither command contacts anyone or publishes the site.

## Regenerate

```bash
pnpm export:atlas
```

This resolves each catalogue (WZDx registry, Autobahn index) live, refreshes the
vendored snapshots under `packages/<domain>/src/catalog/snapshots/`, and rewrites
`atlas/<domain>.json`. A registry that cannot be read keeps its vendored
snapshot. Add `--offline` to resolve from the vendored snapshots without
touching the network:

```bash
pnpm export:atlas --offline
```

The weekly `atlas-refresh` workflow runs the live export and opens a pull
request when anything changed.
