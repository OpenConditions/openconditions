/** What of a Fastify server its end needs. */
interface ClosingServer {
  close(): Promise<unknown>;
  server: {
    keepAliveTimeout: number;
    keepAliveTimeoutBuffer?: number;
    closeAllConnections(): void;
  };
}

/** How long answers under way may still take once their service is told to end. */
const ANSWERS_WITHIN_MS = 3_000;

/**
 * Closes a server: it takes no more requests and answers those under way. A
 * connection is kept for no further request after its answer, and one whose
 * client leaves the answer unread is cut after `withinMs`, so neither holds the
 * end up.
 */
export async function closeServer(
  app: ClosingServer,
  withinMs: number = ANSWERS_WITHIN_MS,
): Promise<void> {
  // Read as an answer ends: 0 would keep its connection for ever.
  app.server.keepAliveTimeout = 1;
  app.server.keepAliveTimeoutBuffer = 0;
  const late = setTimeout(() => app.server.closeAllConnections(), withinMs);
  try {
    await app.close();
  } finally {
    clearTimeout(late);
  }
}
