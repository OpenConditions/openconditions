import { describe, expect, it } from "vitest";
import journal from "../../../../packages/core/drizzle/meta/_journal.json" with { type: "json" };
import { readContents, SECTIONS, type Section, type Sections } from "../setup/contents.js";

/**
 * An export is read by later versions than the one that made it. These stand
 * in for one whose schema has more than that: a column and a table.
 */

const BETA = 1_000;
const NEXT = 2_000;
const beside = {
  capacity: {},
  references: { logins: [], deployment: [], issuerKeys: [], settings: {}, heavyVolume: false },
};
const blocks: Section = {
  table: "block_list",
  columns: { key_id: "text", reason: "text?" },
  order: "key_id",
};
const now: Sections = { blocks };
const later: Sections = {
  blocks: {
    ...blocks,
    columns: {
      ...blocks.columns,
      scope: { kind: "text", since: NEXT, before: "everything" },
      until: { kind: "instant?", since: NEXT, before: null },
    },
  },
  hints: { table: "hint", columns: { id: "text" }, order: "id", since: NEXT },
};
const row = { key_id: "blocked-reporter", reason: null };
const made = { ...beside, sections: { blocks: [row] } };

describe("the contents of a setup export", () => {
  it("say what a later version's own columns and tables were for an earlier one", () => {
    expect(readContents(made, BETA, now)?.sections).toEqual({ blocks: [row] });
    expect(readContents(made, BETA, later)?.sections).toEqual({
      blocks: [{ ...row, scope: "everything", until: null }],
      hints: [],
    });
  });

  it("are whole by the schema they were written under: nothing missing passes for older", () => {
    const { reason: _, ...cut } = row;
    for (const [given, schema] of [
      [{ ...beside, sections: {} }, BETA],
      [{ ...beside, sections: { blocks: [cut] } }, BETA],
      [{ ...beside, sections: { blocks: [row], more: [] } }, BETA],
      [made, NEXT],
      [{ ...beside, sections: { blocks: [{ ...row, scope: "x", until: null }] } }, NEXT],
    ] as const) {
      expect(readContents(given, schema, later)).toBeUndefined();
    }
  });

  it("date what came later by the migration that brought it", () => {
    const [baseline, objects, ...added] = journal.entries.map(({ when }) => when);
    expect([baseline, objects].every(Number.isInteger)).toBe(true);
    const sinces = Object.values(SECTIONS as Sections).flatMap(({ since, columns }) => [
      since,
      ...Object.values(columns).map((c) => (typeof c === "string" ? undefined : c.since)),
    ]);
    for (const since of sinces) if (since !== undefined) expect(added).toContain(since);
  });
});
