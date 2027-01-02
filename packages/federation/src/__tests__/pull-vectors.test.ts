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

type Message = { type: ContractMessage };

interface Vectors {
  protocolVersion: string;
  refused: { name: string; by: "schema" | "contract"; message: { type: ContractMessage } }[];
  accepted: { name: string; message: { type: ContractMessage } }[];
  selections: { selection: unknown; canonical: string; hash: string }[];
}

const read = async (name: string) =>
  JSON.parse(await readFile(new URL(`./vectors/${name}.json`, import.meta.url), "utf8"));
const vectors = (await read("pull")) as Vectors;
interface Conversation {
  protocolVersion: string;
  steps: { name: string; request?: Message; answer?: Message }[];
}
const exchange = (await read("exchange")) as Conversation;
const convergence = (await read("convergence")) as Conversation;
/** Every message of the connected conversation, which are the accepted ones. */
const accepted = [...exchange.steps, ...convergence.steps].flatMap(({ name, request, answer }) =>
  [request, answer].flatMap((message) => (message === undefined ? [] : [{ name, message }])),
);

/** The generated schemas as an implementation without this package's code would use them. */
const ajv = new Ajv2020({ strict: false });
formats.default(ajv);
const validators = new Map(
  [...contractSchemas()].map(([name, schema]) => [name, ajv.compile(schema)]),
);

const parses = (message: { type: ContractMessage }) =>
  CONTRACT_MESSAGES[message.type].safeParse(message).success;

describe("the pull contract's vectors", () => {
  it("are of the version this build speaks, and cover every message", () => {
    expect(vectors.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(exchange.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(convergence.protocolVersion).toBe(PROTOCOL_VERSION);
    const covered = new Set(accepted.map(({ message }) => message.type));
    expect([...covered].sort()).toEqual(Object.keys(CONTRACT_MESSAGES).sort());
  });

  it.each(accepted)("accept $message.type where the subscriber $name", ({ message }) => {
    expect(parses(message)).toBe(true);
    const validate = validators.get(message.type);
    expect(validate?.(message), JSON.stringify(validate?.errors)).toBe(true);
  });

  it.each(vectors.refused)("refuse $name", ({ by, message }) => {
    expect(parses(message)).toBe(false);
    expect(validators.get(message.type)?.(message)).toBe(by === "contract");
  });

  it.each(vectors.accepted)("accept $name", ({ message }) => {
    expect(parses(message)).toBe(true);
    const validate = validators.get(message.type);
    expect(validate?.(message), JSON.stringify(validate?.errors)).toBe(true);
  });

  it.each(vectors.selections)("name $canonical", ({ selection, hash }) => {
    expect(selectionHash(Selection.parse(selection))).toBe(hash);
  });
});
