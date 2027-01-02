import { z } from "zod";
import { factsSchema, instantSchema, roleSchema, sha256Schema, slotKeySchema } from "./facts.js";
import { outputFactsSchema, skipCountsSchema, snapshotInspectionSchema } from "./output.js";
import { PROTOCOL_VERSION, ProtocolError } from "./protocol.js";
import { DECODE_MODES, RESULT_CLASSES } from "./slots.js";

const count = z.int().nonnegative();
const invocation = z.string().min(1).max(64);
const decoder = z.string().min(1).max(64);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** An object whose members the host validates elsewhere. */
const looseObject = z.custom<Record<string, unknown>>(isRecord, "an object is expected");

/** What a child can do beyond decoding held payloads; a host refuses one it does not support. */
export const CAPABILITIES = [
  "status",
  "stream",
  "reference",
  "plan",
  "state",
  "auxiliary",
] as const;

export type Capability = (typeof CAPABILITIES)[number];

/** The state versions a reader writes and reads: what decides whether it may take over from another. */
const servedStateSchema = z.strictObject({
  version: z.int().positive(),
  reads: z.array(z.int().positive()).min(1),
});

/** A slot a child serves, with its modes and the reference decoders it brings. */
export const servedSlotSchema = z.strictObject({
  slot: slotKeySchema,
  modes: z.array(z.enum(DECODE_MODES)),
  decoders: z.array(decoder),
  plan: z.boolean(),
  state: servedStateSchema.optional(),
});

export type ServedSlot = z.infer<typeof servedSlotSchema>;

/** The auxiliary operations a child serves, by key. Absent when there are none. */
export const servedAuxiliarySchema = z.array(slotKeySchema).min(1).optional();

/** What a child's slots and auxiliary operations require of a host. */
export function capabilitiesOf(
  slots: readonly ServedSlot[],
  auxiliary: readonly string[] = [],
): Capability[] {
  const modes = new Set<string>(slots.flatMap((slot) => slot.modes));
  return CAPABILITIES.filter((capability) => {
    switch (capability) {
      case "plan":
        return slots.some((slot) => slot.plan);
      case "state":
        return slots.some((slot) => slot.state !== undefined);
      case "auxiliary":
        return auxiliary.length > 0;
      default:
        return modes.has(capability);
    }
  });
}

/**
 * The ceilings of one invocation, in bytes unless said otherwise, each of all
 * of it together. {@link InputBudget} says how the two of its inputs count.
 */
export const invocationLimitsSchema = z.strictObject({
  /** Input bodies as sent. */
  inputBytes: z.int().positive(),
  /** Inputs after their encoding is undone. */
  decodedBytes: z.int().positive(),
  /** What the host may come to hold of the answer's messages, as {@link WEIGHT} counts them. */
  outputBytes: z.int().positive(),
  /** Records of all classes together, by number. */
  records: z.int().positive(),
  /** Any one artifact. */
  artifactBytes: z.int().positive(),
});

export type InvocationLimits = z.infer<typeof invocationLimitsSchema>;

const inputBase = {
  role: roleSchema,
  /**
   * What the body is to the decode: a payload of its role, a reference table
   * an earlier decode compiled, the status index of the last full decode, the
   * slot's state, or what the plan's previous round carried forward.
   */
  use: z.enum(["payload", "reference", "status-index", "state", "progress"]),
  /** The decoder of a reference role. */
  decoder: decoder.optional(),
  encoding: z.enum(["identity", "gzip"]),
  /** The request URL without credentials. */
  url: z.string().optional(),
  fetchedAt: instantSchema.optional(),
};

/**
 * One body of an invocation. The host holds a `held` one whole and names it by
 * the digest of the bytes it would send; a `stream` arrives while it is read,
 * so its digest follows it.
 */
export const inputSchema = z.discriminatedUnion("delivery", [
  z.strictObject({
    ...inputBase,
    delivery: z.literal("held"),
    digest: sha256Schema,
    bytes: count,
    /** The body's size once decoded, where the host knows it. */
    decodedBytes: count.optional(),
  }),
  z.strictObject({ ...inputBase, delivery: z.literal("stream") }),
]);

export type InvocationInput = z.infer<typeof inputSchema>;

const argumentsSchema = z.record(z.string(), z.union([z.string(), z.int()]));

/** A request a `plan` asks the host to make: the id of a declared operation and its arguments. */
export const plannedOperationSchema = z.strictObject({
  operation: z.string().min(1).max(64),
  arguments: argumentsSchema,
});

export type PlannedOperation = z.infer<typeof plannedOperationSchema>;

/** How one planned request ended, for the next `plan`. */
export const receiptSchema = z.strictObject({
  ...plannedOperationSchema.shape,
  /** The HTTP status the host accepted as the answer. */
  status: z.int().min(100).max(599),
  /** The place of the answer's body among the inputs; absent when it had none. */
  input: count.optional(),
  fetchedAt: instantSchema,
});

