# Licensing

The [root license](LICENSE) is **AGPL-3.0-or-later**. If you modify an AGPL service, you must prominently offer everyone who uses it over a network free access to the corresponding source of your version. See section 13 of the AGPL.

The reusable libraries listed below and the standalone OpenLR resolver use **Apache-2.0**, which includes a patent grant. Each has its own `LICENSE` and a matching `license` declaration in `package.json` or `pyproject.toml`. That license takes precedence within the package. The AGPL services can use the Apache libraries. Keep AGPL code out of the Apache libraries so others can reuse them under Apache-2.0.

## Code inventory

Each name identifies a directory under the given path. For example, `packages/federation` is the Apache-licensed library and `services/federation` is the AGPL service.

<!-- license-inventory -->

- **Apache-2.0** under `packages/` — `border`, `cameras`, `charging`, `contrib-client`, `contrib-core`, `core`, `datex2`, `federation`, `fuel`, `hazards`, `ingest-framework`, `model`, `model-border`, `model-charging`, `model-facilities`, `model-fuel`, `model-hazards`, `model-maritime`, `model-parking`, `model-registry`, `model-roads`, `model-vehicles`, `model-weather`, `ocpi`, `openlr`, `parking`, `publishers`, `roads`, `vehicles`, `weather`
- **AGPL-3.0-or-later** under `packages/` — `conformance`, `probe-spike`, `storage`, `test-database`
- **Apache-2.0** under `services/` — `openlr-resolver`
- **AGPL-3.0-or-later** under `services/` — `contributions-api`, `federation`, `ingest`, `ingest-heavy`
- **AGPL-3.0-or-later** under `integrations/` — `acceptance`, `crowd-reports`, `openconditions`

<!-- /license-inventory -->

The [OpenMapX extension](extension.json) bundles the four optional AGPL services and two AGPL integrations, `openconditions` and `crowd-reports`. Heavy ingest runs a second copy of the ingest service. The extension, service and integration manifests each declare AGPL-3.0-or-later. The `integrations/acceptance` directory contains test and build tooling.

Run `pnpm check:license-metadata` after adding, removing or renaming a component. It checks the manifests and license files and prints the expected inventory if this list is out of date.

Vendored third-party code keeps its upstream license. Third-party images such as PostGIS and, with OpenMapX, Valhalla and Redis run in separate containers. They communicate with OpenConditions over the network and retain their own licenses.

## Reusing the federation protocol

The original text and examples in the [federation specification](docs/federation-protocol.md) and the [protocol test vectors](packages/federation/src/__tests__/vectors) are available under [Apache-2.0](packages/federation/LICENSE). You can use them to implement and test a peer independently. This permission covers the project’s own material. Referenced standards, third-party examples and [source data](#source-data-licensing) keep their own terms. The [federation service](services/federation) remains AGPL-3.0-or-later.

## Trademarks

The [Trademark Policy](https://openconditions.org/trademark) covers the OpenConditions name and logo separately from the code licenses. You can say that your instance runs OpenConditions. You need written permission to brand your own service or fork as OpenConditions.

## Source-data licensing

OpenConditions does not relicense feed data. Each observation identifies its source in `provenance.sourceId` and its license in `provenance.attribution.license`. Follow the original license and attribution requirements, including those of upstream publishers.

The [road feed catalog](feeds/roads) lists NDW (CC0-1.0), [Die Autobahn GmbH and MobiData BW roadworks](feeds/roads/de.jsonc) (LicenseRef-GeoNutzV and DL-DE-BY-2.0 respectively), Fintraffic / Digitraffic (CC-BY-4.0) and DriveBC (LicenseRef-OGL-BC). WZDx licenses vary by publishing agency.

The **ODbL** governs data derived from OpenStreetMap, including the road graph the OpenLR resolver builds. Its share-alike obligation applies to that derived data.

The [publishing emitters](packages/publishers), public API, federation, archive and public fusion of linked features use the same [per-record license checks](packages/ingest-framework/src/public-license.ts) (`isPublicLicense`, `isPublicRecord`, `publicRecords`). Public exports exclude restricted sources. The record's own license and all stated upstream licenses must permit redistribution without a share-alike obligation. Publishing a new feed does not relax the terms of its sources.

## Contributing and relicensing

You retain ownership of your work. The [individual CLA](CLA.md) allows the steward to sublicense and relicense it, including on proprietary terms. Recipients get copyright permissions from the applicable distribution license. The CLA grants a separate, limited patent license. It does not change rights already granted or cover third-party material.

Under [v3’s open-source commitment](CLA.md#open-source-commitment), the steward must publish the source of the parts they use, free of charge, under each component’s license at submission. For example, a patch to an Apache-2.0 library must remain available under Apache-2.0 even if the steward also licenses it as part of a proprietary product. A public source archive can satisfy this duty. The commitment covers the contributor’s work and leaves all obligations under the distribution licenses intact.

See [how to sign](CONTRIBUTING.md#licensing-and-the-cla) and [how project decisions are made](CONTRIBUTING.md#project-governance).
