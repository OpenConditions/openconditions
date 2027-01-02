import type { DirectionRef } from "@openconditions/model";
import { describe, expect, it } from "vitest";
import { parseDatexSituations } from "../datex.js";
import { DATEX_TEST_SOURCE, datexDocument } from "./helpers/datex-records.js";

/**
 * The direction a DATEX record's location states, in both versions. A closure
 * without it is one of both carriageways; a closure with a wrong one leaves
 * open what is closed, so what contradicts itself is unknown.
 */
const point = (bearing = "") =>
  `<:pointByCoordinates>${bearing && `<:bearing>${bearing}</:bearing>`}<:pointCoordinates><:latitude>52.37</:latitude><:longitude>4.89</:longitude></:pointCoordinates></:pointByCoordinates>`;
const line = "<:gmlLineString><:posList>52.37 4.89 52.38 4.90</:posList></:gmlLineString>";
const alertC = (element: "alertCLinear" | "alertCPoint", coded: string, affected?: string) =>
  `<:${element}><:alertCDirection><:alertCDirectionCoded>${coded}</:alertCDirectionCoded>${affected === undefined ? "" : `<:alertCAffectedDirection>${affected}</:alertCAffectedDirection>`}</:alertCDirection></:${element}>`;
const itinerary = (...locations: string[]) =>
  locations
    .map(
      (l, i) =>
        `<:locationContainedInItinerary index="${i}"><:location>${l}</:location></:locationContainedInItinerary>`,
    )
    .join("");

describe.each(["v2", "v3"] as const)("DATEX %s location direction", (version) => {
  const eventAt = (location: string, type = "") => {
    const [element, prefix] =
      version === "v3" ? ["sit:locationReference", "loc:"] : ["groupOfLocations", ""];
    const xml = datexDocument(version, { recordClass: "MaintenanceWorks", noGeometry: true });
    const placed = `<${element}${type && ` xsi:type="${prefix}${type}"`}>${location
      .replaceAll("<:", `<${prefix}`)
      .replaceAll("</:", `</${prefix}`)}</${element}>`;
    const end = version === "v3" ? "</sit:situationRecord>" : "</situationRecord>";
    return parseDatexSituations(xml.replace(end, `${placed}${end}`), DATEX_TEST_SOURCE)[0]!;
  };
  const bearing = (bearingDeg: number): DirectionRef => ({
    value: "unknown",
    basis: "bearing",
    bearingDeg,
  });
  const coded = (value: DirectionRef["value"]): DirectionRef => ({ value, basis: "alert_c" });

  it.each<[string, string, DirectionRef | undefined]>([
    ["a line's Alert-C direction", line + alertC("alertCLinear", "negative"), coded("negative")],
    ["a point's Alert-C direction", point() + alertC("alertCPoint", "positive"), coded("positive")],
    [
      "the opposite of the coded direction, where that is the affected one",
      line + alertC("alertCLinear", "negative", "opposite"),
      coded("positive"),
    ],
    [
      "both ways, where both are affected",
      line + alertC("alertCLinear", "positive", "both"),
      coded("both"),
    ],
    ["a point's bearing", point("76"), bearing(76)],
    [
      "a bearing before an Alert-C direction, which needs its table",
      point("76") + alertC("alertCPoint", "negative"),
      bearing(76),
    ],
    [
      "both ways, whatever way the road runs at the point",
      point("76") +
        alertC(
          "alertCPoint",
          version === "v3" ? "positive" : "both",
          version === "v3" ? "both" : undefined,
        ),
      coded("both"),
    ],
    [
      "the affected direction, where a point's bearing is the other one's",
      point("76") + alertC("alertCPoint", "negative", "opposite"),
      coded("positive"),
    ],
    ["no bearing where it is 0", point("0"), undefined],
    ["a bearing of 360 as the north it is", point("360"), bearing(0)],
    ["nothing outside the circle's degrees", point("-1"), undefined],
    ["nothing beyond the circle's degrees", point("361"), undefined],
    ["no bearing where it is a sign for none", point("999"), undefined],
    [
      "no direction where the affected one is a word nobody knows",
      point("76") + alertC("alertCPoint", "positive", "_extended"),
      coded("unknown"),
    ],
    [
      "both ways where that is all that is stated",
      point("76") + alertC("alertCPoint", "", "both"),
      coded("both"),
    ],
    [
      "the direction the locations of an itinerary agree on",
      itinerary(line, alertC("alertCLinear", "negative"), alertC("alertCLinear", "negative")),
      coded("negative"),
    ],
    [
      "none of the directions an itinerary's locations disagree on",
      itinerary(
        line,
        alertC("alertCLinear", "negative"),
        point("76") + alertC("alertCPoint", "positive"),
      ),
      coded("unknown"),
    ],
    [
      "the bearing of a point grouped with its line",
      `<:locationContainedInGroup>${line}</:locationContainedInGroup><:locationContainedInGroup>${point("76")}</:locationContainedInGroup>`,
      bearing(76),
    ],
    [
      "none of several bearings",
      itinerary(point("76"), point("80")),
      { value: "unknown", basis: "bearing" },
    ],
    ["nothing where nothing is stated", line, undefined],
  ])("reads %s", (_what, location, expected) => {
    expect(eventAt(location).directionRef).toEqual(expected);
  });

  const tpeg = (members: string) =>
    `<:tpegLinearLocation><:tpegDirection>eastBound</:tpegDirection><:to><:pointCoordinates><:latitude>52.4</:latitude><:longitude>4.9</:longitude></:pointCoordinates></:to><:from><:pointCoordinates><:latitude>52.3</:latitude><:longitude>4.8</:longitude></:pointCoordinates></:from>${members}</:tpegLinearLocation>`;

  it("draws a TPEG line from its start to its end, though the schema lists the end first", () => {
    expect(eventAt(tpeg(""), "SingleRoadLinearLocation").geometry).toEqual({
      type: "LineString",
      coordinates: [
        [4.8, 52.3],
        [4.9, 52.4],
      ],
    });
  });

  it("reads the direction along the road, and none of TPEG's compass directions", () => {
    const along = (value: string) =>
      eventAt(
        tpeg(
          `<:_tpegLinearLocationExtension><:extendedTpegLinearLocation><:tpegDirectionRoad>${value}</:tpegDirectionRoad></:extendedTpegLinearLocation></:_tpegLinearLocationExtension>`,
        ),
        "SingleRoadLinearLocation",
      ).directionRef;
    expect(along("negative")).toEqual({ value: "negative", basis: "road_reference" });
    expect(along("both")).toEqual({ value: "both", basis: "road_reference" });
    expect(along("unknown")).toBeUndefined();
  });

  it("reads no direction along the road where a part of the itinerary states none", () => {
    const along = (value: string) =>
      tpeg(
        `<:_tpegLinearLocationExtension><:extendedTpegLinearLocation><:tpegDirectionRoad>${value}</:tpegDirectionRoad></:extendedTpegLinearLocation></:_tpegLinearLocationExtension>`,
      );
    expect(eventAt(itinerary(along("positive"), along("unknown"))).directionRef).toEqual({
      value: "unknown",
      basis: "road_reference",
    });
  });
});