export type Receipt = z.infer<typeof receiptSchema>;

/**
 * What a reader says of an answer it read whole. The answer has to have it as a
 * word of its own, a clock as an instant with its offset: the host looks.
 */
export const readAnswerSchema = z.strictObject({
  /** The answer's place among the receipts of the round. */
  receipt: count,
  /** The publisher's own id of the message it holds. */
  id: z.string().min(1).max(1024).optional(),
  /** The publisher's clock of it. */
  publishedAt: instantSchema.optional(),
  /** The latest instant anything in it stays in force. */
  expiresAt: instantSchema.optional(),
});

export type ReadAnswer = z.infer<typeof readAnswerSchema>;

/**
 * The answers of the round the reader read whole, which the host may keep;
 * absent, all of them, or none where the plan refuses.
 */
const read = z.array(readAnswerSchema).max(65_536).optional();

/** The next requests, the end of them, or why the answers so far cannot be used. */
export const planStepSchema = z.union([
  z.strictObject({
    finish: z.literal(true),
    read,
    /**
     * What the publisher lists and the plan left out on purpose, for an operator
     * to read. Only the plan of a bulletin may say so, or of a session that ends
     * nothing for its absence: what it did ask for is whole, and the host shows
     * beside it that it is not all there is.
     */
    lacks: z.string().min(1).max(1024).optional(),
  }),
  z.strictObject({ operations: z.array(plannedOperationSchema).min(1).max(1024), read }),
  z.strictObject({ refuse: z.string().min(1).max(4096), read }),
]);

export type PlanStep = z.infer<typeof planStepSchema>;

const helloSchema = z.strictObject({
  type: z.literal("hello"),
  protocol: z.literal(PROTOCOL_VERSION),
  /** The digest the host verified and expects to be running. */
  artifact: sha256Schema,
  limits: z.strictObject({
    controlBytes: z.int().positive(),
    chunkBytes: z.int().positive(),
    windowBytes: z.int().positive(),
  }),
});

const invokeBase = {
  type: z.literal("invoke"),
  invocation,
  slot: slotKeySchema,
  /** The feed's public definition; never a credential, a header or a request body. */
  feed: looseObject,
  facts: factsSchema,
  inputs: z.array(inputSchema).max(65_536),
  /**
   * The state the inputs carry: its version, the revision a proposal replaces,
   * and the poll it is of.
   */
  state: z
    .strictObject({ version: z.int().positive(), revision: z.string(), asOf: instantSchema })
    .optional(),
  limits: invocationLimitsSchema,
  /** When the host stops waiting and ends the child. */
  deadline: instantSchema,
};

const invokeSchema = z.discriminatedUnion("operation", [
  z.strictObject({
    ...invokeBase,
    operation: z.literal("decode"),
    mode: z.enum(DECODE_MODES),
    /**
     * The payload roles this decode is given. One without an input answered
     * nothing, which a reader may tell from a role the feed does not have.
     */
    roles: z.array(roleSchema).max(256),
    /** The table to compile, in `reference` mode. */
    decoder: decoder.optional(),
    /** Every answer of the poll's plan, in the order asked, where one acquired it. */
    receipts: z.array(receiptSchema).max(65_536).optional(),
  }),
  z.strictObject({
    ...invokeBase,
    operation: z.literal("plan"),
    /** The answers since the previous round; what it learned before those is its progress. */
    receipts: z.array(receiptSchema).max(65_536),
  }),
  z.strictObject({
    type: z.literal("invoke"),
    invocation,
    operation: z.literal("auxiliary"),
    /** The operation, by its key: `roads/osm-extract-ways`. */
    auxiliary: slotKeySchema,
    arguments: argumentsSchema,
    /** The one body it reads. */
    inputs: z.array(inputSchema).length(1),
    limits: invocationLimitsSchema,
    deadline: instantSchema,
  }),
]);

export type Invoke = z.infer<typeof invokeSchema>;

/** Closes the chunks sent since the previous `end`: the body of one input. */
const endSchema = z.strictObject({
  type: z.literal("end"),
  invocation,
  /** The input's place in the invocation. */
  input: count,
  digest: sha256Schema,
  bytes: count,
});

const creditSchema = z.strictObject({
  type: z.literal("credit"),
  invocation,
  bytes: z.int().positive(),
});

/**
 * The host has the child's `done` or `failed` and sends nothing more of the
 * invocation, be it in the middle of a body.
 */
const settleSchema = z.strictObject({ type: z.literal("settle"), invocation });

/** What a host sends. */
export const hostMessageSchema = z.discriminatedUnion("type", [
  helloSchema,
  invokeSchema,
  endSchema,
  creditSchema,
  settleSchema,
]);

