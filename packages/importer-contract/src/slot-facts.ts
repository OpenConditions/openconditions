import {
  type CompletenessFacts,
  decodersOf,
  type OutputDescriptor,
  type RetentionFacts,
  type RoleDescriptor,
  type SlotDescriptor,
} from "./slots.js";

/**
 * How a slot's data reaches the host:
 *
 * - `roles`: each endpoint role on its own cadence.
 * - `stream`: as `roles`, the `main` document read as it arrives.
 * - `cells`: one grid cell at a time, when a read asks for it.
 * - `generation`: an index and every file it lists, the index asked again at
 *   the end: one consistent set or nothing.
 * - `session`: its reader's plan, over the state of the polls before where it keeps one.
 */
export type Delivery = "roles" | "stream" | "cells" | "generation" | "session";

/** What a slot's records tell of: where things are, how they are now, what they cost, or what happens. */
export type Detail = "inventory" | "state" | "offers" | "measurements" | "events";

/** What one answer of a data role says of the records of the answer before it. */
export type RoleUpdate =
  /** It replaces them. */
  | "snapshot"
  /** It lists every state there is: one it lacks has ended. */
  | "whole-states"
  /** It lists states, and says nothing of the ones it lacks. */
  | "some-states"
  /** It holds changes over another role's snapshot. */
  | "changes";

/** What is kept of a slot between its polls, besides its published records. */
export type KeptState =
  /** Rebuilt from a complete answer: the latest bodies of its roles, its reference tables, the index of its live states, the verified files of an unfinished generation. */
  | "payloads"
  | "reference-tables"
  | "status-index"
  | "verified-files"
  /** Durable: the publisher's clocks last accepted, the messages of a rolling bulletin, and a checkpoint only the reader understands. */
  | "source-clock"
  | "message-window"
  | "checkpoint";

/**
 * What one slot costs, covers and claims, as one record for every slot. What a
 * descriptor leaves out is filled in from its kind, modes and roles, so a
 * reader of these facts never has to know which slot it looks at.
 */
export interface SlotFacts {
  delivery: Delivery;
  /** What one acquisition has to fetch, however small the area someone wants. */
  footprint: "source" | "cell";
  detail: readonly Detail[];
  /** The outputs an operator selects from; everything is kept while nothing is selected. */
  outputs: Readonly<Record<string, OutputDescriptor>>;
  completeness: CompletenessFacts;
  update: {
    /** By data role; a reference role updates nothing by itself. */
    roles: Readonly<Record<string, RoleUpdate>>;
    /** Whether a transient reading a poll does not restate has ended, or stands until it expires. */
    transient: "restated" | "until-expiry";
  };
  state: readonly KeptState[];
  retention: RetentionFacts;
}

function deliveryOf(slot: SlotDescriptor): Delivery {
  if (slot.delivery !== undefined) return slot.delivery;
  const { acquisition } = slot;
  if (acquisition !== undefined && !acquisition.byEndpoint && slot.messageWindow === undefined)
    return "session";
  if (slot.modes.includes("cell")) return "cells";
  return slot.modes.includes("stream") ? "stream" : "roles";
}

function detailOf(slot: SlotDescriptor): Detail[] {
  if (slot.kind === "situations") return ["events"];
  if (slot.kind === "measurements") return ["inventory", "measurements", "events"];
  return [
    "inventory",
    ...((slot.produces?.properties.length ?? 0) > 0 ? (["state"] as const) : []),
    ...(slot.produces?.kinds.some((kind) => /_(?:tariff|rate)$/.test(kind)) ||
    Object.values(slot.roles).some((role) => role.offers)
      ? (["offers"] as const)
      : []),
  ];
}

function updateOf(role: RoleDescriptor): RoleUpdate {
  if (role.accumulatesSince !== undefined) return "changes";
  if (role.status !== true) return "snapshot";
  return role.states === "whole" ? "whole-states" : "some-states";
}

function updatesOf(slot: SlotDescriptor): Record<string, RoleUpdate> {
  return Object.fromEntries(
    Object.entries(slot.roles)
      .filter(([, role]) => role.decoders === undefined)
      .map(([name, role]) => [name, updateOf(role)]),
  );
}

function stateOf(slot: SlotDescriptor, delivery: Delivery): KeptState[] {
  const dataRoles = Object.values(slot.roles).filter((role) => role.decoders === undefined);
  return [
    ...((delivery === "roles" || delivery === "stream") && dataRoles.length > 1
      ? (["payloads"] as const)
      : []),
    ...(decodersOf(slot).length > 0 ? (["reference-tables"] as const) : []),
    ...(slot.modes.includes("status") ? (["status-index"] as const) : []),
    ...(delivery === "generation" ? (["verified-files"] as const) : []),
    ...(slot.sourceClock || slot.ordersReports ? (["source-clock"] as const) : []),
    ...(slot.messageWindow !== undefined ? (["message-window"] as const) : []),
    ...(slot.state !== undefined ? (["checkpoint"] as const) : []),
  ];
}

const held = new WeakMap<SlotDescriptor, SlotFacts>();

/** The facts of a slot, whole. */
export function slotFacts(slot: SlotDescriptor): SlotFacts {
  const known = held.get(slot);
  if (known !== undefined) return known;
  const delivery = deliveryOf(slot);
  const facts: SlotFacts = {
    delivery,
    footprint: delivery === "cells" ? "cell" : "source",
    detail: detailOf(slot),
    outputs: slot.outputs ?? {},
    completeness: {
      absence: slot.kind === "measurements" ? "stated" : "ends",
      ids: "stable",
      empty: "refused",
      end: "marked",
      ...slot.completeness,
    },
    update: {
      roles: updatesOf(slot),
      transient: slot.transient ?? "until-expiry",
    },
    state: stateOf(slot, delivery),
    retention: { raw: "by-rights", acquisition: "memory", ...slot.retention },
  };
  held.set(slot, facts);
  return facts;
}

/** Why `selected` is no selection of these outputs; undefined when it is one. */
export function outputIssue(
  outputs: SlotFacts["outputs"],
  selected: readonly string[],
): string | undefined {
  const offered = Object.keys(outputs);
  if (offered.length === 0) return "its data is one whole: there is nothing to select";
  const strange = selected.find((name) => !offered.includes(name));
  if (strange !== undefined) return `it offers ${offered.join(", ")}, and no ${strange}`;
  if (selected.length === 0) return "nothing of it is selected: pause or deselect the feed instead";
  for (const name of selected) {
    const { needs } = outputs[name] as OutputDescriptor;
    if (needs !== undefined && !needs.some((other) => selected.includes(other))) {
      return `its ${name} are nothing without its ${needs.join(" or ")}`;
    }
  }
  return undefined;
}

/** What a selection leaves out of a slot's answer. */
export interface LeftOut {
  properties: ReadonlySet<string>;
  components: boolean;
  situations: boolean;
  history: boolean;
}

/** What goes with the outputs that are not among `selected`; undefined where that is nothing. */
export function leftOut(
  outputs: SlotFacts["outputs"],
  selected: readonly string[] | undefined,
): LeftOut | undefined {
  if (selected === undefined) return undefined;
  const missing = Object.entries(outputs).flatMap(([name, output]) =>
    selected.includes(name) ? [] : [output],
  );
  if (missing.length === 0) return undefined;
  return {
    properties: new Set(missing.flatMap(({ properties }) => properties ?? [])),
    components: missing.some(({ components }) => components === true),
    situations: missing.some(({ situations }) => situations === true),
    history: missing.some(({ history }) => history === true),
  };
}
