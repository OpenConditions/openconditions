import type { FastifyRequest } from "fastify";

/**
 * What the request log says of a request: what was asked for, never where it
 * was looked for or by whom. A query holds the map area somebody looks at, a path
 * can end in the id of a record near them, and an address names them, so none of
 * these is written down.
 */
export const requestLog = {
  serializers: {
    req: (req: FastifyRequest) => ({ method: req.method, route: req.routeOptions?.url ?? "none" }),
  },
};
