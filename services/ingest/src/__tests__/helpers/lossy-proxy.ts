/**
 * A PostgreSQL server as a process sees it whose connection breaks at the worst
 * moment: between a `COMMIT` and its answer. Test-only.
 */
import { connect, createServer, type Socket } from "node:net";

/** What becomes of the next commit: taken by the server and not answered, or never delivered. */
type Loss = "answer" | "commit";

export interface LossyProxy {
  url: string;
  /**
   * Breaks the connection of the next commit that is sent, of a transaction that
   * sent `after` first where that is given, and resolves once it did.
   */
  loseNext(loss: Loss, after?: RegExp): Promise<void>;
  close(): Promise<void>;
}

export async function lossyProxy(databaseUrl: string): Promise<LossyProxy> {
  const target = new URL(databaseUrl);
  const sockets = new Set<Socket>();
  let armed: { loss: Loss; after: RegExp | undefined; lost: () => void } | undefined;
  const server = createServer((client) => {
    const upstream = connect(Number(target.port || 5432), target.hostname);
    let silenced: (() => void) | undefined;
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on("error", () => {});
      socket.on("close", () => sockets.delete(socket));
    }
    client.on("data", (data) => {
      const sent = data.toString("latin1");
      if (armed?.after?.test(sent)) armed.after = undefined;
      if (armed === undefined || armed.after !== undefined || !/\bcommit\0/i.test(sent)) {
        upstream.write(data);
        return;
      }
      const { loss, lost } = armed;
      armed = undefined;
      if (loss === "commit") {
        // The server waits on a transaction nobody will end.
        client.destroy();
        lost();
        return;
      }
      silenced = lost;
      upstream.write(data);
    });
    upstream.on("data", (data) => {
      if (silenced === undefined) {
        client.write(data);
        return;
      }
      client.destroy();
      upstream.destroy();
      silenced();
      silenced = undefined;
    });
    client.on("close", () => {
      // Left open where the commit never came: that is what the server sees.
      if (!client.destroyed) upstream.end();
    });
    client.on("end", () => upstream.end());
    upstream.on("close", () => client.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  const url = new URL(databaseUrl);
  url.hostname = "127.0.0.1";
  url.port = String(address.port);
  return {
    url: url.toString(),
    loseNext: (loss, after) =>
      new Promise((resolve) => {
        armed = { loss, after, lost: resolve };
      }),
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
