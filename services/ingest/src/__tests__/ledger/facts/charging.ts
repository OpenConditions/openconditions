import { expect } from "vitest";
import { category, point, reading, silentOn } from "../select.js";
import type { SlotFacts } from "./index.js";

type Stated = Record<string, unknown>;
interface Component {
  key: string;
  kind: string;
}

const partial = (value: Stated) => expect.objectContaining(value);

/** The components of a site, of which these are some: each a key and what its details say. */
const having = (...components: [key: string, details: unknown, rest?: Stated][]) =>
  expect.arrayContaining(
    components.map(([key, details, rest]) => partial({ key, details, ...rest })),
  );

/** The components of a site, whose charge points are these and no other. */
const onlyEvses = (...keys: string[]) =>
  expect.toSatisfy(
    (components: Component[]) =>
      JSON.stringify(components.filter((c) => c.kind === "evse").map((c) => c.key)) ===
      JSON.stringify(keys),
    `has the charge points ${keys.join(", ")}`,
  );

const plug = (standard: string, maxPowerKw?: number, rest?: Stated) =>
  partial({ standard, ...(maxPowerKw === undefined ? {} : { maxPowerKw }), ...rest });
const unpowered = (standard: string) =>
  expect.toSatisfy(
    (details: Stated) => details["standard"] === standard && !("maxPowerKw" in details),
    `is ${standard} of unstated power`,
  );

const status = (feature: string, evse: string) => reading(feature, "charging.evse_status", evse);
const plugStatus = (feature: string, connector: string) =>
  reading(feature, "charging.connector_status", connector);
const state = (value: string, instant: string) => ({
  result: category(value),
  phenomenonTime: { instant },
});
const price = (type: string, amount: string, unit?: string) => ({
  type,
  price: { amount },
  ...(unit === undefined ? {} : { unit }),
});

