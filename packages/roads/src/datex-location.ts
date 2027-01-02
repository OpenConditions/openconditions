import { coreLog } from "@openconditions/core";
import {
  getXmlAttribute,
  getXmlChild,
  getXmlChildren,
  getXmlChildText,
  isXmlObject,
  type Reprojector,
  stripXmlNamespace,
  type XmlObject,
} from "@openconditions/datex2";
import type { DirectionRef, Text } from "@openconditions/model";
import type { RestrictionIssue, RoadRestrictionFact } from "@openconditions/model-roads";
import type { Geometry } from "geojson";
import { resolveGeometry } from "./datex-geometry.js";
import {
  collectLeaf,
  descendantsNamed,
  findFirst,
  hasElement,
  multilingualText,
  text,
} from "./datex-xml.js";
import type { RoadEvent, RoadRef } from "./model.js";
import { bearingIn, entryOf, UNDETERMINED } from "./situation/location.js";
import { resolveAlertC, tmcTables } from "./tmc/index.js";
import { resolveVild, type VildReference } from "./tmc/vild.js";

/** `alertCDirectionCoded` of v3 and v2, and DGT's `tpegDirectionRoad`; `unknown` states none. */
const AXIS_DIRECTIONS: Record<string, "positive" | "negative" | "both"> = {
  positive: "positive",
  negative: "negative",
  both: "both",
  bothWays: "both",
};

const OPPOSITE = { positive: "negative", negative: "positive", both: "both" } as const;

/** What `alertCAffectedDirection` makes of the coded direction. Any other word says nobody knows what. */
const AFFECTED_DIRECTIONS: Record<string, "coded" | "opposite" | "both"> = {
  aligned: "coded",
  unknown: "coded",
  opposite: "opposite",
  both: "both",
};

/**
 * One Alert-C reference block found in a location: the way of the road it
 * affects, which its `alertCAffectedDirection` states against the coded one.
 */
interface AlertCDirectionRef {
  value: "positive" | "negative" | "both" | "unknown";
  directionCoded: string | null;
  affectedDirection: string | null;
  /** Whether another direction than the coded one is affected, or one nobody can tell. */
  isOther: boolean;
  refs: Record<string, unknown>;
}

/**
 * The locations a record's own location is made of: the ones a DATEX itinerary
 * or group lists, else the location itself. Reading these explicitly keeps
 * direction tied to the location that declared it, instead of the first
 * direction token found anywhere.
 */
function locationsOf(rec: XmlObject): XmlObject[] {
  const locRef = getXmlChild(rec, "locationReference") ?? getXmlChild(rec, "groupOfLocations");
  if (!locRef) return [];
  const members = ["locationContainedInItinerary", "locationContainedInGroup"]
    .flatMap((name) => getXmlChildren(locRef, name))
    .map((entry) => getXmlChild(entry, "location") ?? entry);
  return members.length === 0 ? [locRef] : members;
}

/**
 * Whether a location element is itself declared an Alert-C type, with the
 * fields of an `alertCPoint` or `alertCLinear` inline on it and no wrapper.
 * Both are valid DATEX and publishers differ.
 */
const isInlineAlertC = (location: XmlObject) =>
  /^AlertC/i.test(stripXmlNamespace(getXmlAttribute(location, "type") ?? ""));

