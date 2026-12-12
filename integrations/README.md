# OpenMapX integrations

This directory is a separate pnpm workspace for the OpenMapX integrations that OpenConditions ships alongside its services. Keeping it outside the root workspace and outside every container build context keeps the service images and root lockfile independent of the OpenMapX SDK and CLI packages.

## Packages

- [`openconditions`](openconditions/) — Backend adapter integration for the ten OpenConditions record domains (road conditions, fuel stations, parking sites, EV charging sites, cameras, message signs, road weather, service vehicles, border crossings, and hazards). Licensed under `AGPL-3.0-or-later`.
- [`crowd-reports`](crowd-reports/) — Backend relay and browser UI integration for reporting live road conditions from the map and confirm-on-approach voting while navigating. Licensed under `AGPL-3.0-or-later`.
- [`acceptance`](acceptance/) — The acceptance program released beside the archives. Run against an OpenMapX instance after installing the extension, it checks that the integrations, services, domains, crowd reports, live traffic and network isolation work (`--phase install|reinstall|removed`); `--settings` prints the extension settings its checks need.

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