export const facts: SlotFacts = {
  "charging/geojson": [
    {
      record: "au-vic-deeca-charging:104 Hogan Street, TATURA VIC 3614",
      expect: {
        location: point(145.226061, -36.44026),
        components: having(["1/1", plug("IEC_62196_T2_COMBO", 25)], ["1/2", plug("CHADEMO", 25)]),
      },
    },
    {
      // To be completed in November 2026.
      record: "au-vic-deeca-charging:30 Howitt Avenue, Eastwood, VIC 3875",
      expect: {
        lifecycle: "planned",
        components: having(
          ["1", partial({ quantity: 2 })],
          ["1/1", plug("IEC_62196_T2_COMBO", 60)],
        ),
      },
    },
    {
      // The row names no plug.
      record: "au-vic-deeca-charging:1 McMillan St, Anglesea VIC 3230",
      expect: { lifecycle: "operational", components: having(["1/1", plug("UNKNOWN", 50)]) },
    },
  ],
  "charging/json": [{ record: "xx-ledger-charging:a", expect: { location: point(8.54, 47.37) } }],
  "charging/csv": [
    {
      // In metres of the Belgian Lambert grid.
      record: "be-wal-spw-charging:89b3a26e-f841-11ee-b689-42010aa400b8",
      expect: {
        location: {
          geometry: {
            coordinates: [expect.closeTo(4.85869, 4), expect.closeTo(50.46965, 4)],
          },
        },
        access: { audience: "restricted" },
        components: having(
          ["67409491/1", plug("UNKNOWN", 22)],
          ["67409492/1", plug("UNKNOWN", 22)],
        ),
      },
    },
    {
      record: "be-wal-spw-charging:fcd0395c-c45b-11ee-b0ae-42010aa40fc0",
      expect: {
        components: having(["65408922", partial({ parkingRestrictions: ["customers"] })]),
      },
    },
    {
      // No operator is written.
      record: "be-wal-spw-charging:f9ac76b8-4f3c-11e8-a7df-42010a840002",
      expect: { operator: null, details: { parkingType: "parking_garage" } },
    },
  ],
  "charging/ocpi": [
    {
      // OCPI writes the country in three letters.
      record: "de-bw-mobidata-charging:308744",
      expect: {
        location: { ...point(9.611829, 48.718544), address: { country: "DE" } },
        openingHours: { twentyFourSeven: true, timezone: "Europe/Berlin" },
        components: having([
          "262347500/263132792",
          plug("IEC_62196_T2_COMBO", 150, { maxVoltage: 1000, maxAmperage: 150 }),
        ]),
        provenance: { upstream: [{ license: "CC-BY-4.0" }] },
      },
    },
    { record: status("308744", "262347502"), expect: state("available", "2026-10-05T20:41:45Z") },
    {
      // Before 19 % VAT; the time costs after two hours.
      record: "de-bw-mobidata-charging:308745:138587",
      expect: {
        currency: "EUR",
        priceIncludesVat: false,
        elements: [
          { components: [{ ...price("energy", "0.588235", "kW.h"), vatPct: 19 }] },
          {
            components: [price("time", "0.10084", "h")],
            restrictions: { minDuration: { value: 7200, unit: "s" } },
          },
        ],
      },
    },
    {
      // From the national register, whose charge points have the status STATIC.
      record: "de-bw-mobidata-charging:72555",
      expect: {
        externalIds: [{}, { scheme: "bnetza", id: "1002913" }],
        components: having(["259994189/260768225", plug("IEC_62196_T2", 11)]),
      },
    },
  ],
  "charging/oicp": [
    {
      // The house number of "Gennersbrunnerstraße 64" is written "n/a".
      record: "xx-ledger-charging:47.71708,8.66272",
      expect: {
        location: {
          ...point(8.662719, 47.717083),
          address: { street: "Gennersbrunnerstraße 64", country: "CH" },
        },
        components: having(["CHFASE410051/1", plug("IEC_62196_T2_COMBO", 400)]),
      },
    },
    {
      record: "xx-ledger-charging:46.23432,6.05560",
      expect: {
        components: onlyEvses(
          "CH*CCI*E22075",
          "CH*CCI*E22076",
          "CH*CCI*E22077",
          "CH*CCI*E22078",
          "CH*CCI*E22079",
        ),
      },
    },
    ...(
      [
        ["47.17457,7.59747", "CH*CCI*E20277", "occupied"],
        ["46.79896,7.15266", "CH*CCI*E22459", "out_of_order"],
        ["46.23432,6.05560", "CH*CCI*E22078", "unknown"],
        ["46.92916,7.48926", "CH*CCI*E22896", "available"],
      ] as const
    ).map(([site, evse, value]) => ({
      record: status(site, evse),
      expect: { result: category(value) },
    })),
  ],
  "charging/datex2": [
    {
      record: "pt-mobie-charging:EZC-AMD-00051",
      expect: {
        location: point(-9.226767, 38.78791),
        components: having([
          "PT*EZC*E*AMD*00051*1/1",
          plug("IEC_62196_T2", 11, { powerType: "AC_3_PHASE", maxAmperage: 16 }),
        ]),
      },
    },
    {
      record: status("EZC-AMD-00051", "PT*EZC*E*AMD*00051*1"),
      expect: state("out_of_order", "2026-12-30T14:55:03.976Z"),
    },
    {
      // Two sites of one operator at one place.
      record: "pt-mobie-charging:SGM-GMR-00021",
      expect: {
        externalIds: [{ id: "SGM-GMR-00021" }, { id: "SGM-GMR-00022" }],
        openingHours: { twentyFourSeven: true },
        components: onlyEvses(
          "PT*SGM*E*GMR*00021*01",
          "PT*SGM*E*GMR*00021*02",
          "PT*SGM*E*GMR*00021*03",
          "PT*SGM*E*GMR*00022*01",
          "PT*SGM*E*GMR*00022*02",
          "PT*SGM*E*GMR*00022*03",
        ),
      },
    },
    {
      // Cars and vans of at most 3.5 t and 2.1 m, beside a café.
      record: "pt-mobie-charging:CNT-0207PL0001",
      expect: {
        amenities: ["cafe", "food_shopping", "toilets", "parking"],
        components: having([
          "bay:1",
          partial({
            vehicleTypes: ["personal_vehicle", "van"],
            maxVehicleWeight: { value: 3500, unit: "kg" },
            maxVehicleHeight: { value: 2.1, unit: "m" },
          }),
        ]),
      },
    },
    {
      record: status("SGM-GMR-00021", "PT*SGM*E*GMR*00022*01"),
      expect: state("charging", "2026-12-30T14:55:03.976Z"),
    },
  ],
  "charging/digitraffic": [
    {
      record: "fi-digitraffic-charging:FI*LDL*9689a0c8-6a9a-11ed-a7c2-42010aa40fc0",
      expect: {
        name: [{ text: "Lidl Espoo - Nöykkiö" }],
        openingHours: {
          osm: "Mo-Su 06:45-22:15",
          chargingWhenClosed: true,
          timezone: "Europe/Helsinki",
        },
      },
    },
    {
      record: status("FI*LDL*9689a0c8-6a9a-11ed-a7c2-42010aa40fc0", "FI*LDL*E00000027"),
      expect: state("inoperative", "2026-10-05T19:15:04Z"),
    },
    {
      // Free for five minutes, then 0.50 a minute, and energy at any time.
      record:
        "fi-digitraffic-charging:FI*TSL*1d7c95f5-5924-461e-9d99-ae5396eab63c:e81d652e-a5c7-439c-b0ff-e12fb621e0ce",
      expect: {
        elements: [
          {
            components: [price("congestion_time", "0", "h")],
            restrictions: { maxDuration: { value: 300, unit: "s" } },
          },
          { components: [price("congestion_time", "30", "h")] },
          { components: [price("energy", "0.31", "kW.h")] },
        ],
      },
    },
    {
      record: "fi-digitraffic-charging:FI*WTY*347",
      expect: {
        location: { address: { postalCode: "01360" } },
        // Its tariff is a FLAT of 0 whose text names the price.
        details: { tariffText: [{ lang: "fi", text: "Price: 0.23 EUR + spot" }] },
      },
    },
  ],
  "charging/tii-dxp": [
    {
      // Two operators number a charge point 1703.
      record: status("IE*ESB*3c502a3a-6802-11e9-b724-42010a840003", "1703"),
      expect: state("charging", "2026-12-28T10:16:10Z"),
    },
    {
      record: status("IE*EPO*a8d9adf4-f6a3-11ee-87b4-42010aa40043", "1703"),
      expect: state("available", "2026-12-27T19:02:36Z"),
    },
    {
      // No power is written, 400 V and 125 A are.
      record: "ie-tii-charging:IE*EGO*22c7228a-a29e-11ef-b8b0-42010aa400b8",
      expect: {
        components: having([
          "14175224/1",
          plug("IEC_62196_T2_COMBO", 50, { maxVoltage: 400, maxAmperage: 125 }),
        ]),
      },
    },
    {
      record:
        "ie-tii-charging:IE*EGO*22c7228a-a29e-11ef-b8b0-42010aa400b8:a3f11e7260680fcbe50b07fc9e3dc003",
      expect: {
        currency: "EUR",
        elements: [
          {
            components: [price("time", "0", "h")],
            restrictions: { minDuration: { value: 5400, unit: "s" } },
          },
          {
            components: [price("time", "28.8", "h")],
            restrictions: { minDuration: { value: 2700, unit: "s" } },
          },
          { components: [price("flat", "1.32"), price("energy", "0.68", "kW.h")] },
        ],
      },
    },
  ],
  "charging/ich-tanke-strom": [
    {
      // The live list says blocked.
      record: status("CH*IOY*249", "CH*IOY*E213606"),
      expect: state("blocked", "2026-12-29T10:37:42Z"),
    },
    {
      // Charging in the location list, available in the newer live one.
      record: status("CH*IOY*249", "CH*IOY*E213603"),
      expect: state("available", "2026-12-29T10:37:02Z"),
    },
    {
      // Its other charge point is REMOVED.
      record: "ch-bfe-charging:CH*SIN*8bf0f256-e9d4-475a-a646-b1f8c5fd6c50",
      expect: {
        location: point(8.296835, 47.0577005),
        components: onlyEvses("e9e7edd6-ccfe-4797-a589-d597f311ce31"),
      },
    },
    {
      // `tax_included` is N/A.
      record: "ch-bfe-charging:CH*SHE*430:d16718004e374efa3d0e2416ece33f53",
      expect: { priceIncludesVat: null },
    },
    {
      record: "ch-bfe-charging:CH*IOY*249:CH%2AONHW%2AHPC%2AADHOC%2A002",
      expect: {
        currency: "CHF",
        tariffType: "ad_hoc",
        priceIncludesVat: false,
        elements: [
          { components: [{ ...price("energy", "0.8028", "kW.h"), vatPct: 8.1 }] },
          {
            components: [price("time", "5.16", "h")],
            restrictions: {
              startTime: "06:00",
              endTime: "22:00",
              minDuration: { value: 3600, unit: "s" },
              maxDuration: { value: 33600, unit: "s" },
            },
          },
        ],
      },
    },
  ],
  "charging/myfah": [
    {
      // 157410 and 157411, listed here too, are newer at another location.
      record: "gr-myfah-charging:GR*WAV*GR-WAV-S26182",
      expect: {
        location: { address: { street: "Τήνου 7" } },
        components: onlyEvses("63728", "63729"),
      },
    },
    {
      record: status("GR*WAV*GR-WAV-S65236", "157410"),
      expect: state("available", "2026-12-30T10:07:56Z"),
    },
    {
      record: "gr-myfah-charging:GR*WAV*GR-WAV-S65236:9235bac3ee11fbea",
      expect: {
        priceIncludesVat: false,
        elements: [{ components: [{ ...price("energy", "0.57", "kW.h"), vatPct: 6 }] }],
      },
    },
    {
      // Nothing is written of its tax.
      record: "gr-myfah-charging:GR*EVZ*GR-EVZ-S0000207:4ae1bcc7c1a1cdc6",
      expect: { priceIncludesVat: null, tariffType: null },
    },
  ],
  "charging/eipa": [
    {
      record: status("2", "PL*2DT*E9FX7M3CL"),
      expect: state("available", "2026-07-29T03:38:58Z"),
    },
    {
      record: status("3", "PL*V1J*EUEXG3Z5O"),
      expect: state("inoperative", "2026-07-29T02:59:00Z"),
    },
    {
      record: "pl-eipa-charging:3",
      expect: {
        location: point(16.605, 51.171),
        components: having([
          "PL*V1J*EUEXG3Z5O/1.2",
          plug("CHADEMO", 50, { chargingModes: ["mode4"] }),
        ]),
      },
    },
    {
      // The price per minute stands only in the text.
      record: "pl-eipa-charging:2:adhoc-e2.54-329b514f",
      expect: {
        currency: "PLN",
        elements: [{ components: [price("energy", "2.54", "kW.h")] }],
        altText: [{ lang: "pl", text: "Promocja, 10 min ładowania za darmo; 1,63 zł/min" }],
      },
    },
  ],
  "charging/bnetza": [
    {
      // "1. Ladepunkt" has a cable of 11 kW and a socket of 22 kW.
      record: "de-bnetza-charging:1142486",
      expect: {
        location: point(9.003098, 48.717281),
        openingHours: { twentyFourSeven: true },
        components: having(
          ["DEQRMEMJPPC11/1", plug("IEC_62196_T2", 11, { format: "cable" })],
          ["DEQRMEMJPPC11/2", plug("IEC_62196_T2", 22, { format: "socket" })],
        ),
      },
    },
    {
      // "In Wartung".
      record: "de-bnetza-charging:1084823",
      expect: { lifecycle: "temporarily_closed", location: { address: { street: "Steigäcker" } } },
    },
    {
      record: "de-bnetza-charging:1150139",
      expect: {
        name: [{ text: "Aral Pulse" }],
        operator: { name: [{ text: "BP Europa SE" }] },
        components: having(
          ["1150139-1/1", plug("MCS", 1000)],
          ["1150139-1/2", plug("IEC_62196_T2_COMBO", 600)],
        ),
      },
    },
    {
      // Its EVSE id is written "1 Ladepunkt mit 11 kW".
      record: "de-bnetza-charging:1148160",
      expect: {
        access: { authentication: ["plug_and_charge"] },
        components: [
          { key: "1148160-1", details: silentOn("evseId") },
          { details: { maxPowerKw: 11 } },
        ],
      },
    },
    {
      // "Nur für Kunden/Besucher"; "AC CEE 5-polig" does not give its current.
      record: "de-bnetza-charging:1137340",
      expect: {
        access: { audience: "customers" },
        components: having(["1137340-1/1", plug("UNKNOWN", 22, { powerType: "AC_3_PHASE" })]),
      },
    },
  ],
  "charging/geofa": [
    {
      // `planstatus_kode` 2, two charge points without an id.
      record: "dk-geofa-charging:128529e8-adf0-11ed-a6e3-06206ad47459",
      expect: {
        lifecycle: "planned",
        location: { address: { street: "Thorsøvej", houseNumber: "13", postalCode: "8882" } },
        extras: { antal_ladepunkter: 2 },
      },
    },
    {
      record: "dk-geofa-charging:b1fecec0-25e4-11f0-85b3-5d435bcccc88",
      expect: {
        lifecycle: "operational",
        operator: { name: [{ text: "Norlys" }] },
        components: [{ key: "DK*NOR*E3487712" }, { details: { standard: "IEC_62196_T2" } }],
      },
    },
    {
      // "CCS" does not say which.
      record: "dk-geofa-charging:d3972526-25dc-11f0-bf55-7549f864335b",
      expect: {
        location: point(9.173143000003146, 56.12166400113774),
        components: [{ key: "DK*NOR*E4370133", kind: "evse" }],
      },
    },
  ],
  "charging/irve": [
    {
      record: "fr-irve-charging:FRBFCPVDIUF",
      expect: {
        location: {
          ...point(4.33545, 47.49023),
          admin: { geocodes: [{ scheme: "insee", code: "21603" }] },
        },
        operator: { phone: "+33-9-72-76-22-10" },
        // Its `contact_amenageur` is a person's address.
        owner: silentOn("email"),
      },
    },
    {
      record: status("FRBFCPVDIUF", "FRBFCEVDIUF1"),
      expect: state("out_of_order", "2026-10-05T16:55:37.034Z"),
    },
    {
      record: status("FRBFCPVDIUF", "FRBFCEVDIUF2"),
      expect: state("occupied", "2026-10-06T02:01:51.861Z"),
    },
    {
      record: "fr-irve-charging:FRBFCPVDIUF:FR%2ABFC%2A46d965e1-aee3-5562-8971-4c5f515c3c13",
      expect: {
        priceIncludesVat: false,
        maxPrice: { amount: "28.3334", currency: "EUR" },
        elements: [
          {
            components: [
              { ...price("parking_time", "0.25", "h"), vatPct: 20 },
              price("flat", "1.25"),
              price("energy", "0.33334", "kW.h"),
              price("time", "0.25", "h"),
            ],
          },
        ],
      },
    },
    {
      // "Mo-Su 08:00-08:00" may be all day or none of it.
      record: "fr-irve-charging:FR073PCAMAIEUFR",
      expect: { openingHours: null },
    },
    {
      // Its station id is "Non concerné".
      record: "fr-irve-charging:44.72637,4.59740",
      expect: {
        name: [{ text: "Intermarché Privas" }],
        components: having(["FRGFXED2240A001A01/combo_ccs", plug("IEC_62196_T2_COMBO", 90)]),
      },
    },
  ],
  "charging/afdc": [
    {
      // Eight ports of level 2, whose power is null.
      record: "us-afdc-charging:1523",
      expect: {
        location: point(-118.271387, 34.040539),
        details: {
          parkingType: "parking_garage",
          tariffText: [{ text: "Free" }],
          openingHoursText: [{ text: "5:30am-9pm; pay lot" }],
        },
        components: having(["unit-8/J1772", unpowered("IEC_62196_T1")]),
      },
    },
    {
      // "customer use only"
      record: "us-afdc-charging:6405",
      expect: { access: { audience: "customers" }, components: onlyEvses("unit-1", "unit-2") },
    },
  ],
  "charging/nobil": [
    {
      // "230V 1-phase max 16A", "Mode 1"; the position is written latitude first.
      record: "no-nobil-charging:NOR_00041",
      expect: {
        location: { ...point(10.49982, 59.87447), address: { postalCode: "1396" } },
        openingHours: { twentyFourSeven: true },
        components: having([
          "1/1",
          plug("DOMESTIC_F", 3.6, {
            powerType: "AC_1_PHASE",
            maxVoltage: 230,
            maxAmperage: 16,
            chargingModes: ["mode1"],
          }),
        ]),
      },
    },
    {
      // "Type 2 + Schuko" at 22 kW, which no Schuko socket gives.
      record: "no-nobil-charging:NOR_09001",
      expect: {
        location: { address: { postalCode: "0155" } },
        access: { audience: "customers" },
        components: having(
          ["2/1", plug("IEC_62196_T2", 22)],
          ["2/2", unpowered("DOMESTIC_F")],
          ["NO*EKS*E9001*1/1", plug("IEC_62196_T2_COMBO", 50, { powerType: "DC" })],
        ),
      },
    },
  ],
  "charging/circuit-electrique": [
    {
      // Two entries of the list, two metres apart.
      record: "ca-circuitelectrique-charging:BRCC - Dixville - Piscine municipale, J0B1P0",
      expect: {
        location: {
          ...point(-71.770079, 45.067193),
          address: { street: "Chemin Parker", houseNumber: "262", postalCode: "J0B 1P0" },
        },
        components: having(
          ["CECH-00281/1", plug("UNKNOWN", 180, { current: "dc" })],
          ["CEA-13160/1", plug("UNKNOWN", 6.2, { current: "ac" })],
        ),
        // "par palier (à partir de)" gives no unit, so it is no price.
        details: { tariffText: [{ text: "Recharge rapide, par palier (à partir de) : 19,22 $" }] },
      },
    },
    {
      // "1.1", "par heure".
      record:
        "ca-circuitelectrique-charging:10001 | BSR | ANJ | 7070 Jean-Talon, H1M3T4:TIME%3A1.1",
      expect: { currency: "CAD", elements: [{ components: [price("time", "1.1", "h")] }] },
    },
    {
      // "2.5", "par session".
      record: "ca-circuitelectrique-charging:Collège de Valleyfield, J6T1X6:FLAT%3A2.5",
      expect: { currency: "CAD", elements: [{ components: [price("flat", "2.5")] }] },
    },
  ],
  "charging/dimenc": [
    {
      // 20 kW are those of the Type 2 and CCS plugs; "24/24" does not give the days.
      record: "nc-dimenc-charging:NC-98800-2022-5-S",
      expect: {
        location: point(166.443841811722, -22.2829161468197),
        details: { openingHoursText: [{ text: "24/24" }] },
        components: having(
          ["NC-98800-2022-5-S-PC1/E", unpowered("DOMESTIC_E")],
          ["NC-98800-2022-5-S-PC1/T2", plug("IEC_62196_T2", 20)],
          ["NC-98800-2022-5-S-PC1/Combo2", plug("IEC_62196_T2_COMBO", 20)],
        ),
      },
    },
    {
      // "24/24,7/7jours"
      record: "nc-dimenc-charging:NC-98880-2026-56-S",
      expect: { openingHours: { twentyFourSeven: true, timezone: "Pacific/Noumea" } },
    },
    {
      // Three declarations of Cegelec within two metres.
      record: "nc-dimenc-charging:NC-98800-2026-57-S",
      expect: {
        externalIds: [
          { id: "NC-98800-2026-57-S" },
          { id: "NC-98800-2026-58-S" },
          { id: "NC-98800-2026-59-S" },
        ],
        components: onlyEvses(
          "NC-98800-2026-57-S-PC1",
          "NC-98800-2026-58-S-PC1",
          "NC-98800-2026-59-S-PC1",
        ),
      },
    },
  ],
  "charging/cynap": [
    {
      // 300 kW on a DC point are not its Type 2 plug's.
      record: "cy-cynap-charging:Petrolina GSZ Station (150kW)",
      expect: {
        location: point(33.601899147034, 34.92514226471998),
        components: [
          { kind: "evse" },
          { details: unpowered("IEC_62196_T2") },
          { details: plug("IEC_62196_T2_COMBO", 300) },
        ],
      },
    },
    {
      // Two connectors of 22 kW, of one type listed once.
      record: "cy-cynap-charging:CY*EVP*ELCA0003",
      expect: {
        components: having(
          ["CY*EVP*ELCA0003/1", plug("IEC_62196_T2", 22)],
          ["CY*EVP*ELCA0003/2", plug("IEC_62196_T2", 22)],
        ),
      },
    },
    {
      // "unavailable", and its e-mail address is a person's.
      record: "cy-cynap-charging:OneTower 2301 (22kW)",
      expect: { lifecycle: "temporarily_closed", operator: silentOn("email") },
    },
    {
      record: "cy-cynap-charging:CY*EVP*ENIC0007",
      expect: {
        openingHours: { osm: "Mo-Sa 08:00-20:00; Su 10:00-19:00", timezone: "Asia/Nicosia" },
      },
    },
  ],
  "charging/chargy": [
    {
      record: "lu-chargy-charging:439572",
      expect: {
        location: point(5.972754, 49.634833),
        components: having(
          ["439572/490831", plug("UNKNOWN", 350)],
          ["439628/491293", plug("UNKNOWN", 400)],
        ),
      },
    },
    { record: plugStatus("10644", "10644/59985"), expect: { result: category("charging") } },
    // OFFLINE: the device says nothing of its plugs.
    { record: plugStatus("842", "842/50104"), expect: { result: category("unknown") } },
    { record: plugStatus("439572", "439572/490831"), expect: { result: category("inoperative") } },
    // PREPARING: in use, but no energy flows.
    { record: plugStatus("439504", "439505/490626"), expect: { result: category("occupied") } },
    { record: plugStatus("440023", "440274/492057"), expect: { result: category("out_of_order") } },
  ],
  "charging/evroam": [
    {
      // Nine and four and one.
      record: "nz-nzta-charging:-36.9649,174.9126,ormiston-town-centre",
      expect: {
        access: { payment: ["free"] },
        components: having(
          ["1", partial({ quantity: 9 })],
          ["1/1", plug("IEC_62196_T2", 32, { format: "socket" })],
          ["2", partial({ quantity: 4 })],
          ["2/1", plug("IEC_62196_T1", 32, { format: "cable" })],
          ["3/1", plug("IEC_62196_T2", 25)],
        ),
      },
    },
    {
      // Two CCS and two CHAdeMO plugs at four car parks: two charge points, or four.
      record: "nz-nzta-charging:-36.9536,174.7903,bp-charge-mangere",
      expect: {
        components: [
          { key: "1", details: silentOn("quantity") },
          { details: plug("IEC_62196_T2_COMBO", 75) },
          { key: "2", details: silentOn("quantity") },
          { details: plug("CHADEMO", 75) },
        ],
      },
    },
    {
      // One car park beside a CHAdeMO and a CCS plug: one unit with both.
      record: "nz-nzta-charging:-37.1447,174.8881,paeratea",
      expect: {
        components: [
          { kind: "evse" },
          { details: plug("CHADEMO", 50) },
          { details: plug("IEC_62196_T1_COMBO", 50) },
        ],
      },
    },
    {
      // Both plugs inoperative.
      record: "nz-nzta-charging:-35.2106,173.9193,waipapa",
      expect: { lifecycle: "temporarily_closed" },
    },
    {
      // One plug unknown, one inoperative.
      record: "nz-nzta-charging:-41.2971,174.7656,epuni-st",
      expect: {
        lifecycle: "unknown",
        components: having(["2", partial({ kind: "evse" }), { lifecycle: "temporarily_closed" }]),
      },
    },
  ],
  "charging/keco": [
    {
      // Type 03 is CHAdeMO and three-phase AC; 50 kW are the DC plug's.
      record: "kr-keco-charging:28260005",
      expect: {
        name: [{ lang: "ko", text: "기후대기관" }],
        location: point(126.641973, 37.56962),
        openingHours: { twentyFourSeven: true },
        components: having(
          ["02/CHADEMO", plug("CHADEMO", 50)],
          ["02/IEC_62196_T2", unpowered("IEC_62196_T2")],
        ),
      },
    },
    {
      // 11:55 in Seoul.
      record: status("28260005", "02"),
      expect: state("available", "2026-10-06T02:55:00Z"),
    },
  ],
  "charging/lta": [
    {
      record: "sg-lta-charging:654321654321,EVCO B:h-3",
      expect: { currency: "SGD", elements: [{ components: [price("time", "3", "h")] }] },
    },
    {
      record: "sg-lta-charging:654321654321,EVCO B:kWh-0.65",
      expect: { elements: [{ components: [price("energy", "0.65", "kW.h")] }] },
    },
    // 0, 1 and 100.
    ...(
      [
        ["R654321B-001", "occupied"],
        ["R654321B-002", "available"],
        ["R654321C-001", "unknown"],
      ] as const
    ).map(([evse, value]) => ({
      record: status("654321654321,EVCO B", evse),
      expect: { result: category(value) },
    })),
  ],
  "charging/tdx": [
    {
      // 07:03:03 in Taipei.
      record: plugStatus("TPE0201U03", "90807408-PCP03576/90807408-CCP03576"),
      expect: state("occupied", "2026-10-05T23:03:03Z"),
    },
    {
      record: "tw-tdx-charging:33029464-STP6360001",
      expect: {
        name: [{ text: "中山國中站" }],
        location: point(121.54553, 25.06043),
        components: having(
          ["type-5", partial({ quantity: 6 })],
          ["type-5/1", plug("IEC_62196_T1", undefined, { current: "ac" })],
        ),
      },
    },
    {
      // 13.5 from four to ten in the evening, 6.5 otherwise, for each kWh.
      record: "tw-tdx-charging:TPE0514:rate-8d2273b6",
      expect: {
        currency: "TWD",
        elements: [
          { components: [price("energy", "6.5", "kW.h")] },
          { components: [price("energy", "6.5", "kW.h")] },
          {
            components: [price("energy", "13.5", "kW.h")],
            restrictions: { startTime: "16:00", endTime: "22:00" },
          },
          { components: [price("energy", "6.5", "kW.h")], restrictions: { startTime: "22:00" } },
        ],
      },
    },
  ],
  "charging/ocm": [
    {
      // "Planned For Future Date"
      record: "ocm-charging:311421",
      expect: {
        lifecycle: "planned",
        location: point(-6.243756712789832, 53.320236257855726),
        components: having(
          ["600084", partial({ quantity: 4 })],
          ["600084/1", plug("IEC_62196_T2_COMBO", 300)],
          ["600085", partial({ quantity: 2 })],
          ["600085/1", plug("CHADEMO", 100)],
        ),
      },
    },
    {
      record: "ocm-charging:77677",
      expect: {
        components: having([
          "112213/1",
          plug("IEC_62196_T2", 43, { format: "cable", maxVoltage: 400, maxAmperage: 63 }),
        ]),
        details: { tariffText: [{ text: "0,20€/min" }] },
      },
    },
    {
      // "Licensed under Creative Commons Attribution 4.0 International (CC BY 4.0)"
      record: "ocm-charging:8538",
      expect: {
        provenance: {
          upstream: [{ publisher: "Open Charge Map Contributors", license: "CC-BY-4.0" }],
        },
      },
    },
  ],
  "charging/pun": [
    {
      // 43000 W on the third charge point of a post.
      record: "it-agid-pun-charging:IT*ENX*E21XM32T7KK3AR00003*3",
      expect: {
        location: { ...point(8.946944, 39.291944), address: { postalCode: "09068" } },
        components: [{ kind: "evse" }, { details: plug("IEC_62196_T2", 43, { current: "ac" }) }],
      },
    },
    {
      // A day's snapshot is no live state.
      record: "it-agid-pun-charging:IT*ENX*E20XP22T3KK1AL00286*1",
      expect: {
        lifecycle: "unknown",
        components: [{}, { details: plug("IEC_62196_T2", 12.5) }],
        extras: { pun: { status: "OUTOFORDER", snapshotDate: "2026-11-06" } },
      },
    },
  ],
  "charging/overpass": [
    {
      // `socket:tesla_supercharger_ccs` and `socket:type2_combo` are the same eleven plugs.
      record: "osm-charging:way/1225082333",
      expect: {
        location: point(8.4285795, 48.9990704),
        components: [
          { key: "type2_combo", details: { quantity: 11 } },
          { details: plug("IEC_62196_T2_COMBO", 250) },
        ],
      },
    },
    {
      // Two EVSE ids beside two Schuko and two Type 2 sockets: the site's, as OSM's claim.
      record: "osm-charging:node/3194635651",
      expect: {
        externalIds: [
          { scheme: "osm:node", id: "3194635651" },
          { scheme: "emi3:evse", id: "DEEBWE9048941", authority: "osm" },
          { scheme: "emi3:evse", id: "DEEBWE9048942", authority: "osm" },
        ],
        components: having(
          ["schuko", silentOn("evseId")],
          ["schuko/1", plug("DOMESTIC_F", 4.6)],
          ["type2", silentOn("evseId")],
        ),
      },
    },
    {
      // "150kW;300kW" over twelve plugs; none of Type 2 or CHAdeMO.
      record: "osm-charging:way/1225078992",
      expect: {
        components: [{ details: { quantity: 12 } }, { details: plug("IEC_62196_T2_COMBO", 300) }],
      },
    },
    {
      record: "osm-charging:node/10237871211",
      expect: { openingHours: { osm: "Mo-Sa 00:00-06:00,18:00-24:00;PH off" } },
    },
    {
      record: "osm-charging:node/8715570050",
      expect: {
        access: { audience: "customers", authentication: ["none"] },
        components: having(
          ["type2/1", plug("IEC_62196_T2", undefined, { maxVoltage: 400, maxAmperage: 32 })],
          ["type2_combo", partial({ quantity: 2 })],
          ["type2_combo/1", plug("IEC_62196_T2_COMBO", 150, { maxVoltage: 1000 })],
        ),
      },
    },
  ],
};