function alertCDirectionIn(location: XmlObject): AlertCDirectionRef | null {
  const block =
    getXmlChild(location, "alertCLinear") ??
    getXmlChild(location, "alertCPoint") ??
    (isInlineAlertC(location) ? location : undefined);
  if (!block) return null;
  const direction = getXmlChild(block, "alertCDirection");
  // An empty element states no direction.
  const filled = (value: string | undefined) => value?.trim() || null;
  const directionCoded = filled(getXmlChildText(direction, "alertCDirectionCoded"));
  const affectedDirection = filled(getXmlChildText(direction, "alertCAffectedDirection"));
  const refs: Record<string, unknown> = { scheme: "alert_c" };
  const put = (key: string, value: string | undefined) => {
    if (value !== undefined) refs[key] = value;
  };
  put("countryCode", getXmlChildText(block, "alertCLocationCountryCode"));
  // Table number and version are separate source fields; concatenating them
  // would invent an identifier the publisher never issued.
  put("tableNumber", getXmlChildText(block, "alertCLocationTableNumber"));
  put("tableVersion", getXmlChildText(block, "alertCLocationTableVersion"));
  put(
    "primaryLocation",
    getXmlChildText(
      getXmlChild(getXmlChild(block, "alertCMethod4PrimaryPointLocation"), "alertCLocation"),
      "specificLocation",
    ),
  );
  put(
    "secondaryLocation",
    getXmlChildText(
      getXmlChild(getXmlChild(block, "alertCMethod4SecondaryPointLocation"), "alertCLocation"),
      "specificLocation",
    ),
  );
  if (directionCoded !== null) refs["directionCoded"] = directionCoded;
  if (affectedDirection !== null) refs["affectedDirection"] = affectedDirection;
  const coded = directionCoded === null ? undefined : entryOf(AXIS_DIRECTIONS, directionCoded);
  const affected =
    affectedDirection === null ? undefined : entryOf(AFFECTED_DIRECTIONS, affectedDirection);
  return {
    value:
      affectedDirection === null || affected === "coded"
        ? (coded ?? "unknown")
        : affected === "both"
          ? "both"
          : affected === "opposite" && coded !== undefined
            ? OPPOSITE[coded]
            : "unknown",
    directionCoded,
    affectedDirection,
    isOther: affectedDirection !== null && affected !== "coded",
    refs,
  };
}

const alertCDirectionsOf = (locations: readonly XmlObject[]) =>
  locations.map(alertCDirectionIn).filter((entry) => entry !== null);

const statesDirection = ({ directionCoded, isOther }: AlertCDirectionRef) =>
  directionCoded !== null || isOther;

/** The one value several locations agree on. */
const agreed = <T>(values: readonly T[]): T | undefined =>
  new Set(values).size === 1 ? values[0] : undefined;

/**
 * The direction a record's location states, in the scheme it states it in.
 *
 * An Alert-C direction both ways or opposite to the coded one, or Alert-C
 * directions that disagree from one location to the next, hold whatever a
 * bearing says: the bearing is how the road runs at one point. Otherwise a
 * bearing comes first, as it alone tells the carriageways of a point apart
 * without the location table, then the Alert-C direction, then the one DGT
 * states along the road (see
 * `DatexCameraDevice.directionRoad`). `tpegDirection` is not read: DGT gives
 * `eastBound` for both ways of a road.
 */
export function directionOf(rec: XmlObject): DirectionRef | undefined {
  const locations = locationsOf(rec);
  const coded = alertCDirectionsOf(locations).filter(statesDirection);
  const alertC = agreed(coded.map((entry) => entry.value));
  const isOther = coded.some((entry) => entry.isOther);
  if (coded.length > 0 && (alertC === undefined || alertC === "both" || isOther)) {
    return { value: alertC ?? "unknown", basis: "alert_c" };
  }

  const bearings = locations.flatMap((location) => {
    const raw = text(getXmlChild(location, "pointByCoordinates")?.["bearing"])?.trim() ?? "";
    // NDW writes 0 where it has no bearing, on roads that run any way.
    return Number(raw) === 0 ? [] : (bearingIn(raw) ?? []);
  });
  const bearingDeg = agreed(bearings);
  if (bearingDeg !== undefined) return { value: "unknown", basis: "bearing", bearingDeg };
  if (alertC !== undefined) return { value: alertC, basis: "alert_c" };

  const road = locations
    .flatMap((location) => collectLeaf(location, "tpegDirectionRoad"))
    .filter((value) => value.trim() !== "")
    .map((value) => entryOf(AXIS_DIRECTIONS, value) ?? "unknown");
  if (road.some((value) => value !== "unknown"))
    return { value: agreed(road) ?? "unknown", basis: "road_reference" };
  return bearings.length > 0 ? { value: "unknown", basis: "bearing" } : undefined;
}

