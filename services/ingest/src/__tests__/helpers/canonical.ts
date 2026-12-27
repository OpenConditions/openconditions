import type postgres from "postgres";

export const cameraContext = (now: Date, cadenceSec: number) => ({
  fetchedAt: now.toISOString(),
  cadenceSec,
  reference: {},
});

export const canonicalOf = async (sql: postgres.Sql, featureId: string) => {
  const [row] = await sql<{ canonical_feature_id: string; member_ids: string[] }[]>`
    SELECT canonical_feature_id, member_ids
      FROM conditions.feature_canonical WHERE ${featureId} = ANY(member_ids)`;
  return row!;
};

/** `[lon, lat]` moved north by `metres`. */
export const north = ([lon, lat]: readonly number[], metres: number): [number, number] => [
  lon!,
  lat! + metres / 111_320,
];
