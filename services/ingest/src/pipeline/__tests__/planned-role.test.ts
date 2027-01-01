import { readFileSync } from "node:fs";
import { createFetchState, fetchEndpoint } from "@openconditions/ingest-framework";
import { afterAll, expect, it, vi } from "vitest";
import { repoFeed } from "../../__tests__/helpers/catalog.js";
import { testImporters } from "../../__tests__/helpers/importers.js";
import { plannedRole } from "../planned-role.js";

const importers = testImporters();
afterAll(() => importers.close());
const AT = "2026-11-07T15:48:00Z";
const ROOT = "https://ssl.smn.gob.ar/feeds/CAP/xml_generados/";
const cap = readFileSync(
  new URL("../../../../../packages/hazards/src/__tests__/fixtures/smn/cap-1.xml", import.meta.url),
);
const index = (...names: string[]) =>
  `<rss version="2.0"><channel><lastBuildDate>Sat, 07 Nov 2026 15:48:00 GMT</lastBuildDate><copyright>Licencia CC BY 4.0</copyright>${names
    .map((name) => `<item><link>${ROOT}${name}.xml</link></item>`)
    .join("")}</channel></rss>`;

function poll(answers: Record<string, string | Buffer>, onHeldOver = vi.fn(async () => {})) {
  const asked: string[] = [];
  const state = createFetchState();
  const result = fetchEndpoint(
    { ...repoFeed("ar-smn-alerts"), requestLimits: undefined },
    "alerts",
    async (input) => {
      asked.push(String(input));
      const name = String(input).split("/").at(-1)!;
      return new Response(answers[name] as BodyInit, { headers: { etag: `"${name}"` } });
    },
    {
      state,
      at: Date.parse(AT),
      planned: plannedRole(importers, { fetchedAt: AT }),
      onHeldOver,
    },
  );
  return { result, asked, state, onHeldOver };
}

it("gives the messages alone as payloads, each with its identity and clocks, and archives all", async () => {
  const { result, asked, state } = poll({
    "AR.php": index("CAP_a", "CAP_b", "CAP_a"),
    "CAP_a.xml": cap,
    "CAP_b.xml": Buffer.from(cap.toString().replace("<identifier>", "<identifier>other.")),
  });
  const fetched = await result;
  if (fetched.status !== "fetched") throw new Error(fetched.status);
  expect(asked).toEqual([
    "https://ssl.smn.gob.ar/CAP/AR.php",
    `${ROOT}CAP_a.xml`,
    `${ROOT}CAP_b.xml`,
  ]);
  expect(fetched.buffers[0]).toEqual(cap);
  expect(fetched.urls).toEqual(asked.slice(1));
  expect(fetched.payloads).toHaveLength(3);
  expect(fetched.responses).toHaveLength(3);
  const [first, second] = fetched.messages!;
  expect(second!.id).toBe(`other.${first!.id}`);
  expect(Date.parse(first!.publishedAt)).toBeLessThan(Date.parse(first!.expiresAt!));
  expect(first!.retrieval).toMatchObject({ changed: true, headers: { etag: '"CAP_a.xml"' } });
  // Validators count once the poll is published, and not before.
  expect(state.conditional.size).toBe(0);
  fetched.accept();
  expect(state.conditional.size).toBe(3);
});

it("hands over what it received when the reader refuses it, and keeps no validator", async () => {
  const { result, state, onHeldOver } = poll({
    "AR.php": index("CAP_a"),
    "CAP_a.xml": "<alert>broken</alert>",
  });
  await expect(result).rejects.toThrow("CAP");
  expect(onHeldOver).toHaveBeenCalledExactlyOnceWith([
    expect.objectContaining({ body: Buffer.from(index("CAP_a")) }),
    expect.objectContaining({ body: Buffer.from("<alert>broken</alert>") }),
  ]);
  expect(state.conditional.size).toBe(0);
});

it("refuses a message past its bytes, and a link its index does not have in place", async () => {
  await expect(
    poll({ "AR.php": index("CAP_a"), "CAP_a.xml": Buffer.alloc(1024 * 1024 + 1, 32) }).result,
  ).rejects.toThrow("SMN: byte budget exhausted");
  const elsewhere = poll({ "AR.php": index("CAP_a").replace(ROOT, "https://example.org/") });
  await expect(elsewhere.result).rejects.toThrow("unreviewed CAP link");
  expect(elsewhere.asked).toHaveLength(1);
});
