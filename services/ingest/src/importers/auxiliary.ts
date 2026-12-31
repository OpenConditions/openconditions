import type {
  ArgumentDescriptor,
  AuxiliaryDescriptor,
  OperationArguments,
  OperationDescriptor,
} from "@openconditions/importer-contract";
import { instantSchema } from "@openconditions/importer-contract";
import type { InterpretRegistry } from "@openconditions/ingest-framework";
import { ImporterError, type InputBody } from "./child-process.js";
import { limitsOf, sha256 } from "./decode.js";
import { AUXILIARY } from "./registry.js";
import type { ImporterRunner } from "./runner.js";

/** Whether an argument is what its operation declares. */
function argumentFits(
  { type, pattern, min, max }: ArgumentDescriptor,
  value: string | number,
): boolean {
  if (type === "integer") {
    return Number.isSafeInteger(value) && value >= (min ?? value) && value <= (max ?? value);
  }
  if (typeof value !== "string") return false;
  if (type === "instant") return instantSchema.safeParse(value).success;
  return pattern === undefined || new RegExp(`^(?:${pattern})$`).test(value);
}

/** Throws unless the arguments are the ones the operation declares, all and only. */
export function checkArguments(
  id: string,
  operation: Partial<OperationDescriptor>,
  given: OperationArguments,
): void {
  const declared = operation.arguments ?? {};
  for (const name of new Set([...Object.keys(declared), ...Object.keys(given)])) {
    const argument = Object.hasOwn(declared, name) ? declared[name] : undefined;
    const value = Object.hasOwn(given, name) ? given[name] : undefined;
    const fits =
      argument !== undefined &&
      (value === undefined ? argument.optional === true : argumentFits(argument, value));
    if (!fits) throw new Error(`${id}: the argument ${name} is not one it takes`);
  }
}

/** The body of an auxiliary operation and what it is read with. */
export interface AuxiliaryRequest {
  /** Held whole, or arriving while it is read. */
  body: InputBody;
  arguments?: OperationArguments;
  signal?: AbortSignal;
}

/**
 * Has the installed importer of an operation read one body, and holds every
 * item to what the operation declares. Throws, with none of the items kept,
 * when the reader refuses the body, its child is lost, or an item is not one.
 * Only an operation a domain registers has an importer.
 */
export async function runAuxiliary<T>(
  runner: ImporterRunner,
  operation: AuxiliaryDescriptor<T>,
  { body, arguments: args = {}, signal }: AuxiliaryRequest,
): Promise<T[]> {
  const key = AUXILIARY.get(operation);
  if (key === undefined) throw new Error(`no domain registers the operation ${operation.id}`);
  checkArguments(operation.id, operation, args);
  const [domain] = key.split("/");
  const artifact = await runner.artifact(`${domain}/${operation.family}`);
  if (!artifact.auxiliary?.includes(key)) {
    throw new Error(`the importer ${artifact.family} does not serve ${key}`);
  }
  const input = { role: "main", use: "payload", encoding: "identity" } as const;
  const { records } = await runner.run(artifact, {
    lane: "small",
    // A stream's size shows only as it arrives.
    bytes: Buffer.isBuffer(body) ? body.length : Number.POSITIVE_INFINITY,
    invoke: {
      type: "invoke",
      operation: "auxiliary",
      auxiliary: key,
      arguments: { ...args },
      inputs: [
        Buffer.isBuffer(body)
          ? { ...input, delivery: "held", digest: sha256(body), bytes: body.length }
          : { ...input, delivery: "stream" },
      ],
      limits: limitsOf(operation),
    },
    bodies: [body],
    classes: new Set(["items"]),
    ...(signal ? { signal } : {}),
  });
  return records.items.map((item, at) => {
    const checked = operation.item.safeParse(item);
    if (checked.success) return checked.data;
    const [issue] = checked.error.issues;
    throw new ImporterError(
      "decode",
      `the importer ${artifact.family} answered ${key} with an item ${at} that is none: ${issue?.message}`,
    );
  });
}

/** Reads the registries of catalogue resolvers with the installed importers. */
export const interpretWith =
  (runner: ImporterRunner): InterpretRegistry =>
  (operation, body) =>
    runAuxiliary(runner, operation, { body });
