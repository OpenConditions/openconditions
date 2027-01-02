import { MAX_INSTANCE_ID_LENGTH, RECORD_ID_MAX_BYTES } from "@openconditions/model";
import { describe, expect, it } from "vitest";
import {
  CONTRACT_MESSAGES,
  CONTROL_PAGE_LIMIT,
  type ContractMessage,
  ENTRY_MAX_BYTES,
  LAST_ORDINAL,
  MAX_CHECKS,
  MAX_NAMED_BODIES,
  MAX_PRODUCTS,
  MAX_SELECTIONS,
  MESSAGE_MAX_BYTES,
  PAGE_MAX_BODY_BYTES,
  PROTOCOL_VERSION,
  SELECTION_MAX_BYTES,
  Selection,
} from "../contract/index.js";

/**
 * The largest message of each type that its schema and the limits of its parts
 * allow, against the bytes both sides hold it to: what one side may say, the
 * other reads. Every value is as long as it may be.
 */
const ID = "3d6f0a52-7c1e-4b9a-8f30-5e2d9c4b7a16";
const INSTANCE = [63, 63, 63, MAX_INSTANCE_ID_LENGTH - 192].map((n) => "i".repeat(n)).join(".");
const SOURCE = "s".repeat(200);
const TOKEN = "t".repeat(4096);
const INSTANT = "2026-12-31T23:59:59.999999999+14:00";
const MOST = Number.MAX_SAFE_INTEGER;
const place = { class: "observation", at: MOST };
const position = { version: MOST, ordinal: LAST_ORDINAL };
const grantRef = { grant: ID, generation: MOST, epoch: ID };
const asked = (type: ContractMessage) => ({
  type,
  protocol: PROTOCOL_VERSION,
  origin: INSTANCE,
  audience: INSTANCE,
});
const answered = (type: ContractMessage) => ({
  ...asked(type),
  history: { epoch: ID, startedAt: INSTANT },
});
const times = <T>(n: number, item: T): T[] => Array.from({ length: n }, () => item);
const evidence = {
  polledAt: INSTANT,
  pollStartedAt: INSTANT,
  cadenceSec: MOST,
  readingsUntil: INSTANT,
  offersUntil: INSTANT,
  recordsUntil: INSTANT,
};
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
/** Fills `text` of an object up to a size in bytes. */
const upTo = <T extends object>(size: number, item: T, text: keyof T & string): T => ({
  ...item,
  [text]: "x".repeat(size - bytes({ ...item, [text]: "" })),
});

const code = (i: number) => `k${String(i).padStart(18, "0")}`;
/** Names, kinds and an area as long as one selection may be in all. */
const selection = (() => {
  const base = {
    source: SOURCE,
    coverage: { situation: "current", feature: "events", observation: "current", offer: "events" },
    area: [-179.1234567890123, -89.12345678901234, 179.1234567890123, 89.12345678901234],
    minEvidenceTier: "externally_resolved",
    uses: ["display", "alerts", "routing"],
    properties: [code(0)],
  };
  const kinds: string[] = [];
  while (bytes({ ...base, kinds: [...kinds, code(kinds.length)] }) <= SELECTION_MAX_BYTES) {
    kinds.push(code(kinds.length));
  }
  return { ...base, kinds };
})();

const entry = {
  ...grantRef,
  source: SOURCE,
  selection: "f".repeat(32),
  aliases: times(20, SOURCE),
  product: "p".repeat(100),
  operator: "o".repeat(500),
  uses: ["display", "alerts", "routing"],
  projection: "public",
  eventWindowSec: MOST,
  rights: { digest: "f".repeat(32), license: "l", attribution: "" },
  issuedAt: INSTANT,
  expiresAt: INSTANT,
};
const granted = {
  granted: {
    ...entry,
    rights: {
      ...entry.rights,
      attribution: "x".repeat(ENTRY_MAX_BYTES - bytes(entry)),
    },
  },
};

const checks = <T>(item: T) =>
  Array.from({ length: MAX_CHECKS }, (_, i) => ({
    ...item,
    grant: ID.slice(0, -12) + String(i).padStart(12, "0"),
  }));