export type HostMessage = z.infer<typeof hostMessageSchema>;

/**
 * What a native child gave up before it read its first byte. The host asks the
 * kernel for what the kernel reports, so this alone proves nothing.
 */
const containmentSchema = z.strictObject({
  noNewPrivileges: z.literal(true),
  /** A filter that ends the process on any system call beyond the few it needs. */
  seccomp: z.literal(true),
  /** The Landlock version enforced as well; 0 on a kernel without it. */
  landlock: count,
});

const readySchema = z.strictObject({
  type: z.literal("ready"),
  protocol: z.literal(PROTOCOL_VERSION),
  /** The digest of the bytes the child runs, as it reads them itself. */
  artifact: sha256Schema,
  capabilities: z.array(z.enum(CAPABILITIES)),
  slots: z.array(servedSlotSchema),
  auxiliary: servedAuxiliarySchema,
  /** What a native child runs under; a host takes no such child without it. */
  containment: containmentSchema.optional(),
});

export type Ready = z.infer<typeof readySchema>;

/** The held inputs whose bodies the child lacks, in the order it wants them. */
const needSchema = z.strictObject({
  type: z.literal("need"),
  invocation,
  digests: z.array(sha256Schema),
});

/** Numbers the results of an invocation from 0, so a repeated or lost one shows. */
const seq = count;

/**
 * Records of one class, or the items of an auxiliary operation. A record of a
 * group has the group's `shared` members and its own; it names none of the
 * shared ones again.
 */
const recordsSchema = z.strictObject({
  type: z.literal("records"),
  invocation,
  seq,
  class: z.enum(RESULT_CLASSES),
  groups: z.array(
    z.strictObject({ shared: looseObject.optional(), items: z.array(looseObject).min(1) }),
  ),
});

export type RecordsMessage = z.infer<typeof recordsSchema>;

export const ARTIFACT_NAMES = ["status-index", "reference", "state", "progress"] as const;

export type ArtifactName = (typeof ARTIFACT_NAMES)[number];

/** Closes the chunks sent since the previous `artifact`: one opaque result the host keeps by digest. */
const artifactSchema = z.strictObject({
  type: z.literal("artifact"),
  invocation,
  seq,
  name: z.enum(ARTIFACT_NAMES),
  digest: sha256Schema,
  bytes: z.int().positive(),
});

const doneSchema = z.strictObject({
  type: z.literal("done"),
  invocation,
  seq,
  facts: outputFactsSchema,
  /** The records sent, by class; a class with none is absent. */
  counts: z.partialRecord(z.enum(RESULT_CLASSES), z.int().positive()),
  skips: skipCountsSchema,
  inspection: snapshotInspectionSchema.optional(),
  /** The version of the proposed state, sent as the `state` artifact, and the revision it replaces. */
  state: z.strictObject({ version: z.int().positive(), base: z.string().optional() }).optional(),
  plan: planStepSchema.optional(),
});

export type Done = z.infer<typeof doneSchema>;

/**
 * Where a decode failed: reading the bodies it was sent, or making records of
 * them. The host treats the first as a payload that did not arrive usable.
 */
export const FAILURE_STAGES = ["input", "decode"] as const;

export type FailureStage = (typeof FAILURE_STAGES)[number];

const failedSchema = z.strictObject({
  type: z.literal("failed"),
  invocation,
  seq,
  stage: z.enum(FAILURE_STAGES),
  message: z.string().max(4096),
  /** As in the facts of a decode that succeeded: a reader may refuse a payload for this very reason. */
  referenceOutdated: z.array(roleSchema).optional(),
});

/**
 * The child has read up to the `settle`, and this is its last frame of the
 * invocation: what it sent before makes up its answer, and any byte after it,
 * before the next `invoke`, ends it.
 */
const settledSchema = z.strictObject({ type: z.literal("settled"), invocation });

/** What a child sends. */
export const childMessageSchema = z.discriminatedUnion("type", [
  readySchema,
  needSchema,
  creditSchema,
  recordsSchema,
  artifactSchema,
  doneSchema,
  failedSchema,
  settledSchema,
]);

export type ChildMessage = z.infer<typeof childMessageSchema>;

function checked<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const [issue] = result.error.issues;
  const at = issue === undefined ? "" : ` at ${issue.path.join(".") || "its root"}`;
  throw new ProtocolError("invalid_message", `the message is not valid${at}: ${issue?.message}`);
}

/** A decoded control payload as a host's message; throws a {@link ProtocolError}. */
export const hostMessage = (value: unknown): HostMessage => checked(hostMessageSchema, value);

/** A decoded control payload as a child's message; throws a {@link ProtocolError}. */
export const childMessage = (value: unknown): ChildMessage => checked(childMessageSchema, value);
