# NDW VILD regression capture

`ndw-method2-points.xml` retains the nine records without supplied geometry from
NDW's `actueel_beeld.xml`, published at `2026-10-15T18:46:00.002131626Z` on
15 October 2026. Original situation/record IDs, groups and publication time are
preserved; namespace declarations needed by the extracted records are included.
These are Method2 point references for VILD `8 / 6.13 / A`, without offsets.
The source is NDW/Rijkswaterstaat open traffic data (CC0).

Full input SHA-256:
`24bdefdfeebcf17ab4ba62ae14d3ad59e7114fd9c0317d0512e211a03e2463ff`.

`ndw-mixed-editions.xml` retains two whole situations, five records, from the `actueel_beeld.xml` published at `2026-12-29T18:58:00.000768054Z`. `NLRWS_0005610953` names VILD `8 / 6.14 / A`. `RWS01_SM1140266_D2_WWA` names `8 / 6.13 / A`, and one of its four records also supplies coordinates. The fixture preserves the original message envelope and the two situations verbatim. It omits the other situations. The source and licence are the same. Full input SHA-256: `8a5144b521f13b774558554cac44de47a0f0ea1e9f65fafc2b9ac94252d5820b`.

The official VILD archives, licence, generation procedure, measured gain and
precision limitations are documented in
[the location-reference research](../../../../../../docs/location-reference-research.md).
These coded points establish coarse locations, not exact closure extents.

`publisher-point-comparison.json` covers the 15 Method2 records in the 15 October 2026 publication that also supplied an explicit point (10 distinct codes). The distances are great-circle separations in metres between the official table point and the publisher point. These independent publisher points provide no survey evidence for the coordinates or the extent of closures. Repeated codes remain separate records. Do not treat them as independent survey samples.
