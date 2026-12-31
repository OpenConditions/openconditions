/** The ten-minute products read and what each of their fields measures. */
export const DWD_PRODUCTS = {
  tu: {
    fields: {
      TT_10: ["air_temperature", "Cel", "mean"],
      TD_10: ["dew_point", "Cel", "mean"],
      RF_10: ["humidity", "%", "mean"],
    },
  },
  ff: {
    fields: { FF_10: ["wind_speed", "m/s", "mean"], DD_10: ["wind_direction", "deg", "mean"] },
  },
  fx: { fields: { FX_10: ["wind_gust", "m/s", "max"] } },
  rr: { fields: { RWS_10: ["precipitation_amount", "mm", "sum"] } },
} as const;
export const DWD_ROLES = Object.keys(DWD_PRODUCTS) as (keyof typeof DWD_PRODUCTS)[];
export const DWD_PROPERTIES = Object.values(DWD_PRODUCTS).flatMap((p) =>
  Object.values(p.fields).map((f) => `weather.${f[0]}`),
);
