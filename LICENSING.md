# Licensing

The [root license](LICENSE) is **AGPL-3.0-or-later**. If you modify an AGPL service, you must prominently offer everyone who uses it over a network free access to the corresponding source of your version. See section 13 of the AGPL.

The reusable libraries listed below and the standalone OpenLR resolver use **Apache-2.0**, which includes a patent grant. Each has its own `LICENSE` and a matching `license` declaration in `package.json` or `pyproject.toml`. That license takes precedence within the package. The AGPL services can use the Apache libraries. Keep AGPL code out of the Apache libraries so others can reuse them under Apache-2.0.

## Code inventory

Each name identifies a directory under the given path. For example, `packages/federation` is the Apache-licensed library and `services/federation` is the AGPL service.

<!-- license-inventory -->

- **Apache-2.0** under `packages/` covers `border`, `cameras`, `charging`, `contrib-client`, `contrib-core`, `core`, `datex2`, `federation`, `fuel`, `hazards`, `importer-contract`, `ingest-framework`, `model`, `model-border`, `model-charging`, `model-facilities`, `model-fuel`, `model-hazards`, `model-maritime`, `model-parking`, `model-registry`, `model-roads`, `model-vehicles`, `model-weather`, `ocpi`, `openlr`, `parking`, `publishers`, `road-network`, `roads`, `vehicles`, `weather`
- **AGPL-3.0-or-later** under `packages/` covers `conformance`, `probe-spike`, `storage`, `test-database`
- **Apache-2.0** under `services/` covers `openlr-resolver`
- **AGPL-3.0-or-later** under `services/` covers `contributions-api`, `federation`, `ingest`, `ingest-heavy`
- **AGPL-3.0-or-later** under `integrations/` covers `acceptance`, `crowd-reports`, `openconditions`

<!-- /license-inventory -->

The [OpenMapX extension](extension.json) bundles the four optional AGPL services and two AGPL integrations, `openconditions` and `crowd-reports`. Heavy ingest runs a second copy of the ingest service. The extension, service and integration manifests each declare AGPL-3.0-or-later. The `integrations/acceptance` directory contains test and build tooling.

The native importers in `importers` are Apache-2.0 as well. Each crate declares it, and one [license](importers/LICENSE) covers the workspace. The ingest image carries the notices of the crates linked into them in `dist/importers/native-notices.txt`.

Run `pnpm check:license-metadata` after adding, removing or renaming a component. It checks the manifests and license files and prints the expected inventory if this list is out of date.

Vendored third-party code keeps its upstream license. Third-party images such as PostGIS and, with OpenMapX, Valhalla and Redis run in separate containers. They communicate with OpenConditions over the network and retain their own licenses.

## Reusing the federation protocol

Florian Rachmann, as project steward, licenses the project’s original [specification text and examples](docs/federation-protocol.md) and its own material in the [protocol test vectors](packages/federation/src/__tests__/vectors) under [Apache-2.0](packages/federation/LICENSE). You can use them to implement and test an independent peer. When redistributing the material, include the license, retain applicable notices and mark modified files. The [federation service](services/federation) remains AGPL-3.0-or-later.

Referenced standards, third-party examples and [source data](#source-data-licensing) keep their own terms. The test key in `signing.json` and its representations in `multibase.json` and `actor.json` come from [RFC 9421 Appendix B.1.4](https://www.rfc-editor.org/rfc/rfc9421.html#appendix-B.1.4). The first case in `content-digest.json` uses the SHA-256 example from [RFC 9530 Appendix D](https://www.rfc-editor.org/rfc/rfc9530.html#appendix-D). Retain the IETF notices with those examples. The [IETF Trust provisions](https://trustee.ietf.org/documents/trust-legal-provisions/tlp-5/) govern reuse of RFC material.

## Trademarks

The [Trademark Policy](https://openconditions.org/trademark) covers the OpenConditions name and logo separately from the code licenses. You can say that your instance runs OpenConditions. You need written permission to brand your own service or fork as OpenConditions.

## Source-data licensing

OpenConditions does not relicense feed data. Each observation identifies its source in `provenance.sourceId` and its license in `provenance.attribution.license`. Follow the original license and attribution requirements, including those of upstream publishers.

The [road feed catalog](feeds/roads) lists NDW (CC0-1.0), [Die Autobahn GmbH and MobiData BW roadworks](feeds/roads/de.jsonc) (LicenseRef-GeoNutzV and DL-DE-BY-2.0 respectively), Fintraffic / Digitraffic (CC-BY-4.0) and DriveBC (LicenseRef-OGL-BC). WZDx licenses vary by publishing agency.

The **ODbL** governs data derived from OpenStreetMap, including the road graph the OpenLR resolver builds. Its share-alike obligation applies to that derived data.

The [publishing emitters](packages/publishers), public API, federation, archive and public fusion of linked features use the same [per-record license checks](packages/ingest-framework/src/public-license.ts) (`isPublicLicense`, `isPublicRecord`, `publicRecords`). Public exports exclude restricted sources. The record's own license and all stated upstream licenses must permit redistribution without a share-alike obligation. Publishing a new feed does not relax the terms of its sources.

## Contributing and relicensing

You own your contributions. The [individual CLA](CLA.md) lets the steward license them commercially, including through distributors and resellers. If you use the software, your copyright permissions come from the license you received it under. Section 3 describes the separate patent grant.

Suppose you submit a patch to an Apache-2.0 library. The steward uses it in a hosted service without merging your PR. Under [Section 2 of v3](CLA.md#open-source-commitment), the steward must publish the parts of your patch used in that service under Apache-2.0. The steward must keep a free public copy under their control and include enough context to apply the patch to the public revision you started from. A public merge covers only the changes it contains.

The license notices in effect when you submit each part determine its license. Third-party material keeps its own terms even in the same directory. The steward must keep the source available throughout the uses listed in Section 2 and for at least three years after the last non-open-source grant covering it. Section 2 also explains when a failure to publish or restore access requires the steward to suspend licensing, distribution and hosting.

The promise covers your contribution. It doesn’t guarantee that future versions or private features will be open source. Obligations under other licenses still apply. Only a successor who accepts the same duties in writing can take over project licensing or gain independent authority to relicense contributions separately on proprietary terms.

When you sign v3 publicly, the steward’s promises also cover your previously accepted work from that day on. Earlier grants stay in place. The steward follows the same publication, availability and succession rules for earlier contributors who haven’t signed v3, as a matter of project policy.

See [how to sign](CONTRIBUTING.md#licensing-and-the-cla) and [how project decisions are made](CONTRIBUTING.md#project-governance).
