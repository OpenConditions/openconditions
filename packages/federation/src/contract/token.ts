import { SECRET_IV_BYTES, SECRET_TAG_BYTES, type SecretsKey } from "@openconditions/core/server";
import type { RecordClass } from "@openconditions/model";
import { z } from "zod";

/**
 * The publisher's own notes on a walk, handed to the subscriber to bring back:
 * the publisher keeps nothing of a walk, and pins no transaction for one. A
 * token is sealed, so it says nothing of the source's other rows, and it is
 * bound to the grant, its generation, the source's epoch and the selection,
 * so it opens for no other.
 */

const Position = z.int().min(0);
/** The highest row position of each class walked: rows past it came later. */
const Fence = z.partialRecord(z.enum(["feature", "situation", "observation", "offer"]), Position);
export type Fence = Partial<Record<RecordClass, number>>;

const Confirmed = z.array(z.tuple([z.string(), z.int().min(0), z.string()]));

const Base = z.strictObject({
  /** The version the finished walk began at. */
  version: z.int().min(0),
  fence: Fence,
  /** When that walk began, by the publisher's clock. */
  at: z.string(),
  /** When its answer changes though nothing is written; null for never. */
  boundary: z.string().nullable(),
  /** The walk found no record of the grant at all. */
  empty: z.boolean(),
});
export type WalkBase = z.output<typeof Base>;

const Next = z.strictObject({
  /** The walk's name, given by the subscriber. */
  walk: z.string(),
  /** The page the token asks for. */
  page: z.int().min(2),
  base: Base.nullable(),
  start: z.strictObject({
    version: z.int().min(0),
    fence: Fence,
    at: z.string(),
    /** What was confirmed when the walk began: later polls are not covered by it. */
    polledAt: z.string().nullable(),
    confirmed: Confirmed,
  }),
  class: z.enum(["feature", "situation", "observation", "offer"]),
  after: Position,
  boundary: z.string().nullable(),
  empty: z.boolean(),
});
export type WalkNext = z.output<typeof Next>;

const SHAPES = { base: Base, next: Next } as const;
type Kind = keyof typeof SHAPES;
type Value<K extends Kind> = z.output<(typeof SHAPES)[K]>;

/** What a token opens for. */
export interface TokenBinding {
  grant: string;
  generation: number;
  epoch: string;
  selectionHash: string;
}

const placeOf = (kind: Kind, b: TokenBinding) => ({
  table: "federation_grant",
  column: `${kind}_token`,
  row: JSON.stringify([b.grant, b.generation, b.epoch, b.selectionHash]),
});

const keyOf = (key: SecretsKey, b: TokenBinding) => key.derive(`federation-token:${b.grant}`);

/** Seals a walk's notes for the subscriber to bring back. */
export function sealToken<K extends Kind>(
  key: SecretsKey,
  kind: K,
  binding: TokenBinding,
  value: Value<K>,
): string {
  const sealed = keyOf(key, binding).seal(JSON.stringify(value), placeOf(kind, binding));
  return Buffer.concat([sealed.iv, sealed.tag, sealed.ciphertext]).toString("base64url");
}

/** Opens a token; undefined for one of another grant, generation, epoch, selection or kind. */
export function openToken<K extends Kind>(
  key: SecretsKey,
  kind: K,
  binding: TokenBinding,
  token: string,
): Value<K> | undefined {
  const bytes = Buffer.from(token, "base64url");
  if (bytes.length <= SECRET_IV_BYTES + SECRET_TAG_BYTES) return undefined;
  try {
    const text = keyOf(key, binding).openText(
      {
        iv: bytes.subarray(0, SECRET_IV_BYTES),
        tag: bytes.subarray(SECRET_IV_BYTES, SECRET_IV_BYTES + SECRET_TAG_BYTES),
        ciphertext: bytes.subarray(SECRET_IV_BYTES + SECRET_TAG_BYTES),
      },
      placeOf(kind, binding),
    );
    return SHAPES[kind].parse(JSON.parse(text)) as Value<K>;
  } catch {
    return undefined;
  }
}
