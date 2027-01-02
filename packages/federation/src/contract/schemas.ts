import { z } from "zod";
import { CONTRACT_MESSAGES, MESSAGE_MAX_BYTES } from "./messages.js";
import { PROTOCOL_VERSION } from "./selection.js";

/** The name of a message of the pull contract, which is its `type`. */
export type ContractMessage = keyof typeof CONTRACT_MESSAGES;

/**
 * The JSON Schema of each message of the contract, derived from the schemas
 * this build checks with. What JSON Schema cannot say (that an area's south
 * lies below its north, that a page either goes on or ends) is in the prose
 * and in the test vectors.
 */
export function contractSchemas(): Map<ContractMessage, Record<string, unknown>> {
  return new Map(
    Object.entries(CONTRACT_MESSAGES).map(([name, message]) => [
      name as ContractMessage,
      {
        ...(z.toJSONSchema(message, { io: "input" }) as Record<string, unknown>),
        title: name,
        "x-openconditions-protocol": PROTOCOL_VERSION,
        "x-openconditions-max-bytes": MESSAGE_MAX_BYTES[name as ContractMessage],
      },
    ]),
  );
}