/**
 * Source direction for restriction facts, read from the record's own
 * locations. The value stays in its declared reference scheme: an
 * Alert-C `positive` is not an OSM forward orientation, and mapping it to one
 * would need the location table this parser does not consult.
 */
export function restrictionDirectionOf(rec: XmlObject): {
  direction: RoadRestrictionFact["direction"];
  sourceLocationRefs: Record<string, unknown>;
  issues: RestrictionIssue[];
} {
  const unknown = {
    direction: { basis: "unknown" as const, value: "unknown" as const, description: null },
    sourceLocationRefs: {} as Record<string, unknown>,
    issues: [] as RestrictionIssue[],
  };
  const found = alertCDirectionsOf(locationsOf(rec));
  const firstFound = found[0];
  if (firstFound === undefined) {
    const openlr = collectOpenLr(rec);
    if (openlr === undefined) return unknown;
    return { ...unknown, sourceLocationRefs: { scheme: "openlr", openlr } };
  }

  const refs = firstFound.refs;
  const declared = found.filter(statesDirection);
  const distinct = new Set(declared.map((entry) => entry.value));
  if (distinct.size > 1) {
    return {
      direction: { basis: "alert_c", value: "unknown", description: null },
      sourceLocationRefs: refs,
      issues: [
        {
          code: "conflicting_direction",
          factId: null,
          sourcePath: "situationRecord.locationReference",
          sourceTokens: {
            directionCoded: declared.map((entry) => entry.directionCoded),
          },
        },
      ],
    };
  }

  const chosen = declared[0] ?? firstFound;
  return {
    direction: {
      basis: "alert_c",
      value: chosen.value,
      description: chosen.affectedDirection,
    },
    sourceLocationRefs: refs,
    issues: [],
  };
}

/** A road name given as a plain string, in no stated language. */
function plainName(name: string | undefined): Text | undefined {
  const trimmed = name?.trim();
  return trimmed ? [{ lang: UNDETERMINED, text: trimmed }] : undefined;
}

export function roadsOf(rec: XmlObject): RoadRef[] {
  // v2 feeds (e.g. Straßen.NRW) put the location under `groupOfLocations` and
  // nest the road under `roadInformation`, not directly on `locationReference`.
  const locRef = getXmlChild(rec, "locationReference") ?? getXmlChild(rec, "groupOfLocations");
  if (!locRef) return [];
  const pointLoc = getXmlChild(locRef, "pointLocation");

  // roadName/roadNumber may be a plain leaf or a multilingual object, and may sit
  // a few levels down (roadInformation > roadNumber / roadDirection). DATEX v3
  // names a road only in supplementaryPositionalDescription/roadInformation (a
  // plain string, where DGT and CITA put it, and where our own export writes it)
  // or on a linearElement (multilingual); a name there outranks a direction.
  // Only a multilingual name says which language it is in; it keeps every one.
  const names =
    plainName(getXmlChildText(locRef, "roadName")) ??
    multilingualText(getXmlChild(locRef, "roadName")) ??
    plainName(getXmlChildText(pointLoc, "roadName")) ??
    plainName(
      descendantsNamed(locRef, "roadInformation")
        .map((info) => getXmlChildText(info, "roadName"))
        .find((name) => name !== undefined),
    ) ??
    descendantsNamed(locRef, "linearElement")
      .map((element) => multilingualText(getXmlChild(element, "roadName")))
      .find((name) => name !== undefined) ??
    multilingualText(findFirst(locRef, "roadDirection"));
  const roadRef =
    getXmlChildText(locRef, "roadNumber") ??
    getXmlChildText(pointLoc, "roadNumber") ??
    collectLeaf(locRef, "roadNumber")[0];

  const [primary] = names ?? [];
  if (!primary && !roadRef) return [];
  return [
    {
      ...(primary ? { name: primary.text } : {}),
      ...(primary && primary.lang !== UNDETERMINED ? { nameLang: primary.lang } : {}),
      ...(names && names.length > 1 ? { names } : {}),
      ref: roadRef,
    },
  ];
}

