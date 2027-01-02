import { schemaVersions } from "@openconditions/model";
import { productionRegistry } from "@openconditions/model-registry";
import { expect, it } from "vitest";
import type { Selection } from "../contract/index.js";
import type { ReceiverContext } from "../receive/index.js";
import { admitItem } from "../receive/items.js";
import exchange from "./vectors/exchange.json" with { type: "json" };

type Rec = Record<string, unknown>;
const registry = productionRegistry();

/** A record of a class as the publisher of the connected vectors sends it. */
function sent(cls: "situation" | "observation"): Rec {
  for (const { answer } of exchange.steps as { answer?: Rec }[]) {
    for (const { items } of (answer?.["intervals"] as { items: { record: Rec }[] }[]) ?? []) {
      const found = items.find(({ record }) => record["class"] === cls);
      if (found) return structuredClone(found.record);
    }
  }
  throw new Error(`no ${cls} in the vectors`);
}

const merged = (source: string, license: string) => ({
  source,
  recordId: "r1",
  attribution: { provider: source, license },
});

it.each([
  { cls: "situation" as const, asked: { coverage: { situation: "current" } } },
  {
    cls: "observation" as const,
    asked: { coverage: { observation: "current" }, properties: ["traffic.speed"] },
  },
])("keeps of a $cls only what its publisher may pass on", ({ cls, asked }) => {
  const record = sent(cls);
  const provenance = record["provenance"] as Rec;
  provenance["mergedSources"] = [merged("open", "CC0-1.0"), merged("closed", "NOASSERTION")];
  record["extras"] = { pun: { internal: true }, lanes: 2 };
  const admitted = admitItem(
    { registry } as unknown as ReceiverContext,
    {
      origin: exchange.publisher,
      sourceId: provenance["sourceId"] as string,
      selection: { source: provenance["sourceId"], ...asked } as Selection,
      projection: "public",
      epoch: "e",
      peerVersions: schemaVersions(registry),
      receivedAt: "2026-10-01T10:00:00.000Z",
    },
    cls,
    { at: 1, version: 1, record },
  );
  if (!admitted.ok) throw new Error(admitted.reason);
  expect(admitted.item.record).toMatchObject({
    provenance: { mergedSources: [merged("open", "CC0-1.0")] },
    extras: { lanes: 2 },
  });
  expect(JSON.stringify([admitted.item.record, admitted.item.row])).not.toMatch(/closed|internal/);
  // What was sent still tells whether the publisher sends the same again.
  expect(admitted.item.sent).toBe(record);
});
