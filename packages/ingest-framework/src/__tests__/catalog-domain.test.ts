import type { OperationDescriptor, SlotDescriptor } from "@openconditions/importer-contract";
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
  family: "registries",
  snapshotPath: "/unused",
  snapshot: [],
  resolve: async () => [],
});

const planned = (over: Partial<OperationDescriptor>): Partial<SlotDescriptor> => ({
  operations: { page: { role: "main", arguments: {}, most: 1, ...over } },
  acquisition: {
    name: "X",
    rounds: 1,
    requests: 1,
    answerBytes: 1,
    totalBytes: 1,
    timeoutSec: 1,
  },
});

const state = { version: 1, reads: [1], maxBytes: 1 };

describe("defineDomain", () => {
  test.each<[string, Partial<SlotDescriptor>, RegExp]>([
    [
      "operations nothing bounds",
      { operations: planned({}).operations! },
      /need an acquisition that bounds them/,
    ],
    [
      "a request of no address",
      planned({ role: undefined as never }),
      /a role's endpoint or a URL/,
    ],
    ["a request of two", planned({ url: "https://example.org/" }), /a role's endpoint or a URL/],
    ["a request of a role it lacks", planned({ role: "other" }), /which the slot lacks/],
    ["a URL with an argument it lacks", planned({ query: { p: "{after}" } }), /no argument after/],
    [
      "a string that may come from anywhere",
      planned({ arguments: { after: { type: "string", pattern: "x" } } }),
      /where it comes from/,
    ],
    [
      "a string from an operation it lacks",
      planned({ arguments: { after: { type: "string", pattern: "x", from: ["list"] } } }),
      /comes from no list/,
    ],
    ["a state without a plan", { state }, /a plan that is the whole poll/],
    [
      "a state beside a plan only some of its feeds follow",
      { ...planned({}), state, acquisition: { ...planned({}).acquisition!, byEndpoint: true } },
      /a plan that is the whole poll/,
    ],
    [
      "a plan whose live states would be polled apart",
      {
        ...planned({}),
        modes: ["full", "status"],
        roles: { main: { required: true }, live: { required: false, status: true } },
      },
      /for a full decode alone/,
    ],
    [
      "a plan beside reference data",
      {
        ...planned({}),
        roles: { main: { required: true }, sites: { required: true, decoders: ["d"] } },
      },
      /no reference data is fetched beside a plan, as for sites/,
    ],
    [
      "a plan that leaves one of its roles unasked",
      { ...planned({}), roles: { main: { required: true }, more: { required: false } } },
      /no operation asks for role more/,
    ],
    ["a plan that paces its roles", { ...planned({}), sourceClock: true }, /sourceClock speaks of/],
    [
      "a plan told of payloads it has not",
      { ...planned({}), facts: { payloadEvidence: "optional" } },
      /has no fact payloadEvidence/,
    ],
    [
      "records in force told to a reader without a plan",
      { facts: { retained: "required" } },
      /a fact for a plan alone/,
    ],
    [
      "messages of an operation it lacks",
      { messageWindow: { role: "main", operation: "message" } as never },
      /its message window is of operation message/,
    ],
    ["a reach beyond cells it does not read", { cellReach: 5 }, /reaches beyond a cell/],
    ...[
      { required: true },
      { required: false, offers: true },
      { required: false, live: true as const },
      { required: false, decoders: ["d"] },
    ].map((role): [string, Partial<SlotDescriptor>, RegExp] => [
      `a role beside the lists that is ${Object.keys(role).at(-1)}`,
      { roles: { main: { required: true }, more: { ...role, beside: true } } },
      /role more is beside the lists/,
    ]),
  ])("refuses %s", (_what, over, why) => {
    expect(() => domain("x", slot("a", over))).toThrow(why);
  });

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
    ["a generation without its files", { delivery: "generation" }, /operations index and file/],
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
