/** The SWOB fields read, with the unit each is stated in and the range it may have. */
export const ECCC_MEASUREMENTS = [
  {
    field: "air_temp",
    property: "weather.air_temperature",
    unit: "°C",
    modelUnit: "Cel",
    min: -100,
    max: 70,
  },
  { field: "rel_hum", property: "weather.humidity", unit: "%", modelUnit: "%", min: 0, max: 100 },
  {
    field: "avg_wnd_spd_10m_pst10mts",
    property: "weather.wind_speed",
    unit: "km/h",
    modelUnit: "m/s",
    min: 0,
    max: 500,
    windowSec: 600,
  },
  {
    field: "avg_wnd_dir_10m_pst10mts",
    property: "weather.wind_direction",
    unit: "°",
    modelUnit: "deg",
    min: 0,
    max: 360,
    windowSec: 600,
  },
  {
    field: "pcpn_amt_pst1hr",
    property: "weather.precipitation_amount",
    unit: "mm",
    modelUnit: "mm",
    min: 0,
    max: 2000,
    windowSec: 3600,
  },
] as const;
