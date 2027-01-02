import { expect, it } from "vitest";
import { renderFederationSchemas, staleFederationSchemas } from "../gen-federation-schemas.ts";

it("the committed federation schemas are the ones the services check with", () => {
  expect(renderFederationSchemas().size).toBeGreaterThan(10);
  expect(staleFederationSchemas()).toEqual([]);
});
