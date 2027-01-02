import type postgres from "postgres";
import { expect, test, vi } from "vitest";
import { readThrough } from "../on-demand/read-through.js";
import { REPO_CATALOG } from "./helpers/catalog.js";
import { fakeLookup, registry, START, upstream } from "./helpers/on-demand.js";
import { stubAuthority } from "./helpers/stub-authority.js";

test.each([
  ["osm-fuel", "fuel.price", "fuel.product_available"],
  ["at-econtrol-fuel", "fuel.product_available", "fuel.price"],
])(
  "%s ignores unsupported %s queries even over its cell limit",
  async (source, unsupported, supported) => {
    const sql = vi.fn();
    const up = upstream();
    const read = (property: string) =>
      readThrough(
        sql as unknown as postgres.Sql,
        REPO_CATALOG,
        {
          bbox: [15, 47, 17, 49],
          class: "observation",
          properties: [property],
          sources: [source],
          scope: "operator",
          acquisition: "interactive",
          acquireSource: [source],
        },
        {
          authority: stubAuthority(),
          fetch: up.fetch,
          now: () => START,
          deadlineMs: 3000,
          registry,
          instanceId: "test.local",
          lookup: fakeLookup,
        },
      );
    expect(await read(supported)).toEqual({
      partial: true,
      sources: [{ id: source, complete: false, reason: "too_many_cells", action: "smaller_area" }],
    });
    expect(await read(unsupported)).toBeUndefined();
    expect(sql).not.toHaveBeenCalled();
    expect(up.calls).toEqual([]);
  },
);