/**
 * Extracts an OpenLR base64 string from the record's locationReference, if
 * present. Tries several common element names used by DATEX II v2 and v3.
 */
export function collectOpenLr(rec: XmlObject): string | undefined {
  const locRef = getXmlChild(rec, "locationReference");

  if (locRef) {
    const candidates = ["openlrBinary", "base64", "openLRBinary"];
    for (const name of candidates) {
      const val = getXmlChildText(locRef, name);
      if (val) return val;
    }
  }

  return getXmlChildText(rec, "openlrBinary") ?? undefined;
}

/** The location code under a primary/secondary point-location wrapper. */
function specificLocationOf(wrapper: XmlObject | undefined, strict = false): number | undefined {
  const raw = getXmlChildText(getXmlChild(wrapper, "alertCLocation"), "specificLocation");
  if (!raw || (strict && !/^\d+$/.test(raw))) return undefined;
  const code = parseInt(raw, 10);
  // 0 is the format's "no location" placeholder — some publishers emit an
  // otherwise-empty Alert-C block rather than omitting it.
  return Number.isSafeInteger(code) && code > 0 ? code : undefined;
}

/**
 * The full Alert-C reference on a record, if it carries one.
 *
 * v2 publishers (the German state feeds) nest the location under
 * `groupOfLocations` while v3 uses `locationReference`; both are searched
 * because the German feeds are precisely the ones this exists to resolve.
 */
function alertCBlockOf(rec: XmlObject): XmlObject | undefined {
  const locRef = getXmlChild(rec, "locationReference") ?? getXmlChild(rec, "groupOfLocations");
  if (!locRef) return undefined;
  return (
    findFirst(locRef, "alertCPoint") ??
    findFirst(locRef, "alertCLinear") ??
    (isInlineAlertC(locRef) ? locRef : undefined)
  );
}

function alertCRefOf(rec: XmlObject): VildReference | undefined {
  const alertC = alertCBlockOf(rec);
  if (!alertC) return undefined;

  // A missing/placeholder primary is reported as `no-reference` by the resolver
  // rather than bailing here: "the record has no Alert-C block at all" and "it
  // has one but names no location" call for different fixes, and collapsing
  // them into one silent absence is what hid this loss in the first place.
  const country = getXmlChildText(alertC, "alertCLocationCountryCode");
  const strict = country?.trim() === "8";
  const primary = specificLocationOf(
    findFirst(alertC, "alertCMethod4PrimaryPointLocation") ??
      findFirst(alertC, "alertCMethod2PrimaryPointLocation"),
    strict,
  );

  const secondary = specificLocationOf(
    findFirst(alertC, "alertCMethod4SecondaryPointLocation") ??
      findFirst(alertC, "alertCMethod2SecondaryPointLocation"),
    strict,
  );

  return {
    type: stripXmlNamespace(getXmlAttribute(alertC, "type") ?? ""),
    hasOffsets: hasElement(alertC, "offsetDistance"),
    hasSecondary:
      hasElement(alertC, "alertCMethod2SecondaryPointLocation") ||
      hasElement(alertC, "alertCMethod4SecondaryPointLocation"),
    ...(getXmlChildText(alertC, "alertCLocationCountryCode")
      ? { country: getXmlChildText(alertC, "alertCLocationCountryCode") }
      : {}),
    ...(getXmlChildText(alertC, "alertCLocationTableNumber")
      ? { table: getXmlChildText(alertC, "alertCLocationTableNumber") }
      : {}),
    ...(getXmlChildText(alertC, "alertCLocationTableVersion")
      ? { version: getXmlChildText(alertC, "alertCLocationTableVersion") }
      : {}),
    ...(primary !== undefined ? { primary } : {}),
    ...(secondary !== undefined ? { secondary } : {}),
  };
}

