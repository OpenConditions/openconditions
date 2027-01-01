import { readFile } from "node:fs/promises";
import { Ajv2020 } from "ajv/dist/2020.js";
import formats from "ajv-formats";
import { describe, expect, it } from "vitest";
import {
  CONTRACT_MESSAGES,
  type ContractMessage,
  contractSchemas,
  PROTOCOL_VERSION,
  Selection,
  selectionHash,
} from "../contract/index.js";

interface Vectors {
  protocolVersion: string;
  accepted: { name: string; message: { type: ContractMessage } }[];
  refused: { name: string; by: "schema" | "contract"; message: { type: ContractMessage } }[];
  selections: { selection: unknown; canonical: string; hash: string }[];
}

const vectors = JSON.parse(
  await readFile(new URL("./vectors/pull.json", import.meta.url), "utf8"),
) as Vectors;

/** The generated schemas as an implementation without this package's code would use them. */
const ajv = new Ajv2020({ strict: false });
formats.default(ajv);
const validators = new Map(
  [...contractSchemas()].map(([name, schema]) => [name, ajv.compile(schema)]),
);

const parses = (message: { type: ContractMessage }) =>
  CONTRACT_MESSAGES[message.type].safeParse(message).success;

describe("the pull contract's vectors", () => {
  it("are of the version this build speaks, and cover every message a peer answers with", () => {
    expect(vectors.protocolVersion).toBe(PROTOCOL_VERSION);
    const covered = new Set(vectors.accepted.map((v) => v.message.type));
    const missing = Object.keys(CONTRACT_MESSAGES).filter(
      (name) => !covered.has(name as ContractMessage),
    );
    expect(missing).toEqual(["ProductsRequest", "ProductsPage", "ControlsRequest"]);
  });

  it.each(vectors.accepted)("accept a message that $name", ({ message }) => {
    expect(parses(message)).toBe(true);
    const validate = validators.get(message.type);
    expect(validate?.(message), JSON.stringify(validate?.errors)).toBe(true);
  });

  it.each(vectors.refused)("refuse $name", ({ by, message }) => {
    expect(parses(message)).toBe(false);
    expect(validators.get(message.type)?.(message)).toBe(by === "contract");
  });

  it.each(vectors.selections)("name $canonical", ({ selection, hash }) => {
    expect(selectionHash(Selection.parse(selection))).toBe(hash);
  });
});
