import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  CONTROL_FRAME,
  childMessage,
  decodeJson,
  Exchange,
  type ExchangeEvent,
  FrameDecoder,
  hostMessage,
  type InvocationInput,
  type InvocationLimits,
  type ProtocolError,
  type ResultClass,
} from "../index.js";

interface Case {
  name: string;
  layer: "frames" | "host" | "child" | "serve";
  about: string;
  file: string;
  error: string | null;
  inputs?: "never";
  settle?: "never";
  exchange?: Partial<InvocationLimits> & { windowBytes?: number; classes?: ResultClass[] };
}

const directory = new URL("../../vectors/", import.meta.url);
const index = JSON.parse(readFileSync(new URL("index.json", directory), "utf8")) as {
  exchange: {
    invocation: string;
    inputs: InvocationInput[];
    classes: ResultClass[];
    windowBytes: number;
    limits: InvocationLimits;
  };
  cases: Case[];
};

/** What the other side makes of a case's bytes, fed `size` bytes at a time. */
function read(vector: Case, bytes: Buffer, size: number) {
  const { layer, exchange: own = {}, inputs, settle } = vector;
  const decoder = new FrameDecoder();
  const { exchange: base } = index;
  const { windowBytes, classes, ...limits } = own;
  const exchange = new Exchange({
    invocation: base.invocation,
    inputs: base.inputs,
    classes: new Set(classes ?? base.classes),
    windowBytes: windowBytes ?? base.windowBytes,
    limits: { ...base.limits, ...limits },
  });
  const events: ExchangeEvent[] = [];
  /** What the host does about a message: it sends what was asked for, and settles what ended. */
  const answer = (event: ExchangeEvent) => {
    events.push(event);
    if (event.type === "need" && inputs !== "never") {
      for (const input of event.inputs) exchange.delivered(input);
    }
    if ((event.type === "done" || event.type === "failed") && settle !== "never") exchange.settle();
  };
  for (let at = 0; at < bytes.length; at += size) {
    for (const { kind, payload } of decoder.push(bytes.subarray(at, at + size))) {
      if (layer === "frames") continue;
      if (kind !== CONTROL_FRAME) {
        if (layer === "child") exchange.chunk(payload);
        continue;
      }
      const value = decodeJson(payload);
      if (layer === "host") hostMessage(value);
      else answer(exchange.accept(childMessage(value), payload.length));
    }
  }
  decoder.end();
  if (layer === "child") exchange.end();
  return { events, artifacts: exchange.artifacts };
}

describe("the protocol vectors", () => {
  // What a host sends to a reader is read by one: see the tests of the ingest service.
  const cases = index.cases.filter(({ layer }) => layer !== "serve");
  it.each(cases.map((c) => [c.name, c] as const))("%s", (_name, vector) => {
    const bytes = readFileSync(new URL(vector.file, directory));
    // Whole, and split everywhere a pipe may split it.
    for (const size of [bytes.length, 1, 7]) {
      let code: string | null = null;
      try {
        read(vector, bytes, size);
      } catch (err) {
        code = (err as ProtocolError).code;
      }
      expect(code, vector.about).toBe(vector.error);
    }
  });

  it("puts a group's shared members back on each of its records", () => {
    const vector = index.cases.find((c) => c.name === "child-full") as Case;
    const bytes = readFileSync(new URL(vector.file, directory));
    const { events, artifacts } = read(vector, bytes, bytes.length);
    const [first] = events.flatMap((e) => (e.type === "records" ? [e.records] : []));
    const location = { geometry: { type: "Point", coordinates: [5.1, 52.09] } };
    expect(first).toEqual([
      { id: "a0", location },
      { id: "b0", name: "Zürich 充電", location },
      { id: "c0", externalId: "9007199254740993" },
    ]);
    // One object, not one copy per record.
    expect(first?.[0]?.["location"]).toBe(first?.[1]?.["location"]);
    expect(artifacts.get("status-index")?.data.toString()).toBe("opaque index bytes");
  });
});