/**
 * A compact description of how a record says where it is: the location
 * element's declared type plus its child element names. Emitted only for
 * records we failed to place, to name the referencing scheme that lost them.
 */
function locationShapeOf(rec: XmlObject): string {
  const locRef = getXmlChild(rec, "locationReference") ?? getXmlChild(rec, "groupOfLocations");
  if (!locRef) return "(no location element)";
  const type = getXmlAttribute(locRef, "type");
  const children = Object.keys(locRef)
    .filter((k) => !k.startsWith("@_"))
    .map((k) => {
      // One level in, because the child's own name rarely says whether the
      // record is placeable — `linearWithinLinearElement` could hold a road
      // reference or coordinates, and only its contents distinguish them.
      const inner = locRef[k];
      const grandchildren = isXmlObject(inner)
        ? Object.keys(inner)
            .filter((g) => !g.startsWith("@_"))
            .map(stripXmlNamespace)
            .sort()
        : [];
      return grandchildren.length > 0
        ? `${stripXmlNamespace(k)}>${grandchildren.join(",")}`
        : stripXmlNamespace(k);
    })
    .sort();
  // Plus the leaf names anywhere beneath, which is what actually says whether
  // a record is placeable: a wrapper called `any` or `extension` reveals
  // nothing, while the leaves it holds name the referencing scheme.
  const leaves = new Set<string>();
  const collect = (n: unknown, depth: number): void => {
    if (depth > 6 || leaves.size > 12) return;
    if (Array.isArray(n)) {
      n.forEach((x) => {
        collect(x, depth);
      });
      return;
    }
    if (!isXmlObject(n)) return;
    for (const [k, v] of Object.entries(n)) {
      if (k.startsWith("@_")) continue;
      if (isXmlObject(v) || Array.isArray(v)) collect(v, depth + 1);
      else leaves.add(stripXmlNamespace(k));
    }
  };
  collect(locRef, 0);

  const head = `${type ? `${stripXmlNamespace(type)}:` : ""}${children.join("+") || "(empty)"}`;
  if (leaves.size === 0) return head;

  // Where the leaves are as opaque as the wrappers (`any` inside `any`), names
  // alone cannot say what the referencing scheme is. A short excerpt of the
  // values can, and it is the difference between another guess and a fix.
  const opaque = [...leaves].every((l) => /^(any|value|extension|content)$/i.test(l));
  const detail = opaque ? ` ≈${JSON.stringify(locRef).slice(0, 160)}` : "";
  return `${head}{${[...leaves].sort().join(",")}}${detail}`;
}

/** Alert-C `alertCDirectionCoded` as the TMC direction bit. */
const ALERT_C_DIRECTION_BITS: Readonly<Record<string, 0 | 1>> = { positive: 0, negative: 1 };
/** `alertCAffectedDirection` values that say which way is affected; `unknown` says none. */
const ALERT_C_AFFECTED = new Set(["aligned", "opposite", "both"]);

/** The distance of a method-4 point from its location, in metres. */
function offsetOf(wrapper: XmlObject | undefined): number | undefined {
  const node = getXmlChild(wrapper, "offsetDistance");
  const raw = getXmlChildText(node, "offsetDistance") ?? text(node);
  const metres = raw === undefined || raw.trim() === "" ? Number.NaN : Number(raw);
  return Number.isFinite(metres) && metres >= 0 ? metres : undefined;
}

/**
 * Alert-C/TMC reference: country, table and primary location, and where the
 * record states them, its secondary location, coded and affected direction,
 * method and the method-4 offsets, kept beside any coordinates.
 */
