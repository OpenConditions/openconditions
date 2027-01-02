import { SaxesParser, type SaxesTagNS } from "saxes";
import { skipEvent } from "./event-skips.js";
import { feedOrigin } from "./feed-origin.js";
import type { RoadEvent } from "./model.js";
import { sevasDirection } from "./sevas-effects.js";
import { canonicalSnapshotValue, type RoadSnapshotReport } from "./snapshot.js";
import type { SourceDescriptor } from "./types.js";

const WFS = "http://www.opengis.net/wfs/2.0";
const GML = "http://www.opengis.net/gml/3.2";
const MS = "http://mapserver.gis.umn.edu/mapserver";
const MAX_MEMBERS = 100_000;
const OUT_OF_SCOPE = new Set([
  "244.1",
  "250",
  "251",
  "257-57",
  "260",
  "261",
  "263",
  "264",
  "266",
  "269",
]);
const integer = (v: string | undefined) =>
  v !== undefined && /^(0|[1-9]\d*)$/.test(v) && Number.isSafeInteger(Number(v))
    ? Number(v)
    : undefined;
const attr = (tag: SaxesTagNS, name: string) => tag.attributes[name]?.value;

/**
 * A complete SEVAS WFS document, including dispositions for excluded or unplaced segments.
 * What breaks the collection refuses it whole; a member that breaks its form is an error of its
 * own, under its segment where it gives that.
 */
