import { createHash } from "node:crypto";
import {
  CHUNK_FRAME,
  CONTROL_FRAME,
  encodeJson,
  type FrameKind,
  frameHeader,
  MAX_CHUNK_BYTES,
  MAX_CONTROL_BYTES,
  MAX_SHARED_MEMBERS,
  PROTOCOL_VERSION,
  type ProtocolErrorCode,
  type ResultClass,
  WEIGHT,
  WINDOW_BYTES,
} from "@openconditions/importer-contract";

/**
 * The byte vectors every implementation of the importer protocol is held to.
 * Each case is what one side writes, with what the other must make of it.
 */

/** What the bytes hold: a stream of frames, a host's messages, or a child's answer to {@link EXCHANGE}. */
type VectorLayer = "frames" | "host" | "child";

export interface VectorCase {
  name: string;
  layer: VectorLayer;
  /** What the case shows. */
  about: string;
  bytes: Buffer;
  /** Accepted whole (`null`), or refused with this code. */
  error: ProtocolErrorCode | null;
  /** The credit and ceilings of the exchange, where they are not the default ones. */
  exchange?: Partial<{
    classes: readonly ResultClass[];
    windowBytes: number;
    records: number;
    outputBytes: number;
    artifactBytes: number;
  }>;
}

const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

const PAYLOAD = Buffer.from('{"stations":[]}');
const INDEX = Buffer.from("opaque index bytes");
const ARTIFACT = sha256("the artifact");
const INVOCATION = "7f0c";

/** The exchange a `child` case answers. */
export const EXCHANGE = {
  invocation: INVOCATION,
  held: [sha256(PAYLOAD)],
  classes: ["features", "observations", "offers", "revisions"],
  windowBytes: WINDOW_BYTES,
  limits: {
    inputBytes: 1_000_000,
    decodedBytes: 1_000_000,
    outputBytes: 1_000_000,
    records: 1000,
    artifactBytes: 1000,
  },
} as const;

const frame = (kind: FrameKind, payload: Buffer) =>
  Buffer.concat([frameHeader(kind, payload.length), payload]);
const control = (message: unknown) => frame(CONTROL_FRAME, encodeJson(message));
const text = (json: string) => frame(CONTROL_FRAME, Buffer.from(json));
const chunk = (payload: Buffer) => frame(CHUNK_FRAME, payload);
const header = (length: number, kind: number) => {
  const bytes = Buffer.alloc(5);
  bytes.writeUInt32BE(length, 0);
  bytes.writeUInt8(kind, 4);
  return bytes;
};

