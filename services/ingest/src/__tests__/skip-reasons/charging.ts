import type { SkipExemptions, SkipSamples } from "./sample.js";

const json = (value: unknown) => JSON.stringify(value);

export const SAMPLES: SkipSamples = {
  // An EVSE record without coordinates, beside a placed one.
  "charging/oicp": {
    reason: "no_geometry",
    payloads: {
      main: json({
        EVSEData: [
          {
            OperatorID: "DE*ABC",
            EVSEDataRecord: [
              {
                EvseID: "DE*ABC*E1",
                Plugs: ["Type 2 Outlet"],
                GeoCoordinates: { DecimalDegree: { Latitude: "47.37", Longitude: "8.54" } },
              },
              { EvseID: "DE*ABC*E2", Plugs: ["Type 2 Outlet"] },
            ],
          },
        ],
      }),
    },
  },
  // A location feature with a null geometry.
  "charging/digitraffic": {
    reason: "no_geometry",
    payloads: {
      main: json({
        type: "FeatureCollection",
        features: [{ type: "Feature", geometry: null, properties: { id: "L1", evses: [] } }],
      }),
    },
  },
  // An operator's location without coordinates.
  "charging/tii-dxp": {
    reason: "no_geometry",
    payloads: {
      main: json({ cpo: [{ idro_id: "IE-ABC", locations: [{ id: "L1", evses: [] }] }] }),
    },
  },
  // A location without coordinates.
  "charging/ich-tanke-strom": {
    reason: "no_geometry",
    payloads: { main: json({ data: [{ id: "L1", evses: [] }], status_code: 1000 }) },
  },
  // A charge point without coordinates.
  "charging/circuit-electrique": {
    reason: "no_geometry",
    payloads: {
      main: [
        '"Nom de la borne de recharge","Nom du parc","Rue","Ville","Province","Code Postal","Niveau de recharge","Latitude","Longitude","Coût","Mode de tarification","Type d’emplacement","Puissance (kW)"',
        '"CEA-1","Parc","1 rue A","Québec","QC","G1A 1A1","Niveau 2",,,1,"par heure","",7.2',
      ].join("\n"),
    },
  },
  // A station without coordinates.
  "charging/dimenc": {
    reason: "no_geometry",
    payloads: {
      main: json({ features: [{ geometry: null, properties: { ID_STATION: "NC-1-S" } }] }),
      points: json({ features: [{ geometry: null, properties: { ID_PC: "NC-1-S-PC1" } }] }),
    },
  },
  // A location without coordinates.
  "charging/myfah": {
    reason: "no_geometry",
    payloads: {
      main: json({ Locations: [{ id: "L1", evses: [] }] }),
      status: json({
        Locations: [
          {
            id: "L1",
            evses: [
              {
                uid: "E1",
                status: "AVAILABLE",
                connectors: [
                  {
                    id: "1",
                    _openapiTariffs: [
                      {
                        currency: "EUR",
                        elements: [{ price_components: [{ type: "ENERGY", price: "0.4" }] }],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      }),
    },
  },
  // A register row without coordinates.
  "charging/bnetza": {
    reason: "no_geometry",
    payloads: {
      main: "Ladeeinrichtungs-ID;Betreiber;Breitengrad;Längengrad\r\n1;Stadtwerke Beispiel;;\r\n",
    },
  },
  // An electric station whose coordinates are null.
  "charging/afdc": {
    reason: "no_geometry",
    payloads: {
      main: json({
        fuel_stations: [{ id: 1, fuel_type_code: "ELEC", latitude: null, longitude: null }],
      }),
    },
  },
  // A station without a position.
  "charging/nobil": {
    reason: "no_geometry",
    payloads: {
      main: json({ chargerstations: [{ csmd: { id: 1, International_id: "NOR_00001" } }] }),
    },
  },
  // A pool with an electric station, neither of them placed.
  "charging/eipa": {
    reason: "no_geometry",
    payloads: {
      pools: json({ data: [{ id: 1, name: "Pool" }] }),
      stations: json({ data: [{ id: 10, pool_id: 1, type: "E" }] }),
      points: json({ data: [{ id: 100, station_id: 10 }] }),
    },
  },
  // A charging point without a location.
  "charging/cynap": {
    reason: "no_geometry",
    payloads: {
      main:
        "<d2LogicalModel><payload><energyInfrastructureTable><energyInfrastructureTablePublication>" +
        "<chargingPoints><chargingPoint><chargingPointIdentification>CY-1</chargingPointIdentification>" +
        "</chargingPoint></chargingPoints>" +
        "</energyInfrastructureTablePublication></energyInfrastructureTable></payload></d2LogicalModel>",
    },
  },
  // A connector reporting a state outside the OCPP states.
  "charging/chargy": {
    reason: "unknown_value",
    payloads: {
      main:
        "<kml><Document><Placemark><name>Site</name><Point><coordinates>6.13,49.61</coordinates></Point>" +
        '<ExtendedData><Data name="chargingdevice"><value>' +
        '{"id":1,"connectors":[{"id":11,"description":"HOVERING"}]}' +
        "</value></Data></ExtendedData></Placemark></Document></kml>",
    },
  },
  "charging/geofa": {
    reason: "unknown_value",
    payloads: {
      main: json({
        type: "FeatureCollection",
        crs: { properties: { name: "EPSG:4326" } },
        features: [
          {
            type: "Feature",
            geometry: { type: "MultiPoint", coordinates: [[12, 55]] },
            properties: {
              objekt_id: "test",
              off_kode: 1,
              statuskode: 3,
              ladefacilitet_type_kode: 1,
              tilgaengelighed_type_kode: 1,
              antal_ladepunkter: 8,
              internationalt_id: "DK*SPA*E1",
            },
          },
        ],
      }),
    },
  },
  "charging/evroam": {
    reason: "no_geometry",
    payloads: {
      main: json({
        type: "FeatureCollection",
        features: [{ type: "Feature", geometry: null, properties: { name: "Site" } }],
      }),
    },
  },
  // A charger of a type code the API does not list.
  "charging/keco": {
    reason: "unknown_value",
    payloads: {
      main: json({
        response: {
          body: {
            items: {
              item: [{ statId: "ME1", chgerId: "01", lat: "37.5", lng: "127.0", chgerType: "99" }],
            },
          },
        },
      }),
    },
  },
  // A location without coordinates.
  "charging/lta": {
    reason: "no_geometry",
    payloads: { main: json({ value: [{ locationId: "L1", name: "Site" }] }) },
  },
  // A station without a position.
  "charging/tdx": {
    reason: "no_geometry",
    payloads: { sites: json({ Stations: [{ StationID: "S1" }] }) },
  },
  // A POI whose address carries no coordinates.
  "charging/ocm": {
    reason: "no_geometry",
    payloads: { main: json([{ ID: 1, AddressInfo: { Title: "Site" } }]) },
  },
};

export const EXEMPT: SkipExemptions = {
  "charging/pun":
    "Atomic inventory parser: malformed rows and conflicting IDs fail the whole generation, never skip rows. Unknown representative connector tokens remain explicit UNKNOWN with raw token diagnostics.",
};