export function parseSevasSnapshot(
  input: string | Buffer,
  src: SourceDescriptor,
): RoadSnapshotReport {
  const report: RoadSnapshotReport = { inputCount: 0, records: [], errors: [] };
  const stack: SaxesTagNS[] = [];
  let matched: number | undefined;
  let returned: number | undefined;
  let rootSeen = false;
  let member = false;
  let recordSeen = false;
  let p: Record<string, string> | undefined;
  let field: string | undefined;
  let value = "";
  let nested = false;
  let position = "";
  let crs: string | undefined;
  let dimension: string | undefined;
  let lineCount = 0;
  let posCount = 0;
  let geometryCount = 0;
  const now = new Date().toISOString();
  /** What is wrong with the member being read, if anything is. */
  let fault: string | undefined;
  const refuse = (message: string): never => {
    throw new Error(`sevas: ${message}`);
  };
  const fail = (message: string): void => {
    if (!member) refuse(message);
    fault ??= message;
  };

  function finishMember() {
    const props = p ?? {};
    const local = integer(props["segment_id"]);
    const id = local === undefined ? null : `${src.id}:segment-${local}`;
    const sign = props["typ"];
    if (!p) fail("member has no restriction segment");
    else if (id === null) fail("missing or invalid segment_id");
    else if (!sign || !/^\d{3}(?:[.-]\d{1,2})?$/.test(sign)) fail("invalid sign type");
    if (id === null || !sign || fault !== undefined) {
      report.errors.push({
        code: "malformed_record",
        id,
        sourcePath: `member[${report.inputCount - 1}]: ${fault}`,
      });
      return;
    }
    const base = {
      id,
      version: null,
      versionTime: null,
      fingerprint: canonicalSnapshotValue({
        properties: props,
        crs,
        dimension,
        position: position
          .trim()
          .split(/\s+/)
          .map((token) => (Number.isFinite(Number(token)) ? Number(token) : token)),
      }),
    };
    if (OUT_OF_SCOPE.has(sign)) {
      report.records.push({ ...base, disposition: "terminal" });
      return;
    }
    const numbers = position.trim().split(/\s+/).map(Number);
    const coordinates: [number, number][] = [];
    const supported = crs === "urn:ogc:def:crs:EPSG::4326";
    if (
      supported &&
      dimension === "2" &&
      lineCount === 1 &&
      posCount === 1 &&
      numbers.length >= 4 &&
      numbers.length % 2 === 0
    ) {
      for (let i = 0; i < numbers.length; i += 2) {
        const lat = numbers[i];
        const lon = numbers[i + 1];
        if (lat !== undefined && lon !== undefined) coordinates.push([lon, lat]);
      }
    }
    const firstCoord = coordinates[0];
    if (
      coordinates.length < 2 ||
      !firstCoord ||
      coordinates.some(
        ([lon, lat]) =>
          !Number.isFinite(lon) ||
          !Number.isFinite(lat) ||
          Math.abs(lon) > 180 ||
          Math.abs(lat) > 90,
      ) ||
      !coordinates.some((c) => c[0] !== firstCoord[0] || c[1] !== firstCoord[1])
    ) {
      skipEvent(src.id, "no_geometry", id);
      report.records.push({ ...base, disposition: "unlocatable" });
      return;
    }
    const classification =
      sign === "253"
        ? { kind: "restriction", type: "access", subtype: "truck_ban" }
        : sign === "262" || sign === "265"
          ? {
              kind: "restriction",
              type: "dimension",
              subtype: sign === "262" ? "weight" : "height",
            }
          : { kind: "restriction", type: "access" };
    const event: RoadEvent = {
      id,
      source: src.id,
      sourceFormat: "sevas",
      domain: "roads",
      kind: "event",
      type: "dimension_restriction",
      category: "conditions",
      isPlanned: false,
      severity: "unknown",
      severitySource: "derived",
      status: "active",
      geometry: { type: "LineString", coordinates },
      directionRef: sevasDirection(props["fahrtri"]),
      headline: `SEVAS ${sign}${props["name"] ? `: ${props["name"]}` : ""}`,
      roads: props["name"] ? [{ name: props["name"] }] : [],
      situation: {
        classification,
        externalIds: ["restrkn_id", "osm_id", "osm_vers"].flatMap((key) =>
          props[key] ? [{ scheme: "provider", id: `${key}:${props[key]}`, authority: src.id }] : [],
        ),
      },
      sourceRaw: props,
      origin: feedOrigin(src),
      dataUpdatedAt: now,
      fetchedAt: now,
      isStale: false,
    };
    report.records.push({ ...base, disposition: "accepted", event });
  }

  const parser = new SaxesParser({ xmlns: true });
  parser.on("doctype", () => fail("DOCTYPE is not supported"));
  parser.on("opentag", (tag) => {
    const parent = stack.at(-1);
    stack.push(tag);
    if (stack.length === 1) {
      if (rootSeen || tag.uri !== WFS || tag.local !== "FeatureCollection")
        fail("expected WFS FeatureCollection");
      rootSeen = true;
      matched = integer(attr(tag, "numberMatched"));
      returned = integer(attr(tag, "numberReturned"));
      if (
        matched === undefined ||
        returned === undefined ||
        matched > MAX_MEMBERS ||
        matched !== returned ||
        attr(tag, "next")
      )
        fail("incomplete or capped FeatureCollection");
    } else if (stack.length === 2 && tag.uri === WFS && tag.local === "member") {
      member = true;
      recordSeen = false;
      p = undefined;
      fault = undefined;
      if (++report.inputCount > MAX_MEMBERS) refuse("member limit exceeded");
    } else if (stack.length === 2 && !([GML, WFS].includes(tag.uri) && tag.local === "boundedBy")) {
      fail("unexpected FeatureCollection child");
    } else if (member && stack.length === 3) {
      const segment = tag.uri === MS && tag.local === "restriktionen_segmente";
      if (recordSeen || !segment) fail("unexpected WFS member");
      // Of two segments in one member neither is the one it lists.
      if (!recordSeen) p = {};
      else if (segment) p = undefined;
      recordSeen = true;
      position = "";
      crs = undefined;
      dimension = undefined;
      lineCount = 0;
      posCount = 0;
      geometryCount = 0;
    } else if (p && stack.length === 4 && tag.uri === MS && tag.local !== "msGeometry") {
      field = tag.local;
      if (Object.hasOwn(p, field) || Object.keys(p).length >= 100)
        fail("duplicate or excessive segment fields");
      value = "";
      nested = false;
    } else if (field) {
      fail("nested scalar field");
      nested = true;
    }
    if (p && stack.length === 4) {
      if (tag.uri === MS && tag.local === "msGeometry") {
        if (++geometryCount > 1) fail("duplicate segment geometry");
      } else if (tag.uri !== MS && !(tag.uri === GML && tag.local === "boundedBy")) {
        fail("foreign segment child");
      }
    }
    if (
      parent?.uri === MS &&
      parent.local === "msGeometry" &&
      !(tag.uri === GML && tag.local === "LineString")
    )
      fail("unsupported or mixed segment geometry");
    if (
      parent?.uri === GML &&
      parent.local === "LineString" &&
      !(tag.uri === GML && tag.local === "posList")
    )
      fail("unexpected LineString child");
    if (
      [GML, WFS].includes(parent?.uri ?? "") &&
      parent?.local === "boundedBy" &&
      !(tag.uri === GML && tag.local === "Envelope")
    )
      fail("unexpected boundedBy child");
    if (
      parent?.uri === GML &&
      parent.local === "Envelope" &&
      !(tag.uri === GML && ["lowerCorner", "upperCorner"].includes(tag.local))
    )
      fail("unexpected envelope child");
    if (parent?.uri === GML && ["posList", "lowerCorner", "upperCorner"].includes(parent.local))
      fail("nested geometry coordinate");
    if (
      p &&
      parent?.local === "msGeometry" &&
      parent.uri === MS &&
      tag.uri === GML &&
      tag.local === "LineString"
    ) {
      if (++lineCount > 1) fail("multiple LineStrings");
      crs = attr(tag, "srsName");
    }
    if (
      p &&
      parent?.local === "LineString" &&
      parent.uri === GML &&
      tag.uri === GML &&
      tag.local === "posList"
    ) {
      if (++posCount > 1) fail("multiple coordinate lists");
      dimension = attr(tag, "srsDimension") ?? attr(parent, "srsDimension");
    }
  });
  const text = (s: string) => {
    if (field) {
      if (value.length + s.length <= 4096) value += s;
      else fail("scalar field limit exceeded");
    } else if (stack.at(-1)?.uri === GML && stack.at(-1)?.local === "posList" && p) position += s;
  };
  parser.on("text", text);
  parser.on("cdata", text);
  parser.on("closetag", (tag) => {
    if (field && stack.length === 4) {
      // A field in another form, or given twice, says nothing.
      if (p && Object.keys(p).length < 100)
        p[field] = nested || Object.hasOwn(p, field) ? "" : value.trim();
      field = undefined;
    }
    if (stack.length === 2 && tag.uri === WFS && tag.local === "member") {
      finishMember();
      member = false;
      p = undefined;
    }
    stack.pop();
  });
  parser.write(input.toString()).close();
  const read = report.records.length + report.errors.length;
  if (!rootSeen || matched !== report.inputCount || returned !== read)
    refuse("member count mismatch");
  return report;
}
