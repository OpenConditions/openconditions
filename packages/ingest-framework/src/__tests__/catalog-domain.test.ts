import type { SlotDescriptor } from "@openconditions/importer-contract";
import { describe, expect, test } from "vitest";
import { defineDomain, slotRegistry, withResolvers } from "../catalog/domain.js";
import type { CatalogResolver } from "../catalog/resolvers.js";

const slot = (id: string, over: Partial<SlotDescriptor> = {}): SlotDescriptor => ({
  id,
  family: "f",
  kind: "situations",
  products: ["events"],
  modes: ["full"],
  roles: { main: { required: true } },
  ...over,
});

const domain = (id: string, ...slots: SlotDescriptor[]) =>
  defineDomain({ id, products: ["events"], feedShape: {}, slots });

const resolver = (id: string): CatalogResolver => ({
  id,
  snapshotPath: "/unused",
  snapshot: [],
  resolve: async () => [],
});

describe("defineDomain", () => {
  test("keys the slots by their format", () => {
    const { slots } = domain("x", slot("a"), slot("b"));
    expect(Object.keys(slots)).toEqual(["a", "b"]);
  });

  test("refuses a format declared twice, before one could hide the other", () => {
    expect(() => domain("x", slot("a"), slot("a", { family: "g" }))).toThrow(
      "format a is declared twice",
    );
  });

  test("a format may not serve a product its domain lacks", () => {
    expect(() => domain("x", slot("a", { products: ["flow"] }))).toThrow(/product flow/);
  });

  test("a domain names at least one product", () => {
    expect(() => defineDomain({ id: "x", products: [], feedShape: {}, slots: [] })).toThrow(
      /product/,
    );
  });

  test.each<[string, Partial<SlotDescriptor>, RegExp]>([
    ["a status role no mode reads", { roles: { s: { required: true, status: true } } }, /status/],
    ["a status mode without a role", { modes: ["full", "status"] }, /status/],
    ["a stream outside its lane", { modes: ["stream"] }, /stream lane/],
    [
      "a stream of several roles",
      {
        modes: ["stream"],
        lane: "stream",
        roles: { main: { required: true }, b: { required: true } },
      },
      /main role alone/,
    ],
    [
      "changes since a role it lacks",
      { roles: { main: { required: true, accumulatesSince: "status" } } },
      /accumulates since status/,
    ],
    [
      "whole states of a role that lists changes",
      {
        modes: ["full", "status"],
        roles: {
          main: { required: true },
          s: { required: true, status: true, states: "whole", accumulatesSince: "main" },
        },
      },
      /never lists every state/,
    ],
    ["an empty answer of events", { completeness: { empty: "answer" } }, /only measurements/],
    ["restated events", { transient: "restated" }, /only measurements/],
    ["qualified events", { completeness: { absence: "qualified" } }, /only features/],
    ["events that cohere", { coherent: true }, /only features/],
    ["a generation without its files", { delivery: "generation" }, /operation file/],
    [
      "a state version it cannot read back",
      { state: { version: 2, reads: [1], maxBytes: 1 } },
      /state/,
    ],
  ])("refuses %s", (_what, over, message) => {
    expect(() => domain("x", slot("a", over))).toThrow(message);
  });
});

test("resolver ids are unique within a domain", () => {
  expect(() => withResolvers(domain("x"), [resolver("dup"), resolver("dup")])).toThrow(/dup/);
});

describe("slotRegistry", () => {
  test("keeps one format of two domains apart", () => {
    const slots = slotRegistry([domain("x", slot("json")), domain("y", slot("json"))]);
    expect([...slots.keys()]).toEqual(["x/json", "y/json"]);
  });

  test("refuses a key two descriptors claim", () => {
    expect(() => slotRegistry([domain("x", slot("a")), domain("x", slot("a"))])).toThrow(
      "slot x/a is declared twice",
    );
  });
});
