# OpenMapX integrations

To [install the extension](../docs/openmapx.md) or [configure crowd reports](../docs/contributions.md), follow the operator guides. The commands here build the integration archives from source.

This directory is a separate pnpm workspace for the OpenMapX integrations that OpenConditions ships alongside its services. Keeping it outside the root workspace and outside every container build context keeps the service images and root lockfile independent of the OpenMapX SDK and CLI packages.

## Packages

- [`openconditions`](openconditions/) connects OpenMapX to the OpenConditions API and implements the providers. It uses AGPL-3.0-or-later.
- [`crowd-reports`](crowd-reports/) handles reporting from the map and confirmation during navigation. It uses AGPL-3.0-or-later.
- [`acceptance`](acceptance/) checks an OpenMapX installation. Use `--configuration --instance-id <id>` with the ID you install under to get the feeds it needs with their reviews. Before the first check, apply that file in the ingest container with [`instance preview --file`](../docs/feeds.md#keep-the-selection-in-a-file) and the `instance apply` command it prints. Use `--phase install`, `--phase reinstall` or `--phase removed` to select the checks. `--settings` prints the extension settings it needs beyond the required ones, currently none.

## Diagnosing an empty border search in check 4

Check 4 requires at least one result from each site's search during the current install or reinstall phase. Searches start together with the other checks and share a deadline. Once a search returns a record, later attempts only check that the domain remains listed.

For `no record for border-crossings`, check the ingest poll status for `ca-cbsa-waits` and the selected feeds. The [Canadian feed](../feeds/border/ca.jsonc) polls the live CBSA CSV every ten minutes. The search covers Peace Bridge and Rainbow Bridge near Niagara. The bundled crossing table supplies coordinates for recognized offices, but only a published CSV row produces a site. A successful poll alone cannot pass this check.

## Check what a trip says

OpenMapX follows a situation from this provider through its API to what a driver hears. Its test replays recorded answers of the provider. After changing the road provider, run the test in an OpenMapX checkout against your own checkout of this repository with the integrations installed.

```bash
OPENMAPX_TEST_OPENCONDITIONS_DIR=/path/to/openconditions \
  pnpm exec vitest run apps/api/src/routes/__tests__/road-conditions-trip.test.ts
```

If the answers were meant to change, add `UPDATE_ROAD_CONDITIONS_TRIP=1`, review the new recording and commit it there.

## Road flow

The road provider checks each fused segment against the current source list. It withholds the entire segment if any selected value lacks complete credits or names an unlisted feed. Catalogue children use their parent’s credit. OpenStreetMap can supply the geometry and free-flow baseline.

The adapter passes `blocked` through even when the sensor supplies no speed. OpenMapX ranks it above `stationary` when projecting flow onto a route.

## Acquiring the pinned OpenMapX SDK and CLI

The workspace installs `@openmapx/*` packages from tarballs packed from the pinned OpenMapX commit in [`scripts/openmapx-product-contracts.json`](../scripts/openmapx-product-contracts.json) and placed in `integrations/.sdk/` (gitignored):

```bash
TOOLS="$(mktemp -d)/omx-tools"
node scripts/acquire-product-tools.mjs "$TOOLS"
mkdir -p integrations/.sdk
cp "$TOOLS"/sdk/*.tgz "$TOOLS"/portable.tgz integrations/.sdk/
```

## Installing, checking, and building

Run these commands from the repository root after populating `integrations/.sdk/`:

```bash
pnpm integrations:install
pnpm integrations:check
pnpm integrations:build
```

`pnpm integrations:build` writes the installable integration archives to `integrations/dist/openconditions.tar.gz` and `integrations/dist/crowd-reports.tar.gz`, and the acceptance program to `integrations/dist/openmapx-acceptance.mjs`.