const hello = {
  type: "hello",
  protocol: PROTOCOL_VERSION,
  artifact: ARTIFACT,
  limits: {
    controlBytes: MAX_CONTROL_BYTES,
    chunkBytes: MAX_CHUNK_BYTES,
    windowBytes: WINDOW_BYTES,
  },
};
const invoke = {
  type: "invoke",
  invocation: INVOCATION,
  slot: "charging/ocpi",
  operation: "decode",
  mode: "full",
  roles: ["main"],
  feed: { id: "xx-example-charging", format: "ocpi", freshnessWindowSec: 900 },
  facts: { fetchedAt: "2026-12-31T08:30:00.000+01:00", cadenceSec: 300 },
  inputs: [
    {
      role: "main",
      use: "payload",
      encoding: "identity",
      delivery: "held",
      digest: sha256(PAYLOAD),
      bytes: PAYLOAD.length,
      url: "https://example.org/locations",
    },
  ],
  limits: EXCHANGE.limits,
  deadline: "2026-12-31T07:31:00Z",
};
const reference = {
  ...invoke,
  slot: "roads/datex2-measured",
  mode: "reference",
  roles: ["sites"],
  decoder: "datex2-sites",
  inputs: [
    {
      role: "sites",
      use: "payload",
      decoder: "datex2-sites",
      encoding: "gzip",
      delivery: "stream",
      url: "https://example.org/sites.xml.gz",
    },
  ],
};
const end = {
  type: "end",
  invocation: INVOCATION,
  input: 0,
  digest: sha256(PAYLOAD),
  bytes: PAYLOAD.length,
};
const plan = {
  ...invoke,
  slot: "hazards/geonet",
  operation: "plan",
  mode: undefined,
  roles: undefined,
  receipts: [
    {
      operation: "window",
      arguments: { start: "2026-12-30T00:00:00Z", end: "2026-12-31T00:00:00Z" },
      status: 413,
      fetchedAt: "2026-12-31T07:30:00Z",
    },
  ],
  inputs: [],
};
const auxiliary = {
  type: "invoke",
  invocation: INVOCATION,
  operation: "auxiliary",
  auxiliary: "roads/fintraffic-free-flow",
  arguments: { on: "2026-12-31T08:30:00+02:00" },
  inputs: invoke.inputs,
  limits: EXCHANGE.limits,
  deadline: invoke.deadline,
};
const PROGRESS = Buffer.from("opaque progress");
/** A later round: what the first carried forward, one new answer, and the state of the last poll. */
const planOn = {
  ...plan,
  facts: { fetchedAt: "2026-12-31T07:30:00Z", retained: ["2026p979001"] },
  inputs: [
    { ...invoke.inputs[0], role: "window" },
    {
      role: "main",
      use: "state",
      encoding: "identity",
      delivery: "held",
      digest: sha256(INDEX),
      bytes: INDEX.length,
    },
    {
      role: "main",
      use: "progress",
      encoding: "identity",
      delivery: "held",
      digest: sha256(PROGRESS),
      bytes: PROGRESS.length,
    },
  ],
  state: { version: 1, revision: "41", asOf: "2026-12-31T07:20:00Z" },
  receipts: [{ ...plan.receipts[0], status: 200, input: 0 }],
};
const hostCredit = { type: "credit", invocation: INVOCATION, bytes: 4096 };

const need = { type: "need", invocation: INVOCATION, digests: [sha256(PAYLOAD)] };
const records = (seq: number, cls = "features") => ({
  type: "records",
  invocation: INVOCATION,
  seq,
  class: cls,
  groups: [
    {
      shared: { location: { geometry: { type: "Point", coordinates: [5.1, 52.09] } } },
      items: [{ id: `a${seq}` }, { id: `b${seq}`, name: "Zürich 充電" }],
    },
    { items: [{ id: `c${seq}`, externalId: "9007199254740993" }] },
  ],
});
const artifact = (seq: number) => ({
  type: "artifact",
  invocation: INVOCATION,
  seq,
  name: "status-index",
  digest: sha256(INDEX),
  bytes: INDEX.length,
});
const done = (seq: number, features: number) => ({
  type: "done",
  invocation: INVOCATION,
  seq,
  facts: { rejected: 1 },
  counts: features === 0 ? {} : { features },
  skips: { malformed: 1 },
});
const planned = (step: unknown) => ({
  ...done(0, 0),
  facts: {},
  skips: {},
  plan: step,
});
const failed = {
  type: "failed",
  invocation: INVOCATION,
  seq: 0,
  stage: "input",
  message: "the payload is not a JSON document",
};

const bytes = (...parts: Buffer[]) => Buffer.concat(parts);

