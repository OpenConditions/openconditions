import { FEDERATION_JSON, type InstanceKey, signMessage } from "@openconditions/federation";
import type { FastifyReply, FastifyRequest } from "fastify";
import { headerStrings, type MeteredPeerRouteContext } from "./peer-request.js";

export interface SignedReadContext extends MeteredPeerRouteContext {
  /** Loads the newest active signing key, rotating when needed. */
  signingKey: () => Promise<InstanceKey>;
}

/** Sends `message` signed and bound to the request it answers. */
export async function sendSigned(
  ctx: SignedReadContext,
  req: FastifyRequest,
  reply: FastifyReply,
  status: number,
  message: unknown,
) {
  const key = await ctx.signingKey();
  const body = Buffer.from(JSON.stringify(message));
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
  return reply.status(status).headers(signed.headers).send(body);
}
