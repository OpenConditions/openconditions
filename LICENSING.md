# Licensing

The [root license](LICENSE) is **AGPL-3.0-or-later**. If you modify an AGPL service, you must prominently offer everyone who uses it over a network free access to the corresponding source of your version. See section 13 of the AGPL.

The reusable libraries listed below and the standalone OpenLR resolver use **Apache-2.0**, which includes a patent grant. Each has its own `LICENSE` and a matching `license` declaration in `package.json` or `pyproject.toml`. That license takes precedence within the package. The AGPL services can use the Apache libraries. Keep AGPL code out of the Apache libraries so others can reuse them under Apache-2.0.

## Code inventory

Each name identifies a directory under the given path. For example, `packages/federation` is the Apache-licensed library and `services/federation` is the AGPL service.

<!-- license-inventory -->

- **Apache-2.0** under `packages/` covers `border`, `cameras`, `charging`, `contrib-client`, `contrib-core`, `core`, `datex2`, `federation`, `fuel`, `hazards`, `ingest-framework`, `model`, `model-border`, `model-charging`, `model-facilities`, `model-fuel`, `model-hazards`, `model-maritime`, `model-parking`, `model-registry`, `model-roads`, `model-vehicles`, `model-weather`, `ocpi`, `openlr`, `parking`, `publishers`, `roads`, `vehicles`, `weather`
- **AGPL-3.0-or-later** under `packages/` covers `conformance`, `probe-spike`, `storage`, `test-database`
- **Apache-2.0** under `services/` covers `openlr-resolver`
- **AGPL-3.0-or-later** under `services/` covers `contributions-api`, `federation`, `ingest`, `ingest-heavy`
- **AGPL-3.0-or-later** under `integrations/` covers `acceptance`, `crowd-reports`, `openconditions`

<!-- /license-inventory -->

The [OpenMapX extension](extension.json) bundles the four optional AGPL services and two AGPL integrations, `openconditions` and `crowd-reports`. Heavy ingest runs a second copy of the ingest service. The extension, service and integration manifests each declare AGPL-3.0-or-later. The `integrations/acceptance` directory contains test and build tooling.

Run `pnpm check:license-metadata` after adding, removing or renaming a component. It checks the manifests and license files and prints the expected inventory if this list is out of date.

Vendored third-party code keeps its upstream license. Third-party images such as PostGIS and, with OpenMapX, Valhalla and Redis run in separate containers. They communicate with OpenConditions over the network and retain their own licenses.

## Trademarks

The [Trademark Policy](https://openconditions.org/trademark) covers the OpenConditions name and logo separately from the code licenses. You can say that your instance runs OpenConditions. You need written permission to brand your own service or fork as OpenConditions.

## Source-data licensing

OpenConditions does not relicense feed data. Each observation identifies its source in `provenance.sourceId` and its license in `provenance.attribution.license`. Follow the original license and attribution requirements, including those of upstream publishers.

The [road feed catalog](feeds/roads) lists NDW (CC0-1.0), [Die Autobahn GmbH and MobiData BW roadworks](feeds/roads/de.jsonc) (LicenseRef-GeoNutzV and DL-DE-BY-2.0 respectively), Fintraffic / Digitraffic (CC-BY-4.0) and DriveBC (LicenseRef-OGL-BC). WZDx licenses vary by publishing agency.

The **ODbL** governs data derived from OpenStreetMap, including the road graph the OpenLR resolver builds. Its share-alike obligation applies to that derived data.

The [publishing emitters](packages/publishers), public API, federation, archive and public fusion of linked features use the same [per-record license checks](packages/ingest-framework/src/public-license.ts) (`isPublicLicense`, `isPublicRecord`, `publicRecords`). Public exports exclude restricted sources. The record's own license and all stated upstream licenses must permit redistribution without a share-alike obligation. Publishing a new feed does not relax the terms of its sources.

## Contributing and relicensing

Under the [individual CLA](CLA.md), you retain ownership. The steward may sublicense and relicense your contributions, including on commercial terms. Recipients rely on the applicable distribution license for copyright permissions. The CLA grants a separate, limited patent license. It does not change rights already granted or cover third-party material. See [how to sign](CONTRIBUTING.md#licensing-and-the-cla).
