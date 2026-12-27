import { setTimeout as sleep } from "node:timers/promises";

export interface WaitForSealOptions {
  /** How long to wait for the ingest service to write the row. */
  timeoutMs: number;
  pollMs?: number;
  /** Called once when the row is not there yet. */
  onWait?: () => void;
}

/** A mismatch fails immediately. Only an absent row warrants another poll. */
export async function waitForSeal(
  verify: () => Promise<"match" | "absent">,
  table: "instance_identity" | "secrets_key_check",
  variable: string,
  options: WaitForSealOptions,
): Promise<void> {
  const pollMs = options.pollMs ?? 2_000;
  const deadline = Date.now() + options.timeoutMs;
  let told = false;
  while ((await verify()) === "absent") {
    const left = deadline - Date.now();
    if (left <= 0) {
      throw new Error(
        `the ingest service did not seal conditions.${table} within ${options.timeoutMs} ms: ` +
          `start the ingest service with ${variable} first`,
      );
    }
    if (!told) {
      options.onWait?.();
      told = true;
    }
    await sleep(Math.min(pollMs, left));
  }
}
