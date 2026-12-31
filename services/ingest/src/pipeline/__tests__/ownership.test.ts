import { expect, test } from "vitest";
import { slotOf } from "../../domains.js";
import { describeConflicts, setAsideOwnershipConflicts as setAside } from "../ownership.js";

const { claims } = slotOf({ id: "dk-geofa-charging", domain: "charging", format: "geofa" });
const setAsideOwnershipConflicts = (
  incoming: Parameters<typeof setAside>[0],
  retained: Parameters<typeof setAside>[1],
) => setAside(incoming, retained, claims!);

const facility = (id: string, ...evses: string[]) => ({
  id,
  extras: Object.fromEntries(evses.map((evse, i) => [`internationalt_id${i || ""}`, evse])),
});
const ids = (records: readonly Record<string, unknown>[]) => records.map((r) => r["id"]);

test("a claim moves freely once the poll replaces its stored owner", () => {
  const { accepted, conflicts } = setAsideOwnershipConflicts(
    [facility("a", "DK*1"), facility("b", "DK*2")],
    [facility("a", "DK*2"), facility("b", "DK*1")],
  );
  expect(ids(accepted)).toEqual(["a", "b"]);
  expect(conflicts).toEqual([]);
});

test("only the facility claiming a retained EVSE is set aside, in any spelling or claim field", () => {
  const { accepted, conflicts } = setAsideOwnershipConflicts(
    [facility("a", "DK*1"), facility("b", "DK*2", " dk3 "), facility("c")],
    [facility("gone", "DK*3")],
  );
  expect(ids(accepted)).toEqual(["a", "c"]);
  expect(conflicts).toEqual([{ id: "b", claimed: "EVSE DK3", owner: "gone" }]);
});

test.each([
  ["DK*SPA*E123", "DK SPA E123"],
  ["DK SPA E123", "DK*SPA*E123"],
  ["DK*SPA*E123", "dk\tspa*e 123"],
])("a stored %s holds an incoming %s, as the parser reads both", (stored, claimed) => {
  const { accepted, conflicts } = setAsideOwnershipConflicts(
    [facility("new", claimed), facility("other", "DK*SPA*E456")],
    [facility("gone", stored), facility("other", "DK*SPA*E456")],
  );
  expect(ids(accepted)).toEqual(["other"]);
  expect(conflicts).toEqual([{ id: "new", claimed: "EVSE DKSPAE123", owner: "gone" }]);
});

test("the stored record of a facility set aside keeps its own EVSEs, whatever the poll's order", () => {
  const incoming = [facility("d", "DK*3"), facility("c", "DK*2"), facility("b", "DK*1")];
  const retained = [facility("gone", "DK*1"), facility("b", "DK*2"), facility("c", "DK*3")];
  for (const poll of [incoming, incoming.toReversed()]) {
    const { accepted, conflicts } = setAsideOwnershipConflicts(poll, retained);
    expect(accepted).toEqual([]);
    expect(conflicts).toEqual([
      { id: "b", claimed: "EVSE DK1", owner: "gone" },
      { id: "c", claimed: "EVSE DK2", owner: "b" },
      { id: "d", claimed: "EVSE DK3", owner: "c" },
    ]);
  }
});

test("a long chain of moves is settled without rescanning the poll", () => {
  const length = 20_000;
  const retained = Array.from({ length }, (_, i) => facility(`f${i}`, `DK*${i}`));
  const incoming = Array.from({ length: length - 1 }, (_, i) => facility(`f${i}`, `DK*${i + 1}`));
  const { accepted, conflicts } = setAsideOwnershipConflicts(
    [...incoming, facility("free", "DK*free")],
    retained,
  );
  expect(ids(accepted)).toEqual(["free"]);
  expect(conflicts).toHaveLength(length - 1);
});

test("the status text names five conflicts and counts the rest", () => {
  const conflicts = Array.from({ length: 7 }, (_, i) => ({
    id: `new${i}`,
    claimed: `EVSE DK${i}`,
    owner: `old${i}`,
  }));
  const text = describeConflicts(conflicts);
  expect(text).toContain("7 set aside");
  expect(text).toContain("new4 claims EVSE DK4 of retained old4; and 2 more");
  expect(text).not.toContain("new5");
});
