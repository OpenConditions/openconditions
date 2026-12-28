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

You keep ownership. The [individual CLA](CLA.md) lets the steward license contributions commercially, including through distributors and resellers. Your rights as a user come from the applicable distribution license. The separate patent grant in Section 3 has its own scope. Independent authority to set project licensing or relicense contributions separately on proprietary terms can pass only to a successor that takes on the same obligations in writing.

Under [v3’s open-source commitment](CLA.md#open-source-commitment), the steward must publish the contributed source they use, even for an unmerged patch used in a hosted service. The public copy must be free, under the steward’s control and usable with its public base. An integrated public revision covers only the material it contains. The promise covers the contributed work and leaves obligations under other licenses intact. It does not guarantee that future versions or private features will be open source.

The applicable notices at submission determine the license for each part. For example, an Apache-2.0 library patch stays available under Apache-2.0. Third-party material inside the same directory keeps its own terms. The source must stay available during the uses listed in Section 2 and for at least three years after the last non-open-source grant covering it. Section 2 specifies when the steward must suspend licensing, distribution and hosting until publication or restoration.

Signing v3 extends the steward’s promises to previously accepted contributions going forward. Earlier grants stay intact. As project policy, the steward follows the same publication, availability and succession commitments for previously accepted work from contributors who have not signed v3. This policy does not sign an agreement for anyone.

See [how to sign](CONTRIBUTING.md#licensing-and-the-cla) and [how project decisions are made](CONTRIBUTING.md#project-governance).
