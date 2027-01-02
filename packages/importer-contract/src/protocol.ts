/** The version both sides name in the handshake; any other is refused. */
export const PROTOCOL_VERSION = 1;

/** Frame limits, checked against the header before anything is allocated. */
export const MAX_CONTROL_BYTES = 16 * 1024 * 1024;
export const MAX_CHUNK_BYTES = 1024 * 1024;

/** How deep the values of a message may nest: deeper than any record or feed definition does. */
export const MAX_JSON_DEPTH = 64;

/**
 * The credit each side starts an invocation with, in payload bytes. A side may
 * send a credited frame while its balance is positive, and the frame may take
 * the balance below zero, so what is in flight never exceeds the window and
 * one frame.
 */
export const WINDOW_BYTES = 8 * 1024 * 1024;

/**
 * What a control payload counts for beside its own length, in bytes: about the
 * memory a host needs for what it reads from it. A dozen bytes of text may make
 * an object of two hundred, so the length alone says little.
 */
export const WEIGHT = {
  /** Each `{` and `[`. */
  container: 64,
  /** Each `,` and `:`. */
  separator: 16,
  /** Each member name that occurs for the first time in an answer. */
  name: 256,
  /** Each shared member put back on a record. */
  shared: 16,
} as const;

/** The most members the records of a group may share; no record has that many of its own. */
export const MAX_SHARED_MEMBERS = 64;

/** Why a byte stream or a message is refused; part of the shared vectors. */
export type ProtocolErrorCode =
  | "oversized_frame"
  | "unknown_frame_kind"
  | "empty_frame"
  | "truncated_frame"
  | "invalid_utf8"
  | "invalid_json"
  | "duplicate_key"
  | "unsafe_number"
  | "invalid_message"
  | "wrong_invocation"
  | "out_of_order"
  | "unexpected_message"
  | "after_terminal"
  | "incomplete_input"
  | "missing_terminal"
  | "over_credit"
  | "limit_exceeded"
  | "digest_mismatch"
  | "count_mismatch";

/** One side broke the protocol: the invocation it belongs to is rejected whole. */
export class ProtocolError extends Error {
  constructor(
    readonly code: ProtocolErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ProtocolError";
  }
}
