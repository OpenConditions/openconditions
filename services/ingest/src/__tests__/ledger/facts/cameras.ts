import { point, reading, silentOn } from "../select.js";
import type { SlotFacts } from "./index.js";

const image = (value: Record<string, unknown>) => ({
  result: { type: "structured", schema: "camera_image", value },
});
const view = (feature: string, key = "0") => reading(feature, "camera.image", key);
const compass = (value: string) => ({ direction: { basis: "compass", compass: value } });
/** Without an image time of the publisher's own, a reading is as of the fetch. */
const FETCHED = { phenomenonTime: { instant: "2026-10-08T07:00:00Z" } };

export const facts: SlotFacts = {
  "cameras/geojson": [
    {
      // Two records of one site, `1429014_1` and `_2`, both with a camera fault.
      record: "no-vegvesen-cameras:1429014",
      expect: {
        location: { ...point(5.194947, 61.66738), roads: [{ ref: "F614" }] },
        name: [{ lang: "no", text: "Grytadalen" }],
        components: [
          { key: "1429014_1", name: [{ text: "Florø" }] },
          { key: "1429014_2", name: [{ text: "Svelgen" }] },
        ],
      },
    },
    { record: view("1429014", "1429014_1"), expect: image({ status: "offline" }) },
    {
      record: view("3000061", "3000061_1"),
      expect: image({
        status: "online",
        imageUrl: "https://kamera.atlas.vegvesen.no/api/images/3000061_1",
        streamUrl: "https://kamera.vegvesen.no/public/3000061_1/manifest.m3u8",
        streamType: "hls",
      }),
    },
  ],
  "cameras/json": [
    {
      // 157 feet up, at milepost 129.555, its image renewed every two minutes.
      record: "us-ca-caltrans-cameras:7:7",
      expect: {
        location: {
          ...point(-118.16267, 34.01224),
          elevationM: 47.9,
          roads: [{ ref: "I-5", milepostFrom: 129.555 }],
        },
        components: [{ details: compass("N") }],
        details: { refreshSec: 120 },
      },
    },
    // `inService` "false"; "true" does not say that the image is a live one.
    { record: view("7:7"), expect: image({ status: "offline" }) },
    { record: view("7:1"), expect: image({ status: "unknown" }) },
    {
      // `direction` empty.
      record: "us-ca-caltrans-cameras:7:1041",
      expect: { components: [{ details: silentOn("direction") }] },
    },
    {
      record: "us-ca-caltrans-cameras:7:349",
      expect: { details: { refreshSec: 3600 } },
    },
  ],
  "cameras/csv": [
    {
      // Four rows of `cam_group` 914, one of them camera 939 looking south.
      record: "ca-bc-drivebc-cameras:914",
      expect: {
        location: { ...point(-114.916704, 50.021677), roads: [{ ref: "43" }] },
        components: [
          { key: "914", details: compass("N") },
          { key: "937", details: compass("W") },
          { key: "938", details: compass("E") },
          { key: "939", details: compass("S") },
        ],
      },
    },
    {
      record: view("914", "939"),
      expect: {
        ...image({ status: "unknown", imageUrl: "https://www.drivebc.ca/images/939.jpg" }),
        ...FETCHED,
      },
    },
    {
      record: "ca-bc-drivebc-cameras:469",
      expect: { components: [{ details: compass("SW") }] },
    },
  ],
  "cameras/overpass": [
    {
      record: "osm-cameras:node_9569407667",
      expect: {
        location: { ...point(11.384111, 47.264167), elevationM: 610 },
        components: [{ details: { bearingDeg: 250 } }],
      },
    },
    {
      // A direction of "0 - 360" is none, and the address is a page's, not an image's.
      record: "osm-cameras:node_11351370844",
      expect: {
        details: { detailUrl: "https://innsbruck-airport.panomax.com/" },
        components: [{ details: silentOn("bearingDeg", "direction") }],
      },
    },
    {
      record: view("node_11351370844"),
      expect: { result: { value: silentOn("imageUrl", "streamUrl") } },
    },
    {
      // `surveillance:zone` traffic.
      record: "osm-cameras:node_11982041643",
      expect: { type: "traffic", operator: { name: [{ text: "Land Tirol" }] } },
    },
  ],
  "cameras/digitraffic": [
    {
      record: "fi-digitraffic-cameras:C01503",
      expect: {
        type: "weather",
        lifecycle: "operational",
        location: { ...point(23.99616, 60.05374), roads: [{ ref: "51" }] },
        components: [
          { key: "C0150301", details: { direction: { value: "positive" } } },
          { key: "C0150302", details: { direction: { value: "negative" } } },
          { key: "C0150309", details: silentOn("direction") },
        ],
      },
    },
    {
      // `REMOVED_TEMPORARILY`, its last image taken in January.
      record: "fi-digitraffic-cameras:C01539",
      expect: { lifecycle: "temporarily_closed" },
    },
    {
      record: view("C01539", "C0153900"),
      expect: {
        ...image({ status: "offline", imageAt: "2026-01-06T09:54:22Z" }),
        phenomenonTime: { instant: "2026-01-06T09:54:22Z" },
      },
    },
    {
      // Out of collection, its last image ten years old, beside a preset that works.
      record: view("C01632", "C0163201"),
      expect: image({ status: "offline", imageAt: "2016-12-22T09:12:27Z" }),
    },
    {
      record: view("C01632", "C0163202"),
      expect: image({ status: "online", imageAt: "2026-10-08T07:12:34Z" }),
    },
  ],
  "cameras/trafikverket": [
    {
      record: "se-trafikverket-cameras:SE_STA_CAMERA_Orion_386",
      expect: {
        location: point(17.921395, 59.62833),
        components: [{ details: { bearingDeg: 40 } }],
      },
    },
    {
      // 17:24:30 at +02:00. The full size is the one to show.
      record: view("SE_STA_CAMERA_Orion_386"),
      expect: {
        ...image({
          status: "online",
          imageAt: "2026-08-29T15:24:30Z",
          imageUrl:
            "https://api.trafikinfo.trafikverket.se/v2/Images/data/road.infrastructure.camera/TrafficFlowCamera_39626507_fullsize.jpg",
        }),
        phenomenonTime: { instant: "2026-08-29T15:24:30Z" },
      },
    },
    // `Active` false.
    { record: view("SE_STA_CAMERA_Orion_388"), expect: image({ status: "offline" }) },
  ],
  "cameras/ibi511": [
    {
      record: "ca-on-511-cameras:1",
      expect: {
        location: {
          ...point(-78.9580061508579, 42.9142736713825),
          roads: [{ name: [{ text: "QEW" }] }],
        },
        components: [
          { key: "1", name: [{ text: "Toronto Bound" }] },
          { key: "2", name: [{ text: "Looking Down" }] },
          { key: "3", name: [{ text: "Fort Erie Bound" }] },
        ],
      },
    },
    {
      // "Enabled" says that the view is listed, not that it works.
      record: view("782", "1433"),
      expect: { ...image({ status: "unknown" }), ...FETCHED },
    },
  ],
  "cameras/tdx": [
    {
      // `LocationMile` 9K+020.
      record: "tw-tdx-cameras:CCTV-14-0620-009-002",
      expect: {
        location: {
          ...point(121.7321, 25.10529),
          roads: [{ name: [{ text: "台62線" }], kmFrom: 9.02 }],
        },
        components: [{ details: compass("W") }],
      },
    },
    {
      // `RoadDirection` A is no point of the compass.
      record: "tw-tdx-cameras:CCTV-25-0080-080-001",
      expect: { components: [{ details: silentOn("direction") }] },
    },
    {
      record: view("CCTV-T74-E-0.610-M"),
      expect: image({
        streamUrl: "https://cctvc.freeway.gov.tw/abs2mjpg/bmjpg?camera=322",
        streamType: "mjpeg",
      }),
    },
  ],
  "cameras/hk-td": [
    {
      record: "hk-td-cameras:H429F",
      expect: {
        location: point(114.1505, 22.24845),
        name: [
          { lang: "en", text: "Aberdeen Praya Road near Fish Market" },
          { lang: "zh-Hant", text: "香港仔海傍道近魚市場" },
        ],
      },
    },
    {
      // Missing from the Chinese list.
      record: "hk-td-cameras:H210F",
      expect: { name: [{ lang: "en", text: "Aberdeen Tunnel - Wan Chai Side" }] },
    },
  ],
  "cameras/datex2": [
    {
      record: "es-dgt-cameras:176130",
      expect: {
        location: {
          ...point(-3.9403, 42.2624),
          roads: [{ ref: "A-62", kmFrom: 25.3 }],
          // BURGOS
          admin: { country: "ES", subdivision: "ES-BU" },
        },
        components: [
          {
            details: {
              direction: { value: "negative", basis: "road_reference", toward: "BURGOS" },
            },
          },
        ],
      },
    },
    {
      record: "es-dgt-cameras:167979",
      expect: { components: [{ details: { direction: { value: "both" } } }] },
    },
  ],
  "cameras/windy": [
    {
      record: "windy-cameras:1179853135",
      expect: { type: "traffic", location: point(11.4041, 47.2692) },
    },
    {
      record: view("1179853136"),
      expect: image({ status: "offline", imageAt: "2026-09-02T10:00:00Z" }),
    },
    {
      record: view("1179853137"),
      expect: {
        ...image({ status: "online" }),
        phenomenonTime: { instant: "2026-10-08T06:58:00Z" },
      },
    },
  ],
  "cameras/tfl": [
    {
      record: "gb-eng-tfl-cameras:JamCams_00002.00876",
      expect: {
        location: point(-0.0733, 51.61461),
        components: [{ name: [{ text: "East Facing (Home)" }], details: compass("E") }],
      },
    },
    {
      // `available` "false".
      record: view("JamCams_00001.07929"),
      expect: image({
        status: "offline",
        streamUrl: "https://s3-eu-west-1.amazonaws.com/jamcams.tfl.gov.uk/00001.07929.mp4",
        streamType: "mp4",
      }),
    },
  ],
  "cameras/nps": [
    {
      // An address written as `https://www.nps.govhttps://www.nps.gov/…`.
      record: "us-nps-cameras:A1D747E2-D28F-7E9B-791E4F715D376D01",
      expect: {
        location: point(-119.362184, 34.016535),
        images: [
          {
            url: "https://www.nps.gov/common/uploads/cropped_image/FB433FDB-A01F-8F9F-5D030367A1EF247C.jpg",
          },
        ],
      },
    },
    {
      record: view("81B46554-1DD8-B71B-0BF6D4520C2357E9"),
      expect: image({ status: "offline" }),
    },
    {
      // Listed twice, by its own page and by the air quality one.
      record: "us-nps-cameras:C589EEEF-1DD8-B71B-0B0463C308FF64DD",
      expect: {
        details: {
          detailUrl:
            "https://www.nps.gov/media/webcam/view.htm?id=C589EEEF-1DD8-B71B-0B0463C308FF64DD",
        },
      },
    },
  ],
  "cameras/tripcheck": [
    {
      // One device with an image to the south and one to the north.
      record: "us-or-tripcheck-cameras:1101",
      expect: {
        location: {
          ...point(-122.6757, 45.6048),
          linear: { system: "milepost", from: 306.7 },
        },
        components: [
          { name: [{ text: "Looking south toward the Columbia Slough" }] },
          { name: [{ text: "Looking north toward the Columbia River" }] },
        ],
      },
    },
  ],
  "cameras/cars-cctv": [
    {
      // Microdegrees.
      record: "us-ny-511-cameras:90001",
      expect: {
        location: point(-78.766229, 42.940992),
        operator: { name: [{ text: "NYSDOT" }] },
        details: { imageRedistribution: "link_only" },
      },
    },
    {
      record: view("90001"),
      expect: image({
        streamUrl: "https://s51.nysdot.skyvdn.com/rtplive/TEST_001/playlist.m3u8",
        streamType: "hls",
      }),
    },
    {
      // The camera's name stands in place of its route.
      record: "us-ny-511-cameras:90002",
      expect: { location: silentOn("roads") },
    },
  ],
  "cameras/quebec-cameras": [
    {
      record: "ca-qc-mtmd-cameras:3998",
      expect: {
        location: { ...point(-71.35488, 46.78853), roads: [{ ref: "540" }] },
        name: [
          { lang: "fr", text: "Aut. 540 (direction ouest) à la hauteur du boul. Wilfrid-Hamel" },
          { lang: "en", text: "Aut. 540 (westward) at boul. Wilfrid-Hamel" },
        ],
        // The player's address is licensed to be linked, not its pictures.
        details: {
          detailUrl: "https://www.quebec511.info/Carte/Fenetres/FenetreVideo.html?id=3998",
          imageRedistribution: "unknown",
        },
      },
    },
  ],
};