function tmcOf(rec: XmlObject): NonNullable<RoadEvent["externalRefs"]>["tmc"] | undefined {
  const ref = alertCRefOf(rec);
  if (!ref?.country || !ref.table || ref.primary === undefined) return undefined;
  if (!/^\d+(?:\.\d+)?$/.test(ref.table)) return undefined;
  const table = Number(ref.table);
  // Alert-C table numbers are small whole numbers; past the safe integers a
  // number is no table, and it would not survive being written back.
  if (!Number.isSafeInteger(Math.trunc(table))) return undefined;
  const version = Number.isInteger(table)
    ? ref.version
    : [ref.table, ref.version].filter(Boolean).join(".");
  const block = alertCBlockOf(rec);
  const coded = getXmlChildText(getXmlChild(block, "alertCDirection"), "alertCDirectionCoded");
  const affected = getXmlChildText(
    getXmlChild(block, "alertCDirection"),
    "alertCAffectedDirection",
  );
  const method = /Method([24])/.exec(ref.type ?? "")?.[1];
  const primaryOffset = offsetOf(findFirst(block, "alertCMethod4PrimaryPointLocation"));
  const secondaryOffset = offsetOf(findFirst(block, "alertCMethod4SecondaryPointLocation"));
  const direction = entryOf(ALERT_C_DIRECTION_BITS, coded);
  return {
    country: ref.country,
    table,
    ...(version ? { version } : {}),
    code: ref.primary,
    ...(ref.secondary !== undefined ? { secondary: ref.secondary } : {}),
    ...(direction !== undefined ? { direction } : {}),
    ...(affected !== undefined && ALERT_C_AFFECTED.has(affected)
      ? { affectedDirection: affected as "aligned" | "opposite" | "both" | "unknown" }
      : {}),
    ...(method !== undefined ? { method: Number(method) as 2 | 4 } : {}),
    ...(primaryOffset !== undefined ? { primaryOffsetM: primaryOffset } : {}),
    ...(secondaryOffset !== undefined ? { secondaryOffsetM: secondaryOffset } : {}),
  };
}

/** Provider external location code (NDW's `externalReferencing`, e.g. RIS-index). */
function externalLocationOf(rec: XmlObject): { system: string; code: string } | undefined {
  const er = getXmlChild(getXmlChild(rec, "locationReference"), "externalReferencing");
  const system = getXmlChildText(er, "externalReferencingSystem");
  const code = getXmlChildText(er, "externalLocationCode");
  return system && code ? { system, code } : undefined;
}

export function externalRefsOf(rec: XmlObject): RoadEvent["externalRefs"] {
  const tmc = tmcOf(rec);
  const external = externalLocationOf(rec);
  if (!tmc && !external) return undefined;
  return { ...(tmc ? { tmc } : {}), ...(external ? { external } : {}) };
}

export interface DatexGeometryStats {
  skippedAlertCOnly: number;
  resolvedFromTmc: number;
  unresolvedReasons: Map<string, number>;
  /**
   * How records we could not place describe their location. A count alone says
   * a publisher is being lost but not what to build; the shape names the
   * referencing scheme we do not yet read.
   */
  unreadableShapes: Map<string, number>;
  /** Table editions publishers named that we do not hold. */
  mismatchVersions: Map<string, number>;
}

export function createGeometryStats(): DatexGeometryStats {
  return {
    skippedAlertCOnly: 0,
    resolvedFromTmc: 0,
    unresolvedReasons: new Map<string, number>(),
    unreadableShapes: new Map<string, number>(),
    mismatchVersions: new Map<string, number>(),
  };
}

