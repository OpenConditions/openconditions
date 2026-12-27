import type { RevisionedClass } from "@openconditions/core/server";
import { expect } from "vitest";
import { rowOf } from "../record-rows.js";

type Rec = Record<string, unknown>;

/** Compare the projected columns after the database's timestamp and numeric conversions. */
export function expectPromotedColumns(
  cls: RevisionedClass,
  row: Rec,
  options: { geometry: "geojson" | "skip"; price: "number" | "string" },
) {
  const expected = rowOf(cls, row["record"] as Rec);
  for (const [column, value] of Object.entries(expected)) {
    if (column === "geom" && options.geometry === "skip") continue;
    const label = `${cls} ${row["id"]} ${column}`;
    expect(row, label).toHaveProperty(column);
    const normalizePrice = (v: unknown) => {
      if (!column.endsWith("_price") || v === null) return v;
      return options.price === "number" ? Number(v) : String(Number(v));
    };
    const stored = row[column];
    const actual = stored instanceof Date ? stored.toISOString() : normalizePrice(stored);
    const want =
      typeof value === "string" && /^\d{4}-\d\d-\d\dT/.test(value)
        ? new Date(value).toISOString()
        : normalizePrice(value);
    expect(actual, label).toEqual(want);
  }
}
