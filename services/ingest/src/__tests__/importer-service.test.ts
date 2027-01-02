import { readFileSync } from "node:fs";
import { PassThrough, Readable } from "node:stream";
import { deserialize } from "node:v8";
import {
  CONTROL_FRAME,
  childMessage,
  decodeJson,
  FrameDecoder,
  hostMessage,
  type ProtocolError,
} from "@openconditions/importer-contract";
import {
  defineImporter,
  emptyParseOutput,
  wholeText,
} from "@openconditions/ingest-framework/importer";
import { describe, expect, it } from "vitest";
import { serveOver } from "../importers/child/serve.js";

/** The `serve` vectors of the contract, which the Rust service runs as well, against the Node one. */

const directory = new URL("../../../../packages/importer-contract/vectors/", import.meta.url);
interface Case {
  name: string;
  layer: string;
  about: string;
  file: string;
  error: string | null;
  outcomes?: ({ bytes: number } | { failed: string })[];
}
const index = JSON.parse(readFileSync(new URL("index.json", directory), "utf8")) as {
  probe: { slot: string; decoder: string };
  cases: Case[];
};
const { slot, decoder } = index.probe;

const probe = defineImporter({
  family: "probe/sizes",
  slots: {
    [slot]: {
      stream: (_feed, { reference }) => {
        const table = reference?.["table"];
        if (table !== undefined) expect(table).toBe("table");
        let bytes = 0;
        return {
          write: (chunk) => {
            bytes += chunk.length;
          },
          close: () => ({ ...emptyParseOutput(), features: [{ bytes }] }),
        };
      },
      reference: { [decoder]: wholeText((text) => text) },
    },
  },
});

/** What the service answers to everything a host sends, which comes `size` bytes at a time. */
async function serve(bytes: Buffer, size: number) {
  const first = new FrameDecoder().push(bytes)[0];
  const hello = first && hostMessage(decodeJson(first.payload));
  if (hello?.type !== "hello") throw new Error("a transcript starts with a handshake");
  const parts = Array.from({ length: Math.ceil(bytes.length / size) }, (_, i) =>
    bytes.subarray(i * size, (i + 1) * size),
  );
  const output = new PassThrough({ highWaterMark: 16 * 1024 * 1024 });
  let error: string | null = null;
  await serveOver(probe, hello.artifact, Readable.from(parts), output).catch((err) => {
    error = (err as ProtocolError).code ?? String(err);
  });
  output.end();
  const outcomes: Case["outcomes"] = [];
  const decoder = new FrameDecoder();
  let record: { bytes: number } | undefined;
  for await (const chunk of output) {
    for (const { kind, payload } of decoder.push(chunk as Buffer)) {
      if (kind !== CONTROL_FRAME) continue;
      const message = childMessage(decodeJson(payload));
      if (message.type === "records") {
        record = message.groups[0]?.items[0] as unknown as { bytes: number };
      } else if (message.type === "done" && record) outcomes.push(record);
      else if (message.type === "failed") outcomes.push({ failed: message.stage });
    }
  }
  return { error, outcomes };
}

describe("a reader's service", () => {
  const cases = index.cases.filter(({ layer }) => layer === "serve");

  it("has a transcript of what a host sends it", () => {
    expect(cases.length).toBeGreaterThanOrEqual(12);
    expect(deserialize(Buffer.from([0xff, 0x0f, 0x22, 5, ...Buffer.from("table")]))).toBe("table");
  });

  it.each(cases.map((c) => [c.name, c] as const))("%s", async (_name, vector) => {
    const bytes = readFileSync(new URL(vector.file, directory));
    for (const size of [bytes.length, 1, 7]) {
      expect(await serve(bytes, size), vector.about).toEqual({
        error: vector.error,
        outcomes: vector.outcomes ?? [],
      });
    }
  });
});