const LARGEST: Record<ContractMessage, object> = {
  ProductsRequest: { ...asked("ProductsRequest"), after: SOURCE },
  ProductsPage: {
    ...answered("ProductsPage"),
    products: times(
      MAX_PRODUCTS,
      upTo(
        ENTRY_MAX_BYTES,
        {
          source: SOURCE,
          aliases: times(20, SOURCE),
          product: "p",
          operator: "o",
          name: "",
          country: "NL",
          license: "l",
          cadenceSec: MOST,
          classes: ["situation", "feature", "offer", "observation"],
          events: ["situation", "feature", "offer"],
        },
        "name",
      ),
    ),
    next: SOURCE,
  },
  GrantsRequest: { ...asked("GrantsRequest"), selections: times(MAX_SELECTIONS, selection) },
  GrantsAnswer: {
    ...answered("GrantsAnswer"),
    budget: { pages: MOST, walks: MOST },
    results: times(MAX_SELECTIONS, granted),
  },
  GrantRefusal: {
    ...answered("GrantRefusal"),
    grant: ID,
    status: "pending",
    reason: "rebuilding",
    retryAfterSec: MOST,
  },
  ChecksRequest: {
    ...asked("ChecksRequest"),
    checks: checks({ ...grantRef, base: TOKEN, controls: position, events: position }),
  },
  ChecksAnswer: {
    ...answered("ChecksAnswer"),
    checkedAt: INSTANT,
    results: checks({
      grant: ID,
      status: "unchanged",
      reason: "generation",
      version: MOST,
      base: TOKEN,
      boundary: INSTANT,
      evidence,
      controls: false,
      events: false,
      expiresAt: INSTANT,
    }),
  },
  CurrentRequest: {
    ...asked("CurrentRequest"),
    ...grantRef,
    walk: ID,
    page: MOST,
    base: TOKEN,
    next: TOKEN,
    bodies: times(MAX_NAMED_BODIES, place).map((entry, i) => ({ ...entry, at: MOST - i })),
  },
  CurrentPage: {
    ...answered("CurrentPage"),
    ...grantRef,
    source: SOURCE,
    walk: ID,
    page: MOST,
    baseVersion: MOST,
    startVersion: MOST,
    version: MOST,
    at: INSTANT,
    intervals: [],
    evidence,
    bodies: [],
    gone: [],
    withheld: [],
    done: { base: TOKEN, boundary: INSTANT },
  },
  EventsRequest: { ...asked("EventsRequest"), ...grantRef, after: position },
  EventsPage: {
    ...answered("EventsPage"),
    ...grantRef,
    source: SOURCE,
    after: position,
    through: position,
    events: [],
    gaps: [],
    more: false,
  },
  ControlsRequest: { ...asked("ControlsRequest"), grant: ID, epoch: ID, after: position },
  ControlsPage: {
    ...answered("ControlsPage"),
    grant: ID,
    epoch: ID,
    controls: times(CONTROL_PAGE_LIMIT, {
      at: position,
      kind: "erase",
      class: "observation",
      position: MOST,
      referred: false,
    }),
    through: position,
    more: false,
  },
};

/** What a page may say of rows, counted by whoever makes it, on top of everything else it says. */
const ROWS: Partial<Record<ContractMessage, number>> = {
  CurrentPage: PAGE_MAX_BODY_BYTES,
  EventsPage: PAGE_MAX_BODY_BYTES,
};

describe("the largest message there can be", () => {
  it.each(Object.keys(CONTRACT_MESSAGES) as ContractMessage[])("of type %s is read", (type) => {
    const message = LARGEST[type];
    const parsed = CONTRACT_MESSAGES[type].safeParse(message);
    expect(parsed.error?.issues ?? []).toEqual([]);
    expect(bytes(message) + (ROWS[type] ?? 0)).toBeLessThanOrEqual(MESSAGE_MAX_BYTES[type]);
  });

  it("is made of parts as large as each may be", () => {
    expect(SELECTION_MAX_BYTES - bytes(Selection.parse(selection))).toBeLessThan(25);
    expect(bytes(granted.granted)).toBe(ENTRY_MAX_BYTES);
    expect(RECORD_ID_MAX_BYTES).toBeLessThan(PAGE_MAX_BODY_BYTES);
  });
});
