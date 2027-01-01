import { answerNotFound, requestLog } from "@openconditions/core/server";
import Fastify from "fastify";
import { expect, it } from "vitest";

const AREA = "bbox=8.40,49.40,8.41,49.41";
const CALLER = "203.0.113.7";

/** What a service built the way all of them are writes of one request. */
async function logged(url: string, own = true): Promise<string> {
  const lines: string[] = [];
  const app = Fastify({
    logger: { ...(own ? requestLog : {}), stream: { write: (line) => void lines.push(line) } },
  });
  if (own) app.setNotFoundHandler(answerNotFound);
  app.get("/situations/:id", async () => ({}));
  const answer = await app.inject({ url, remoteAddress: CALLER });
  await app.close();
  return `${lines.join("")}${answer.body}`;
}

it.each([`/situations/oc:situation:x:near-me?${AREA}`, `/nowhere/near-me?${AREA}`])(
  "writes of %s neither where somebody looked nor who it was",
  async (url) => {
    const text = await logged(url);
    expect(text).toContain("incoming request");
    for (const secret of [AREA, "near-me", CALLER]) expect(text).not.toContain(secret);
    // Fastify by itself writes all of it.
    expect(await logged(url, false)).toContain(AREA);
  },
);

it("names the route that was asked for", async () => {
  expect(await logged(`/situations/a?${AREA}`)).toContain('"route":"/situations/:id"');
});