/** An answer of one batch, and what it weighs as the contract counts it. */
function weighed(groups: { shared?: object; items: object[] }[]) {
  const count = groups.reduce((sum, { items }) => sum + items.length, 0);
  const messages = [need, { ...records(0), groups }, done(1, count)];
  const payloads = messages.map(encodeJson);
  const all = payloads.map(String).join("");
  const times = (pattern: RegExp) => all.match(pattern)?.length ?? 0;
  const names = new Set<string>();
  const walk = (value: unknown): void => {
    if (typeof value !== "object" || value === null) return;
    for (const [name, held] of Object.entries(value)) {
      if (!Array.isArray(value)) names.add(name);
      walk(held);
    }
  };
  // As they are read: a member left out by being undefined is none.
  for (const payload of payloads) walk(JSON.parse(payload.toString()));
  const weight =
    Buffer.byteLength(all) +
    times(/[{[]/g) * WEIGHT.container +
    times(/[,:]/g) * WEIGHT.separator +
    names.size * WEIGHT.name +
    groups.reduce(
      (sum, { shared = {}, items }) =>
        sum + Object.keys(shared).length * items.length * WEIGHT.shared,
      0,
    );
  return { bytes: bytes(...messages.map(control)), weight };
}

const many = (n: number, member: (i: number) => object) =>
  Array.from({ length: n }, (_, i) => member(i));
/** Few bytes, and each an object of its own once read. */
const EMPTY = weighed([{ items: many(400, () => ({})) }]);
/** Every record has a member no other one has. */
const NAMED = weighed([{ items: many(40, (i) => ({ [`n${i}`]: 0 })) }]);
const sharing = (members: number) =>
  Object.fromEntries(Array.from({ length: members }, (_, i) => [`s${i}`, i]));
/** One set of members for many records. */
const SHARED = weighed([
  { shared: sharing(MAX_SHARED_MEMBERS), items: many(300, (i) => ({ id: i })) },
]);

export const VECTORS: readonly VectorCase[] = [
  {
    name: "frames-mixed",
    layer: "frames",
    about: "a control frame, two chunks and a control frame",
    bytes: bytes(control(hello), chunk(PAYLOAD), chunk(INDEX), control(end)),
    error: null,
  },
  {
    name: "frames-truncated-header",
    layer: "frames",
    about: "the stream ends inside a header",
    bytes: bytes(control(hello), header(10, CONTROL_FRAME).subarray(0, 3)),
    error: "truncated_frame",
  },
  {
    name: "frames-truncated-payload",
    layer: "frames",
    about: "the stream ends inside a payload",
    bytes: control(hello).subarray(0, 40),
    error: "truncated_frame",
  },
  {
    name: "frames-oversized-control",
    layer: "frames",
    about: "a length beyond the control limit, refused at the header",
    bytes: header(MAX_CONTROL_BYTES + 1, CONTROL_FRAME),
    error: "oversized_frame",
  },
  {
    name: "frames-oversized-chunk",
    layer: "frames",
    about: "a length beyond the chunk limit, refused at the header",
    bytes: header(MAX_CHUNK_BYTES + 1, CHUNK_FRAME),
    error: "oversized_frame",
  },
  {
    name: "frames-unknown-kind",
    layer: "frames",
    about: "a kind this version does not define",
    bytes: bytes(header(1, 3), Buffer.from([0])),
    error: "unknown_frame_kind",
  },
  {
    name: "frames-empty",
    layer: "frames",
    about: "a frame without a payload",
    bytes: header(0, CHUNK_FRAME),
    error: "empty_frame",
  },
  {
    name: "host-decode",
    layer: "host",
    about: "a handshake, a decode and its one held body",
    bytes: bytes(
      control(hello),
      control(invoke),
      chunk(PAYLOAD),
      control(end),
      control(hostCredit),
    ),
    error: null,
  },
  {
    name: "host-reference-stream",
    layer: "host",
    about: "a reference table that arrives while it is read",
    bytes: bytes(control(hello), control(reference), chunk(PAYLOAD), control(end)),
    error: null,
  },
  {
    name: "host-plan",
    layer: "host",
    about: "a plan over the receipt of a request refused for its size",
    bytes: bytes(control(hello), control(plan)),
    error: null,
  },
  {
    name: "host-auxiliary",
    layer: "host",
    about: "an auxiliary operation with its argument and its one body",
    bytes: bytes(control(hello), control(auxiliary), chunk(PAYLOAD), control(end)),
    error: null,
  },
  {
    name: "host-auxiliary-without-body",
    layer: "host",
    about: "an auxiliary operation over no body",
    bytes: control({ ...auxiliary, inputs: [] }),
    error: "invalid_message",
  },
  {
    name: "host-auxiliary-with-feed",
    layer: "host",
    about: "an auxiliary operation, which is told of no feed, naming one",
    bytes: control({ ...auxiliary, feed: invoke.feed }),
    error: "invalid_message",
  },
  {
    name: "host-plan-round",
    layer: "host",
    about: "a later round of a plan: the new answer, the state and what the last round carried",
    bytes: bytes(control(hello), control(planOn), chunk(PAYLOAD), control(end)),
    error: null,
  },
  {
    name: "host-state-without-clock",
    layer: "host",
    about: "a state that does not say which poll it is of",
    bytes: control({ ...planOn, state: { version: 1, revision: "41" } }),
    error: "invalid_message",
  },
  {
    name: "host-unknown-version",
    layer: "host",
    about: "a protocol version neither side has agreed on",
    bytes: control({ ...hello, protocol: 2 }),
    error: "invalid_message",
  },
  {
    name: "host-local-instant",
    layer: "host",
    about: "an instant without an offset",
    bytes: control({ ...invoke, facts: { fetchedAt: "2026-12-31T08:30:00" } }),
    error: "invalid_message",
  },
  {
    name: "host-held-without-digest",
    layer: "host",
    about: "a held input that does not say which bytes it is",
    bytes: control({
      ...invoke,
      inputs: [{ role: "main", use: "payload", encoding: "identity", delivery: "held", bytes: 15 }],
    }),
    error: "invalid_message",
  },
  {
    name: "host-unknown-member",
    layer: "host",
    about: "a member this version does not define",
    bytes: control({ ...end, final: true }),
    error: "invalid_message",
  },
  {
    name: "json-duplicate-key",
    layer: "host",
    about: "one member named twice",
    bytes: text(`{"type":"credit","invocation":"${INVOCATION}","bytes":1,"bytes":4096}`),
    error: "duplicate_key",
  },
  {
    name: "json-duplicate-escaped-key",
    layer: "host",
    about: "one member named twice, once with an escape",
    bytes: text(`{"type":"credit","invocation":"${INVOCATION}","bytes":1,"\\u0062ytes":4096}`),
    error: "duplicate_key",
  },
  {
    name: "json-unsafe-integer",
    layer: "host",
    about: "an integer beyond 2^53 as a number",
    bytes: text(`{"type":"credit","invocation":"${INVOCATION}","bytes":9007199254740993}`),
    error: "unsafe_number",
  },
  {
    name: "json-overflow",
    layer: "host",
    about: "a number no double holds",
    bytes: text(`{"type":"credit","invocation":"${INVOCATION}","bytes":1e999}`),
    error: "unsafe_number",
  },
  {
    name: "json-nan",
    layer: "host",
    about: "a value JSON does not have",
    bytes: text(`{"type":"credit","invocation":"${INVOCATION}","bytes":NaN}`),
    error: "invalid_json",
  },
  {
    name: "json-invalid-utf8",
    layer: "host",
    about: "a payload that is not UTF-8",
    bytes: frame(CONTROL_FRAME, Buffer.from([0x22, 0xc3, 0x28, 0x22])),
    error: "invalid_utf8",
  },
  {
    name: "json-spaced",
    layer: "host",
    about: "white space, an exponent and a reordered object are the writer's to choose",
    bytes: text(`{ "bytes": 4.096e3, "invocation": "${INVOCATION}", "type": "credit" }`),
    error: null,
  },
  {
    name: "child-full",
    layer: "child",
    about: "two batches, an index and one result",
    bytes: bytes(
      control(need),
      control({ type: "credit", invocation: INVOCATION, bytes: PAYLOAD.length }),
      control(records(0)),
      control(records(1)),
      chunk(INDEX.subarray(0, 6)),
      chunk(INDEX.subarray(6)),
      control(artifact(2)),
      control(done(3, 6)),
    ),
    error: null,
  },
  {
    name: "child-items",
    layer: "child",
    about: "items of an auxiliary operation, sent before all of its body was taken in",
    bytes: bytes(
      control(need),
      control({ ...records(0, "items"), groups: [{ items: [{ direction: "1", kph: 82 }] }] }),
      control({ type: "credit", invocation: INVOCATION, bytes: PAYLOAD.length }),
      control({ ...done(1, 0), facts: {}, skips: {}, counts: { items: 1 } }),
    ),
    exchange: { classes: ["items"] },
    error: null,
  },
  {
    name: "child-warm",
    layer: "child",
    about: "a child that holds every input asks for none",
    bytes: bytes(control({ ...need, digests: [] }), control(done(0, 0))),
    error: null,
  },
  {
    name: "child-plan",
    layer: "child",
    about: "the next requests, what was read of the answer, and what the next round needs",
    bytes: bytes(
      control(need),
      chunk(PROGRESS),
      control({
        ...artifact(0),
        name: "progress",
        digest: sha256(PROGRESS),
        bytes: PROGRESS.length,
      }),
      control({
        ...planned({
          operations: [{ operation: "detail", arguments: { item: "2026p979001" } }],
          read: [{ receipt: 0, publishedAt: "2026-12-31T07:29:00Z" }],
        }),
        seq: 1,
      }),
    ),
    error: null,
  },
  {
    name: "child-plan-refused",
    layer: "child",
    about: "answers the reader cannot use, with the one before them it could",
    bytes: bytes(
      control(need),
      control(planned({ refuse: "the second answer is no index", read: [{ receipt: 0 }] })),
    ),
    error: null,
  },
  {
    name: "child-plan-url",
    layer: "child",
    about: "a plan that names a URL instead of an operation",
    bytes: bytes(
      control(need),
      control(planned({ operations: [{ url: "https://example.org/", arguments: {} }] })),
    ),
    error: "invalid_message",
  },
  {
    name: "child-failed",
    layer: "child",
    about: "a body the child could not read",
    bytes: bytes(control(need), control(failed)),
    error: null,
  },
  {
    name: "child-missing-terminal",
    layer: "child",
    about: "the child ends after its records without a result",
    bytes: bytes(control(need), control(records(0))),
    error: "missing_terminal",
  },
  {
    name: "child-duplicated-batch",
    layer: "child",
    about: "one batch sent twice",
    bytes: bytes(control(need), control(records(0)), control(records(0)), control(done(1, 6))),
    error: "out_of_order",
  },
  {
    name: "child-reordered-batches",
    layer: "child",
    about: "the second batch before the first",
    bytes: bytes(control(need), control(records(1)), control(records(0)), control(done(2, 6))),
    error: "out_of_order",
  },
  {
    name: "child-two-results",
    layer: "child",
    about: "a second result",
    bytes: bytes(control(need), control(done(0, 0)), control(done(1, 0))),
    error: "after_terminal",
  },
  {
    name: "child-trailing-chunk",
    layer: "child",
    about: "bytes after the result",
    bytes: bytes(control(need), control(done(0, 0)), chunk(INDEX)),
    error: "after_terminal",
  },
  {
    name: "child-wrong-invocation",
    layer: "child",
    about: "a batch of another invocation",
    bytes: bytes(control(need), control({ ...records(0), invocation: "7f0b" })),
    error: "wrong_invocation",
  },
  {
    name: "child-second-handshake",
    layer: "child",
    about: "a handshake during an invocation",
    bytes: control({
      type: "ready",
      protocol: PROTOCOL_VERSION,
      artifact: ARTIFACT,
      capabilities: [],
      slots: [],
    }),
    error: "unexpected_message",
  },
  {
    name: "child-unknown-need",
    layer: "child",
    about: "a need of bytes the host never named",
    bytes: control({ ...need, digests: [sha256(INDEX)] }),
    error: "invalid_message",
  },
  {
    name: "child-undeclared-class",
    layer: "child",
    about: "records of a class the slot does not return",
    bytes: bytes(control(need), control(records(0, "situations"))),
    error: "invalid_message",
  },
  {
    name: "child-items-of-a-slot",
    layer: "child",
    about: "items, which only an auxiliary operation answers with, in a decode",
    bytes: bytes(control(need), control(records(0, "items"))),
    error: "invalid_message",
  },
  {
    name: "child-shared-member-repeated",
    layer: "child",
    about: "a record naming a member its group shares",
    bytes: bytes(
      control(need),
      control({ ...records(0), groups: [{ shared: { id: "a" }, items: [{ id: "b" }] }] }),
    ),
    error: "duplicate_key",
  },
  {
    name: "child-count-mismatch",
    layer: "child",
    about: "a result counting more records than arrived",
    bytes: bytes(control(need), control(records(0)), control(done(1, 4))),
    error: "count_mismatch",
  },
  {
    name: "child-artifact-digest",
    layer: "child",
    about: "an artifact whose bytes are not the ones it names",
    bytes: bytes(control(need), chunk(PAYLOAD), control(artifact(0))),
    error: "digest_mismatch",
  },
  {
    name: "child-unclosed-artifact",
    layer: "child",
    about: "a result while an artifact is open",
    bytes: bytes(control(need), chunk(INDEX), control(done(0, 0))),
    error: "unexpected_message",
  },
  {
    name: "child-over-credit",
    layer: "child",
    about: "a second batch without the credit for it",
    bytes: bytes(control(need), control(records(0)), control(records(1))),
    exchange: { windowBytes: 10 },
    error: "over_credit",
  },
  {
    name: "child-too-many-records",
    layer: "child",
    about: "more records than the invocation allows",
    bytes: bytes(control(need), control(records(0))),
    exchange: { records: 2 },
    error: "limit_exceeded",
  },
  {
    name: "child-too-many-bytes",
    layer: "child",
    about: "an answer that weighs more than the invocation allows",
    bytes: bytes(control(need), control(records(0))),
    exchange: { outputBytes: 100 },
    error: "limit_exceeded",
  },
  ...[
    { name: "empty-records", what: "records that hold nothing", answer: EMPTY },
    { name: "own-names", what: "a member name of its own for each record", answer: NAMED },
    { name: "shared-members", what: "members put back on many records", answer: SHARED },
  ].flatMap(({ name, what, answer }): VectorCase[] => [
    {
      name: `child-weight-${name}`,
      layer: "child",
      about: `${what}, and all that is allowed for them`,
      bytes: answer.bytes,
      exchange: { outputBytes: answer.weight },
      error: null,
    },
    {
      name: `child-overweight-${name}`,
      layer: "child",
      about: `${what}, one byte heavier than allowed`,
      bytes: answer.bytes,
      exchange: { outputBytes: answer.weight - 1 },
      error: "limit_exceeded",
    },
  ]),
  {
    name: "child-shares-too-many",
    layer: "child",
    about: "a group that shares more members than a record has",
    bytes: weighed([{ shared: sharing(MAX_SHARED_MEMBERS + 1), items: [{ id: 0 }] }]).bytes,
    error: "invalid_message",
  },
  {
    name: "child-oversized-artifact",
    layer: "child",
    about: "an artifact larger than the invocation allows",
    bytes: bytes(control(need), chunk(INDEX), control(artifact(0))),
    exchange: { artifactBytes: 10 },
    error: "limit_exceeded",
  },
];