export function resolveRecordGeometry(
  rec: XmlObject,
  roads: readonly RoadRef[],
  reproject: Reprojector | null,
  lonFirst: boolean,
  stats: DatexGeometryStats,
): { geometry: Geometry | null; locationTable?: RoadEvent["locationTable"] } {
  let geometry = resolveGeometry(rec, reproject, lonFirst);
  let locationTable: RoadEvent["locationTable"];

  // A record with no coordinates may still say where it is, by Alert-C code.
  // Some publishers encode every record that way and would otherwise
  // contribute nothing at all.
  if (!geometry) {
    const ref = alertCRefOf(rec);
    // The road the record itself names, so a code from another table edition
    // can be checked against it rather than trusted.
    const road = roads[0];
    const resolution =
      ref?.country?.trim() === "8"
        ? resolveVild(ref)
        : ref
          ? resolveAlertC(
              { ...ref, ...(road?.ref || road?.name ? { road: road.ref ?? road.name } : {}) },
              tmcTables(),
            )
          : // Not an Alert-C record at all — it locates itself some other way (or
            // not at all). Counted like any other reason so no dropped record is
            // left in a silent bucket that reads as "nothing to explain".
            ({ ok: false, reason: "no-alertc" } as const);

    if (resolution.ok) {
      geometry = resolution.geometry;
      locationTable =
        "locationTable" in resolution
          ? resolution.locationTable
          : {
              ref: `TMC ${resolution.table.cid}/${resolution.table.tabcd}`,
              version: resolution.table.version,
              // Records placed from another edition are marked, because their codes
              // were vouched for by a road match rather than by the edition itself.
              ...(resolution.viaRoadMatch ? { viaRoadMatch: true } : {}),
              ...(resolution.table.attribution
                ? { attribution: resolution.table.attribution }
                : {}),
              ...(resolution.table.license ? { license: resolution.table.license } : {}),
            };
      stats.resolvedFromTmc++;
    } else {
      stats.unresolvedReasons.set(
        resolution.reason,
        (stats.unresolvedReasons.get(resolution.reason) ?? 0) + 1,
      );
      if (resolution.reason === "no-alertc") {
        const shape = locationShapeOf(rec);
        stats.unreadableShapes.set(shape, (stats.unreadableShapes.get(shape) ?? 0) + 1);
      }
      if (resolution.reason === "version-mismatch" && ref?.version) {
        // Which edition the publisher actually names. Without it, "mismatch"
        // says only that ours is not theirs — not whether theirs is obtainable.
        stats.mismatchVersions.set(ref.version, (stats.mismatchVersions.get(ref.version) ?? 0) + 1);
      }
    }
  }

  return { geometry, ...(locationTable ? { locationTable } : {}) };
}

export function logGeometryStats(sourceId: string, stats: DatexGeometryStats): void {
  if (stats.resolvedFromTmc > 0) {
    coreLog.debug(
      `[datex] ${sourceId}: placed ${stats.resolvedFromTmc} record(s) via TMC location table`,
    );
  }

  if (stats.skippedAlertCOnly > 0) {
    // The reason matters as much as the count: "no table for this country" is a
    // licensing problem, "version-mismatch" means our table is the wrong
    // edition, and "unknown-code" means the publisher referenced something the
    // table does not contain. Collapsing them into one number would hide which.
    const versions = [...stats.mismatchVersions]
      .sort((a, b) => b[1] - a[1])
      .map(([v, n]) => `${v}×${n}`)
      .join(",");
    const reasons = [...stats.unresolvedReasons]
      .sort((a, b) => b[1] - a[1])
      .map(([reason, n]) =>
        reason === "version-mismatch" && versions
          ? `${reason}=${n}(theirs:${versions})`
          : `${reason}=${n}`,
      )
      .join(" ");
    const shapes = [...stats.unreadableShapes]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([shape, n]) => `${shape}×${n}`)
      .join(" ");
    coreLog.debug(
      `[datex] ${sourceId}: skipped ${stats.skippedAlertCOnly} record(s) with no usable geometry` +
        (reasons ? ` (${reasons})` : "") +
        (shapes ? ` [${shapes}]` : ""),
    );
  }
}
