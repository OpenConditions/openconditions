/**
 * The licence codes of DCAT-AP.de, the German open data portals' vocabulary
 * (https://www.dcat-ap.de/def/licenses/, version of 2021-07-21), in lower
 * case. A portal writes the code alone or as the page
 * `http://dcat-ap.de/def/licenses/<code>`. Each is the registered licence it
 * names, or `restricted` where the vocabulary lists it under restricted use.
 *
 * Left out are the codes it lists as free that settle no licence for data:
 * those without a version (`cc-by`, `cc-by-sa`), the software licences
 * (`apache`, `bsd`, `gfdl`, `gpl/3.0`, `mozilla`), a mark or a status in place
 * of a grant (`ccpdm/1.0`, `officialwork`), Berlin's own terms of use
 * (`geonutz/20131001`) and the open licences it does not name (`other-open`,
 * `other-opensource`).
 */
export const DCAT_AP_DE_LICENSES: ReadonlyMap<string, string> = new Map([
  ["cc-zero", "CC0-1.0"],
  ["cc-by-de/3.0", "CC-BY-3.0-DE"],
  ["cc-by/4.0", "CC-BY-4.0"],
  ["cc-by-sa-de/3.0", "CC-BY-SA-3.0-DE"],
  ["cc-by-sa/4.0", "CC-BY-SA-4.0"],
  ["dl-by-de/1.0", "LicenseRef-DL-DE-BY-1.0"],
  ["dl-by-de/2.0", "DL-DE-BY-2.0"],
  ["dl-zero-de/2.0", "DL-DE-ZERO-2.0"],
  ["geonutz/20130319", "LicenseRef-GeoNutzV"],
  ["odbl", "ODbL-1.0"],
  ["odby", "ODC-By-1.0"],
  ["odcpddl", "PDDL-1.0"],
  ...[
    "cc-by-nc",
    "cc-by-nc-de/3.0",
    "cc-by-nc/4.0",
    "cc-by-nd",
    "cc-by-nd/3.0",
    "cc-by-nd/4.0",
    "dl-by-nc-de/1.0",
    "other-closed",
    "other-commercial",
    "other-freeware",
  ].map((code) => [code, "restricted"] as const),
]);
