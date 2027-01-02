import { type Facts, plannedBy } from "@openconditions/importer-contract";
import {
  type BulletinMessage,
  type PlannedRole,
  type PortAnswer,
  withPlannedPort,
} from "@openconditions/ingest-framework";
import { slotOf } from "../domains.js";
import type { Answered } from "../importers/operations.js";
import { acquire } from "../importers/plan.js";
import type { ImporterRunner } from "../importers/runner.js";

/**
 * Acquires one endpoint role by its reader's plan. Its payloads are the
 * messages of its bulletin, each with the identity and the clocks its reader
 * read; what only led to them is archived and counted, not parsed. A plan the
 * reader refuses still hands over what was received.
 */
export function plannedRole(importers: ImporterRunner, facts: Facts): PlannedRole {
  return ({ onHeldOver, ...context }) => {
    const { feed, role } = context;
    const slot = slotOf(feed);
    const acquisition = plannedBy(slot, feed);
    const window = slot.messageWindow;
    if (acquisition === undefined || window?.role !== role) {
      throw new Error(`feed ${feed.id}: format ${slot.id} plans no requests for ${role}`);
    }
    return withPlannedPort(context, acquisition, async (port, store, signal) => {
      const bodyOf = ({ body }: PortAnswer) => body ?? Buffer.alloc(0);
      const received = () =>
        port.answers.map((answer) => ({ payload: port.payloadOf(answer), body: bodyOf(answer) }));
      let answers: readonly Answered[];
      let lacks: string | undefined;
      try {
        ({ answers, lacks } = await acquire(importers, { feed, facts, port, signal }));
      } catch (err) {
        signal.throwIfAborted();
        await onHeldOver?.(received());
        throw err;
      }
      const ofWindow = ({ request }: PortAnswer) => request.operation === window.operation;
      const messages = port.answers.flatMap((answer, i): BulletinMessage[] => {
        if (!ofWindow(answer)) return [];
        const { id, publishedAt, expiresAt } = answers[i]?.read ?? {};
        if (id === undefined || publishedAt === undefined) {
          throw new Error(`${acquisition.name}: a message without its identity and clock`);
        }
        return [
          {
            retrieval: {
              ...port.payloadOf(answer),
              headers: Object.fromEntries(answer.headers),
              changed: answer.changed,
            },
            body: bodyOf(answer),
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
        messages,
        ...(lacks === undefined ? {} : { lacks }),
        buffers: messages.map(({ body }) => body),
        urls: port.answers.filter(ofWindow).map(({ request }) => request.url),
        payloads: all.map(({ payload }) => payload),
        responses: all.map(({ body }) => body),
        partitions: { succeeded: all.length, failed: 0, total: all.length },
        accept: () => store?.accept(port.answers.map(({ request }) => request.url)),
      };
    });
  };
}
