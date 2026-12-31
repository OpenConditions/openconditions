import {
  type InvocationInput,
  type PlanStep,
  slotFacts,
  slotKey,
} from "@openconditions/importer-contract";
import { type CatalogFeed, readerFeed } from "@openconditions/ingest-framework";
import { domainOf, slotOf } from "../domains.js";
import { checkArguments } from "./auxiliary.js";
import { ImporterError } from "./child-process.js";
import { factsFor, limitsOf, sha256 } from "./decode.js";
import type { ImporterRunner } from "./runner.js";

/**
 * Has the installed reader of a generation's slot read its index, and holds
 * every file it asks for to the arguments the slot declares. The answer is a
 * wish: what may be fetched, how fast and at what cost is the host's to decide.
 * The child is free again before the first file is asked for.
 */
export async function planGeneration(
  runner: ImporterRunner,
  feed: CatalogFeed,
  index: Buffer,
  fetchedAt: string,
  signal?: AbortSignal,
): Promise<PlanStep> {
  const slot = slotOf(feed);
  const domain = domainOf(feed);
  if (slotFacts(slot).delivery !== "generation") {
    throw new Error(`feed ${feed.id}: format ${slot.id} plans no requests`);
  }
  const key = slotKey(domain.id, slot.id);
  const artifact = await runner.artifact(`${domain.id}/${slot.family}`);
  if (!artifact.slots.some((served) => served.slot === key && served.plan)) {
    throw new Error(`the importer ${artifact.family} does not plan for ${key}`);
  }
  const input: InvocationInput = {
    role: "main",
    use: "payload",
    encoding: "identity",
    delivery: "held",
    digest: sha256(index),
    bytes: index.length,
    decodedBytes: index.length,
  };
  const { done } = await runner.run(artifact, {
    lane: slot.lane ?? "small",
    bytes: index.length,
    invoke: {
      type: "invoke",
      operation: "plan",
      slot: key,
      feed: { ...readerFeed(feed, domain) },
      facts: factsFor(slot, { fetchedAt, cadenceSec: feed.cadenceSec }, "full"),
      inputs: [input],
      receipts: [{ operation: "index", arguments: {}, status: 200, input: 0, fetchedAt }],
      limits: limitsOf(slot),
    },
    bodies: [index],
    classes: new Set(),
    ...(signal ? { signal } : {}),
  });
  const step = done.plan;
  if (step === undefined) {
    throw new ImporterError("decode", `the importer ${artifact.family} answered without a plan`);
  }
  for (const { operation, arguments: args } of "operations" in step ? step.operations : []) {
    const declared = slot.operations ?? {};
    const descriptor = Object.hasOwn(declared, operation) ? declared[operation] : undefined;
    if (descriptor === undefined) throw new Error(`${key}: ${operation} is no operation of it`);
    checkArguments(operation, descriptor, args);
  }
  return step;
}
