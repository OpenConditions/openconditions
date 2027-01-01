import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";

/** Asks the operator one question; a `secret` answer is not echoed. */
export type Ask = (question: string, opts: { secret: boolean }) => Promise<string>;

/** Everything a pipe sends. */
export async function readPipe(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Reads one answer from stdin. On a terminal the question is shown and a
 * secret answer is not echoed; from a pipe the first line is the answer.
 */
export const askTerminal: Ask = async (question, opts) => {
  // The first line, which may end without a newline.
  if (process.stdin.isTTY !== true) return (await readPipe()).split(/\r?\n/, 1)[0] ?? "";
  let muted = false;
  const output = new Writable({
    write(chunk, _encoding, done) {
      if (!muted) process.stderr.write(chunk);
      done();
    },
  });
  const rl = createInterface({ input: process.stdin, output, terminal: true });
  try {
    const answer = rl.question(question);
    muted = opts.secret;
    return await answer;
  } finally {
    muted = false;
    if (opts.secret) process.stderr.write("\n");
    rl.close();
  }
};
