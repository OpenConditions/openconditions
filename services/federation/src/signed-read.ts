import {
  type ContractMessage,
  FEDERATION_JSON,
  type GrantsAnswer,
  type InstanceKey,
  MESSAGE_MAX_BYTES,
  reserveDelivery,
  signMessage,
} from "@openconditions/federation";
import type { FastifyReply, FastifyRequest } from "fastify";
import { headerStrings, type MeteredPeerRouteContext } from "./peer-request.js";

export interface SignedReadContext extends MeteredPeerRouteContext {
  /** Loads the newest active signing key, rotating when needed. */
  signingKey: () => Promise<InstanceKey>;
}

/**
 * Sends `message` signed and bound to the request it answers. One larger than
 * its kind may be is never sent: its receiver would read no further and count
 * it as a fault.
 */
export async function sendSigned(
  ctx: SignedReadContext,
  req: FastifyRequest,
  reply: FastifyReply,
  status: number,
  message: GrantsAnswer | { type: Exclude<ContractMessage, "GrantsAnswer"> },
  valid: () => Promise<boolean>,
) {
  const body = Buffer.from(JSON.stringify(message));
  if (body.byteLength > MESSAGE_MAX_BYTES[message.type]) {
    throw new Error(`a ${message.type} of ${body.byteLength} bytes is larger than one may be`);
  }
  const key = await ctx.signingKey();
  const answered = {
    method: req.method,
    url: `${ctx.baseUrl}${req.url}`,
    headers: headerStrings(req.headers),
  };
  const signed = await signMessage({
    ...answered,
    headers: { "content-type": FEDERATION_JSON },
    body,
    keyId: key.keyId,
    privateKey: key.privateKey,
    isResponse: true,
    status,
    request: answered,
  });
  // A refusal can withdraw earlier generations. A batch that also grants
  // anything is still an ordinary data response.
  const control =
    ["ChecksAnswer", "GrantRefusal", "ControlsPage"].includes(message.type) ||
    (message.type === "GrantsAnswer" &&
      message.results.length > 0 &&
      message.results.every((result) => "refused" in result));
  if (!(await reserveDelivery(ctx.sql, body.byteLength, control ? "control" : "data"))) {
    return reply
      .status(429)
      .header("Retry-After", "300")
      .send({ error: "peer delivery budget reached" });
  }
  if (!(await valid()))
    return reply
      .status(503)
      .header("Retry-After", "1")
      .send({ error: "publication changed, retry" });
  return reply.status(status).headers(signed.headers).send(body);
}
