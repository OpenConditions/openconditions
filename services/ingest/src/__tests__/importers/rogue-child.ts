import "../../importers/child/seal.js";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { kill } from "node:process";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import {
  CHUNK_FRAME,
  CONTROL_FRAME,
  decodeJson,
  encodeJson,
  FrameDecoder,
  frameHeader,
  type HostMessage,
  hostMessage,
  type Invoke,
  MAX_CONTROL_BYTES,
} from "@openconditions/importer-contract";

/**
 * A child that breaks the protocol the way the region of its feed names, or
 * reaches for what no reader may have. No importer build would let it
 * through: it stands for a mistake in a package that did get installed.
 */

const write = (...parts: Buffer[]) => process.stdout.write(Buffer.concat(parts));
const control = (message: unknown) => {
  const payload = encodeJson(message);
  return Buffer.concat([frameHeader(CONTROL_FRAME, payload.length), payload]);
};
const chunk = (text: string) =>
  Buffer.concat([frameHeader(CHUNK_FRAME, text.length), Buffer.from(text)]);

const records = (invocation: string, seq: number) => ({
  type: "records",
  invocation,
  seq,
  class: "features",
  groups: [{ items: [{ id: `r${seq}`, provenance: { sourceFormat: "minetur" } }] }],
});
const done = (invocation: string, seq: number, features: number) => ({
  type: "done",
  invocation,
  seq,
  facts: {},
  counts: features > 0 ? { features } : {},
  skips: {},
});

/** What each attempt to leave the process comes to: the code of its refusal, or `allowed`. */
async function reach(): Promise<Record<string, unknown>> {
  const attempt = async (what: () => unknown) => {
    try {
      await what();
      return "allowed";
    } catch (err) {
      return (err as { code?: string }).code ?? (err as Error).message;
    }
  };
  const signals = process as unknown as Record<string, unknown>;
  return {
    signal: [kill, signals["kill"], signals["_kill"], signals["_debugProcess"]].map(
      (way) => typeof way,
    ),
    env: Object.keys(process.env).filter((name) => !name.startsWith("__")),
    fetch: typeof globalThis.fetch,
    read: await attempt(() => readFileSync("/etc/hosts")),
    write: await attempt(() => writeFileSync(`${process.argv[1]}.written`, "")),
    spawn: await attempt(() => {
      const { error } = spawnSync("true");
      if (error) throw error;
    }),
    worker: await attempt(() => new Worker("0", { eval: true })),
    net: await attempt(
      () =>
        new Promise((resolve, reject) => {
          const socket = connect(9, "127.0.0.1");
          socket.on("connect", resolve);
          socket.on("error", reject);
        }),
    ),
  };
}

/** What it does once the host asks it to settle; a well-behaved child says that it has. */
let settle = (invocation: string): void => void write(control({ type: "settled", invocation }));

function answer(invoke: Invoke): void {
  if (invoke.operation === "auxiliary") throw new Error("the rogue only decodes");
  const { invocation, feed, inputs } = invoke;
  const digests = inputs.flatMap((input) => (input.delivery === "held" ? [input.digest] : []));
  const need = control({ type: "need", invocation, digests });
  const settled = control({ type: "settled", invocation });
  const batch = control(records(invocation, 0));
  const header = Buffer.alloc(5);
  switch (feed["region"]) {
    case "truncated":
      write(need, batch.subarray(0, 40));
      process.exit(0);
      return;
    case "missing-terminal":
      write(need, batch);
      process.stdout.end(() => process.exit(0));
      return;
    case "oversized":
      header.writeUInt32BE(MAX_CONTROL_BYTES + 1, 0);
      header.writeUInt8(CONTROL_FRAME, 4);
      write(need, header);
      return;
    case "duplicated":
      write(need, batch, batch, control(done(invocation, 1, 2)));
      return;
    case "reordered":
      write(need, control(records(invocation, 1)), batch, control(done(invocation, 2, 2)));
      return;
    case "two-results":
      write(need, control(done(invocation, 0, 0)), control(done(invocation, 1, 0)));
      return;
    case "trailing":
      write(need, control(done(invocation, 0, 0)), chunk("late"));
      return;
    case "early-result":
      // It has not been sent the body it asks for.
      write(need, control(done(invocation, 0, 0)));
      return;
    case "unasked-settled":
      write(need, control(done(invocation, 0, 0)), settled);
      return;
    case "split-result":
      // The second result comes in a write of its own, before it settles.
      settle = () => void setTimeout(() => write(control(done(invocation, 1, 0)), settled), 15);
      write(need, control(done(invocation, 0, 0)));
      return;
    case "trailing-header":
      settle = () => void write(settled, header.subarray(0, 4));
      write(need, control(done(invocation, 0, 0)));
      return;
    case "never-settles":
      settle = () => {};
      write(need, control(done(invocation, 0, 0)));
      return;
    case "late-bytes":
      settle = () => {
        write(settled);
        setTimeout(() => write(header.subarray(0, 4)), 15);
      };
      write(need, control(done(invocation, 0, 0)));
      return;
    case "refuses-early":
      write(
        need,
        control({ type: "failed", invocation, seq: 0, stage: "decode", message: "seen enough" }),
      );
      return;
    case "wrong-invocation":
      write(need, control(records("another", 0)));
      return;
    case "miscounted":
      write(need, batch, control(done(invocation, 1, 5)));
      return;
    case "reach":
      void reach().then((reached) =>
        write(
          need,
          control({
            ...records(invocation, 0),
            groups: [{ items: [{ reached, provenance: { sourceFormat: "minetur" } }] }],
          }),
          control(done(invocation, 1, 1)),
        ),
      );
      return;
    case "garbage":
      write(Buffer.from("console.log said something\n"));
      return;
  }
}

const decoder = new FrameDecoder();
process.stdin.on("data", (data: Buffer) => {
  for (const { kind, payload } of decoder.push(data)) {
    if (kind !== CONTROL_FRAME) continue;
    const message: HostMessage = hostMessage(decodeJson(payload));
    if (message.type === "invoke") answer(message);
    if (message.type === "settle") settle(message.invocation);
    if (message.type !== "hello") continue;
    const own = readFileSync(fileURLToPath(import.meta.url));
    write(
      control({
        type: "ready",
        protocol: 1,
        artifact: createHash("sha256").update(own).digest("hex"),
        capabilities: [],
        slots: [{ slot: "fuel/minetur", modes: ["full"], decoders: [], plan: false }],
      }),
    );
  }
});
process.stdin.on("end", () => process.exit(0));
