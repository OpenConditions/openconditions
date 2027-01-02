import { expect, it } from "vitest";
import { accountedDecode, accountForTable } from "../answers.js";
import { licenseStanding } from "../licensing.js";

/** A publisher can repeat a character as often as it likes: reading that may cost no more than its length. */
const LONG = 200_000;

it("checks the end of a table of endless blank lines at once", () => {
  const check = (text: string) => {
    const body = Buffer.from(text);
    return accountedDecode("test/table", { main: [body] }, () =>
      accountForTable(body, text, 3, [["a", "b", "c"], ["d"]]),
    );
  };
  const started = performance.now();
  expect(() => check(`a;b;c\nd${"\n".repeat(LONG)}e`)).toThrow("cut inside a row");
  expect(() => check(`a;b;c\nd${"\n".repeat(LONG)}`)).not.toThrow();
  expect(() => check(`a;b;c\nd${" ".repeat(LONG)}`)).toThrow("cut inside a row");
  expect(performance.now() - started).toBeLessThan(1000);
});

it("reads the address of a licence of endless slashes at once", () => {
  const page = "https://creativecommons.org/licenses/by/4.0";
  const started = performance.now();
  expect(licenseStanding(`${page}${"/".repeat(LONG)}`)).toMatchObject({ id: "CC-BY-4.0" });
  expect(licenseStanding(`${page}${"/".repeat(LONG)}x`)).toBe("unknown");
  expect(performance.now() - started).toBeLessThan(1000);
});
