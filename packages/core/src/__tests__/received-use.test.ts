import { describe, expect, it } from "vitest";
import type { QueryRunner } from "../query-runner.js";
import { listSituations, type SituationQuery } from "../situations.js";

/** The statements one page of situations runs, this instance's own first. */
async function statements(query: Partial<SituationQuery>): Promise<string[]> {
  const ran: string[] = [];
  const db = {
    execute: async (text: string) => {
      ran.push(text);
      return [];
    },
  } as unknown as QueryRunner;
  await listSituations(db, { scope: "operator", limit: 10, ...query });
  return ran;
}

describe("the use a situation read names", () => {
  it("reads what peers sent under a grant for display unless it names another", async () => {
    const [, received] = await statements({});
    expect(received).toContain("conditions.peer_situations($1::timestamptz, 'display', 'read')");
  });

  it.each(["alerts", "routing"] as const)("reads what was granted for %s alone", async (use) => {
    const [own, received] = await statements({ use, scope: "public" });
    expect(received).toContain(`conditions.peer_situations($1::timestamptz, '${use}', 'share')`);
    expect(received).not.toContain("'display'");
    // This instance's own records carry no grant.
    expect(own).toBe((await statements({ scope: "public" }))[0]);
  });
});
