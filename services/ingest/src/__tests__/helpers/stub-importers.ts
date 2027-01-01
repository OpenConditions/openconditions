import { createHash } from "node:crypto";
import { deserialize, serialize } from "node:v8";
import { gunzipSync, gzipSync } from "node:zlib";
import type { SlotDescriptor } from "@openconditions/importer-contract";
import {
  type CatalogFeed,
  type DomainDescriptor,
  defineDomain,
  drainSkipped,
  type FeedPayloads,
  type ParseContext,
  type ParseOutput,
  type StatusIndex,
  type StatusOutput,
} from "@openconditions/ingest-framework";
import { ImporterError } from "../../importers/child-process.js";
import type { ImporterRunner } from "../../importers/runner.js";

/** A format of a test's own, with the functions that read it. */
export interface StubFormat {
  kind: SlotDescriptor["kind"];
  products: readonly string[];
  roles: SlotDescriptor["roles"];
  produces?: SlotDescriptor["produces"];
  /** Read by cell instead of as a whole. */
  cell?: true;
  parse(feed: CatalogFeed, payloads: FeedPayloads, ctx: ParseContext): ParseOutput;
  parseStatus?(
    feed: CatalogFeed,
    payloads: FeedPayloads,
    ctx: ParseContext,
    index: StatusIndex,
  ): StatusOutput;
}

export interface StubDomain extends DomainDescriptor {
  formats: Readonly<Record<string, StubFormat>>;
}

/** A domain of formats only a test has. */
export function defineStubDomain(d: {
  id: string;
  products: readonly string[];
  formats: Readonly<Record<string, StubFormat>>;
}): StubDomain {
  const domain = defineDomain({
    id: d.id,
    products: d.products,
    feedShape: {},
    slots: Object.entries(d.formats).map(
      ([id, { parse: _, parseStatus, cell, ...descriptor }]): SlotDescriptor => ({
        ...descriptor,
        id,
        family: "stub",
        modes: cell ? ["cell"] : parseStatus ? ["full", "status"] : ["full"],
      }),
    ),
  });
  return { ...domain, formats: d.formats };
}

/**
 * Runs a stub domain's own functions in this process, for a test of what a
 * poll does with what a reader returns. A test of the reading itself uses a
 * real child.
 */
export function stubImporters(domain: StubDomain): ImporterRunner {
  const digest = "0".repeat(64);
  const runner: ImporterRunner = {
    with: () => runner,
    probe: async (artifact) => ({ served: artifact.slots, auxiliary: artifact.auxiliary ?? [] }),
    artifact: async (family) => ({
      family,
      target: "node",
      file: "stub.mjs",
      path: "/stub.mjs",
      digest,
      bytes: 1,
      capabilities: [],
      data: [],
      slots: Object.values(domain.slots).map(({ id, modes }) => ({
        slot: `${domain.id}/${id}`,
        modes: [...modes],
        decoders: [],
        plan: false,
      })),
    }),
    async run(_artifact, { invoke, bodies, bytes, turn }) {
      await turn?.begin(
        undefined,
        { bytes, large: true },
        { interactive: false, group: turn.group },
      );
      if (invoke.operation !== "decode") throw new Error("a stub only decodes");
      const format = domain.formats[invoke.slot.slice(domain.id.length + 1)]!;
      const feed = invoke.feed as unknown as CatalogFeed;
      const payloads: Record<string, Buffer[]> = Object.fromEntries(
        invoke.roles.map((role) => [role, []]),
      );
      let index: StatusIndex = new Map();
      for (const [i, input] of invoke.inputs.entries()) {
        const body = bodies[i] as Buffer;
        const data = input.encoding === "gzip" ? gunzipSync(body) : body;
        if (input.use === "payload") payloads[input.role] = [...(payloads[input.role] ?? []), data];
        else index = deserialize(data) as StatusIndex;
      }
      const ctx: ParseContext = { ...invoke.facts, reference: {} };
      drainSkipped(feed.id);
      let output: ParseOutput;
      try {
        output =
          invoke.mode === "status"
            ? {
                situations: [],
                features: [],
                offers: [],
                ...format.parseStatus!(feed, payloads, ctx, index),
              }
            : format.parse(feed, payloads, ctx);
      } catch (err) {
        throw new ImporterError("decode", (err as Error).message);
      }
      const {
        situations,
        features,
        observations,
        offers,
        statusIndex,
        state: _,
        ...facts
      } = output;
      const { observationRevisions = [], ...rest } = facts;
      const data = statusIndex && gzipSync(serialize(statusIndex));
      return {
        done: {
          type: "done",
          invocation: "stub",
          seq: 0,
          facts: rest,
          counts: {},
          skips: drainSkipped(feed.id),
          inspection: { complete: false, completeEmpty: false },
        },
        records: {
          situations,
          features,
          observations,
          offers,
          revisions: observationRevisions as unknown as Record<string, unknown>[],
          items: [],
        },
        artifacts: new Map(
          data
            ? [["status-index", { digest: createHash("sha256").update(data).digest("hex"), data }]]
            : [],
        ),
      };
    },
    children: () => ({ small: [], large: [], stream: [] }),
    refuse: () => {},
    close: async () => {},
  };
  return runner;
}
