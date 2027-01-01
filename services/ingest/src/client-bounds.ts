import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { answerBytes, answerDeadlineMs, BYTES_PER_TOKEN, MOST_WAITING } from "./api/bounds.js";
import { scopeOf } from "./api/scope.js";
import { Gate } from "./on-demand/gate.js";
import { clientKey, type RateLimiter } from "./rate-limit.js";

/** One request's place among those of its client that are worked on. */
export interface Turn {
  /** Gives the place back, once. */
  leave(): void;
  aside<T>(wait: () => Promise<T>): Promise<T>;
}

const turns = new WeakMap<FastifyRequest, Turn>();

/**
 * Waits for something outside this service (a publisher) without keeping the
 * place of its request, which the client's others can take meanwhile.
 */
export const aside = <T>(req: FastifyRequest, wait: () => Promise<T>): Promise<T> =>
  turns.get(req)?.aside(wait) ?? wait();

/** A place in `gate` until it is given back; undefined once `gone` ended the wait for one. */
const placeIn = (gate: Gate, gone: AbortSignal) =>
  new Promise<(() => void) | undefined>((resolve) => {
    void gate
      .run(gone, () => new Promise<void>((leave) => resolve(leave)))
      .then(() => resolve(undefined));
  });

/** The requests of each client: a few worked on at a time, and the next ones in line. */
export class Lines {
  readonly #clients = new Map<string, { gate: Gate; requests: number }>();

  constructor(private readonly atWork: number) {}

  /** Undefined where its line is full, and "gone" where the client did not wait. */
  async enter(key: string, gone: AbortSignal): Promise<Turn | "gone" | undefined> {
    const client = this.#clients.get(key) ?? { gate: new Gate(this.atWork), requests: 0 };
    if (client.requests >= MOST_WAITING) return undefined;
    this.#clients.set(key, client);
    client.requests++;
    let place = await placeIn(client.gate, gone);
    let left = false;
    const leave = () => {
      place?.();
      if (left) return;
      left = true;
      if (--client.requests === 0) this.#clients.delete(key);
    };
    if (place === undefined) {
      leave();
      return "gone";
    }
    return {
      leave,
      aside: async (wait) => {
        place?.();
        place = undefined;
        try {
          return await wait();
        } finally {
          const again = await placeIn(client.gate, gone);
          // It may have been answered, or its client gone, while it waited.
          if (left) again?.();
          else place = again;
        }
      },
    };
  }
}

/** The answers still being written, which are held in memory until their clients took them. */
class Outgoing {
  #bytes = 0;
  readonly #clients = new Map<string, number>();

  constructor(private readonly most: number) {}

  /** Whether an answer fits; one that is alone always does. The operator's have no client. */
  take(client: string | undefined, bytes: number): boolean {
    const own = client === undefined ? 0 : (this.#clients.get(client) ?? 0);
    const fits =
      (own === 0 || own + bytes <= this.most / 4) &&
      (this.#bytes === 0 || this.#bytes + bytes <= this.most);
    if (!fits) return false;
    this.#bytes += bytes;
    if (client !== undefined) this.#clients.set(client, own + bytes);
    return true;
  }

  give(client: string | undefined, bytes: number): void {
    this.#bytes -= bytes;
    if (client === undefined) return;
    const own = (this.#clients.get(client) ?? 0) - bytes;
    if (own > 0) this.#clients.set(client, own);
    else this.#clients.delete(client);
  }
}

/** Runs `done` once the answer went out or its connection ended, whichever is first. */
function onceOver(reply: FastifyReply, done: () => void): void {
  let over = false;
  const end = () => {
    if (over) return;
    over = true;
    done();
  };
  reply.raw.once("finish", end);
  reply.raw.once("close", end);
}

/**
 * Holds every client to what `api/bounds.ts` says of one: how many of its requests are
 * worked on at once, how much of its answers may wait to be written, and how fast
 * it has to take them in. Register it after the scope and the rate limit, whose
 * refusals cost no place. The operator's requests need none.
 */
export function registerClientBounds(
  app: FastifyInstance,
  options: {
    limiter: RateLimiter;
    /** Requests of one client worked on at a time. */
    atWork: number;
    /** What all answers being written may hold; default {@link answerBytes}. */
    answerBytes?: number;
  },
): void {
  const { limiter } = options;
  const lines = new Lines(options.atWork);
  const outgoing = new Outgoing(options.answerBytes ?? answerBytes());
  const isPublic = (req: FastifyRequest) => scopeOf(req) === "public";

  app.addHook("onRequest", async (req, reply) => {
    const route = req.routeOptions.url;
    // A stream is a connection that stays, and has a number of its own.
    if (!isPublic(req) || route === "/status" || route === "/stream") return;
    const gone = new AbortController();
    onceOver(reply, () => {
      gone.abort();
      turns.get(req)?.leave();
    });
    const turn = await lines.enter(clientKey(req), gone.signal);
    if (turn === "gone") return reply.hijack();
    if (turn === undefined) {
      reply.header("Retry-After", "1");
      return reply.status(429).send({ error: "Too many requests at once", retryAfter: 1 });
    }
    turns.set(req, turn);
  });

  app.addHook("onSend", async (req, reply, payload) => {
    // What is left is writing: it takes memory, not the database or this thread.
    turns.get(req)?.leave();
    const bytes =
      typeof payload === "string"
        ? Buffer.byteLength(payload)
        : Buffer.isBuffer(payload)
          ? payload.length
          : 0;
    if (bytes === 0) return payload;
    const client = isPublic(req) ? clientKey(req) : undefined;
    if (client !== undefined) limiter.charge(client, Math.floor(bytes / BYTES_PER_TOKEN));
    if (!outgoing.take(client, bytes)) {
      reply.code(503).removeHeader("Content-Length");
      reply.header("Retry-After", "10").header("Cache-Control", "no-store");
      reply.header("Content-Type", "application/json; charset=utf-8");
      return JSON.stringify({ error: "too many answers are still being written" });
    }
    const deadline = setTimeout(() => reply.raw.destroy(), answerDeadlineMs(bytes)).unref();
    onceOver(reply, () => {
      clearTimeout(deadline);
      outgoing.give(client, bytes);
    });
    return payload;
  });
}
