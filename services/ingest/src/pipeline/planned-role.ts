import { type Facts, plannedBy } from "@openconditions/importer-contract";
import {
  type BulletinMessage,
  type PlannedFetch,
  type PlannedRole,
  type PlannedTransport,
  withPlannedTransport,
} from "@openconditions/ingest-framework";
import { slotOf } from "../domains.js";
import type { Answered, PlannedAnswer, PlannedRequest } from "../importers/operations.js";
import { acquire, type OperationPort } from "../importers/plan.js";
import type { ImporterRunner } from "../importers/runner.js";

/** Makes a role's planned requests through the feed's own transport, within their byte budgets. */
class RolePort implements OperationPort {
  /** Every answer so far with what the transport knows of it, in the order asked. */
  readonly answers: { request: PlannedRequest; fetched: PlannedFetch }[] = [];
  readonly #transport: PlannedTransport;
  readonly #limits: { name: string; answerBytes: number; totalBytes: number };
  readonly #at: string;
  #bytes = 0;

  constructor(
    transport: PlannedTransport,
    limits: { name: string; answerBytes: number; totalBytes: number },
    at: string,
  ) {
    this.#transport = transport;
    this.#limits = limits;
    this.#at = at;
  }

  async perform(request: PlannedRequest): Promise<PlannedAnswer> {
    const fetched = await this.#transport.request(request.url);
    const { buffer } = fetched;
    this.#bytes += buffer.length;
    const { name, answerBytes, totalBytes } = this.#limits;
    if (buffer.length > answerBytes || this.#bytes > totalBytes) {
      throw new Error(`${name}: byte budget exceeded`);
    }
    this.answers.push({ request, fetched });
    return { status: 200, body: buffer, fetchedAt: this.#at };
  }
}

/**
 * Acquires one endpoint role by its reader's plan. Its payloads are the
 * messages of its bulletin, each with the identity and the clocks its reader
 * read; what only led to them is archived and counted, not parsed. A plan the
 * reader refuses still hands over what was received.
 */
export function plannedRole(importers: ImporterRunner, facts: Facts): PlannedRole {
  return ({ feed, role, state, fetchFn, redact, signal, onHeldOver }) => {
    const slot = slotOf(feed);
    const acquisition = plannedBy(slot, feed);
    const window = slot.messageWindow;
    if (acquisition === undefined || window?.role !== role) {
      throw new Error(`feed ${feed.id}: format ${slot.id} plans no requests for ${role}`);
    }
    const { name, timeoutSec } = acquisition;
    return withPlannedTransport(
      { feed, role, state, fetchFn, redact, name, timeoutSec, signal },
      async (transport) => {
        const port = new RolePort(transport, acquisition, facts.fetchedAt);
        const received = () =>
          port.answers.map(({ fetched: { payload, buffer } }) => ({ payload, body: buffer }));
        let answers: readonly Answered[];
        try {
          ({ answers } = await acquire(importers, { feed, facts, port, signal: transport.signal }));
        } catch (err) {
          transport.signal.throwIfAborted();
          await onHeldOver?.(received());
          throw err;
        }
        const messages = answers.flatMap((answer, i): BulletinMessage[] => {
          const fetched = port.answers[i]?.fetched;
          if (answer.request.operation !== window.operation || fetched === undefined) return [];
          const { id, publishedAt, expiresAt } = answer.read ?? {};
          if (id === undefined || publishedAt === undefined) {
            throw new Error(`${name}: a message without its identity and clock`);
          }
          return [
            {
              retrieval: {
                ...fetched.payload,
                headers: Object.fromEntries(fetched.headers),
                changed: fetched.changed,
              },
              body: fetched.buffer,
              id,
              publishedAt,
              ...(expiresAt === undefined ? {} : { expiresAt }),
            },
          ];
        });
        const all = received();
        return {
          status: "fetched",
          validatedAtNetwork: true,
          bodyFreshness: port.answers.every(({ fetched }) => fetched.changed) ? "acquired" : "held",
          messages,
          buffers: messages.map(({ body }) => body),
          urls: port.answers
            .filter(({ request }) => request.operation === window.operation)
            .map(({ request }) => request.url),
          payloads: all.map(({ payload }) => payload),
          responses: all.map(({ body }) => body),
          partitions: { succeeded: all.length, failed: 0, total: all.length },
          accept: () => transport.accept(port.answers.map(({ request }) => request.url)),
        };
      },
    );
  };
}
