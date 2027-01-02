/** What of a Fastify request the log reads. */
interface LoggedRequest {
  method: string;
  routeOptions?: { url?: string | undefined };
}

/**
 * What a service's request log says of a request: what was asked for, never
 * where it was looked for or by whom. A query holds the map area somebody looks
 * at, a path can end in the id of a record near them, and an address names them,
 * so none of these is written down.
 */
export const requestLog = {
  serializers: {
    req: (req: LoggedRequest) => ({ method: req.method, route: req.routeOptions?.url ?? "none" }),
  },
};

interface NotFoundReply {
  code(status: 404): { send(body: { error: string }): unknown };
}

/**
 * Answers a request of no route. Fastify's own answer writes the whole URL of the
 * request into the log and back to the caller.
 */
export const answerNotFound = (_req: unknown, reply: NotFoundReply) =>
  reply.code(404).send({ error: "not found" });
