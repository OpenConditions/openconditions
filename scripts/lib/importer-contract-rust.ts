/**
 * The JSON Schemas of the importer protocol as the checks the Rust side runs on
 * every message: one tree of constants, so that neither side can take what the
 * other refuses. Anything a schema says that is not translated here fails the
 * generator instead of being left unchecked.
 */

interface JsonSchema {
  $schema?: string;
  type?: string;
  const?: unknown;
  enum?: unknown[];
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: boolean | JsonSchema;
  propertyNames?: JsonSchema;
  items?: JsonSchema;
  minItems?: number;
  maxItems?: number;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  pattern?: string;
  format?: string;
}

/** What `schema.rs` checks by hand, by the pattern or format the contract gives it. */
const FORMS: Readonly<Record<string, string>> = {
  "^[0-9a-f]{64}$": "Sha256",
  "^[a-z][a-z0-9-]*\\/[a-z0-9][a-z0-9-]*$": "SlotKey",
  "date-time": "Instant",
  date: "Date",
};

const text = (value: string) => JSON.stringify(value);
const bound = (value: number | undefined, otherwise: string) =>
  value === undefined ? otherwise : String(value);

function taken(schema: JsonSchema, ...known: (keyof JsonSchema)[]): void {
  const stray = Object.keys(schema).find((key) => !["$schema", ...known].includes(key));
  if (stray !== undefined) throw new Error(`the Rust checks know no ${stray}`);
}

function check(schema: JsonSchema): string {
  const list = (items: string[]) => `&[${items.join(", ")}]`;
  if (schema.const !== undefined) {
    taken(schema, "type", "const");
    const { const: value } = schema;
    if (typeof value === "string") return `OneOf(&[${text(value)}])`;
    if (value === true) return "True";
    if (typeof value === "number") return `Integer(${value}.0, ${value}.0)`;
    throw new Error(`the Rust checks know no constant ${String(value)}`);
  }
  if (schema.enum !== undefined) {
    taken(schema, "type", "enum");
    return `OneOf(${list(schema.enum.map((value) => text(value as string)))})`;
  }
  const either = schema.anyOf ?? schema.oneOf;
  if (either !== undefined) {
    taken(schema, "anyOf", "oneOf");
    return `Either(${list(either.map(check))})`;
  }
  switch (schema.type) {
    case undefined:
      taken(schema);
      return "Any";
    case "boolean":
      taken(schema, "type");
      return "Boolean";
    case "number":
      taken(schema, "type", "minimum");
      return `Number(${schema.minimum === undefined ? "f64::MIN" : `${schema.minimum}.0`})`;
    case "integer": {
      taken(schema, "type", "minimum", "maximum", "exclusiveMinimum");
      const { minimum, exclusiveMinimum, maximum } = schema;
      const least = exclusiveMinimum === undefined ? minimum : exclusiveMinimum + 1;
      const number = (value: number) => `${value}.0`;
      return `Integer(${number(least ?? Number.MIN_SAFE_INTEGER)}, ${number(maximum ?? Number.MAX_SAFE_INTEGER)})`;
    }
    case "string": {
      taken(schema, "type", "minLength", "maxLength", "pattern", "format");
      const named = schema.format ?? schema.pattern;
      if (named === undefined) {
        return `Text(${schema.minLength ?? 0}, ${bound(schema.maxLength, "usize::MAX")})`;
      }
      const form = FORMS[named];
      if (form === undefined) throw new Error(`the Rust checks know no text like ${named}`);
      return `Form(${form})`;
    }
    case "array":
      taken(schema, "type", "items", "minItems", "maxItems");
      return `List(&${check(schema.items ?? {})}, ${schema.minItems ?? 0}, ${bound(schema.maxItems, "usize::MAX")})`;
    case "object": {
      taken(schema, "type", "properties", "required", "additionalProperties", "propertyNames");
      const { properties, additionalProperties, propertyNames } = schema;
      if (properties !== undefined) {
        if (additionalProperties !== false) throw new Error("an object of the contract is open");
        const members = Object.entries(properties).map(([name, member]) => {
          const needed = schema.required?.includes(name) ?? false;
          return `(${text(name)}, ${needed}, ${check(member)})`;
        });
        return `Members(${list(members)})`;
      }
      if (additionalProperties === undefined) return "Object";
      const names = check(propertyNames ?? {});
      return `Map(&${names}, &${check(additionalProperties as JsonSchema)})`;
    }
    default:
      throw new Error(`the Rust checks know no type ${schema.type}`);
  }
}

/** The module that holds each schema as a constant of its name. */
export function rustContract(schemas: Readonly<Record<string, unknown>>): string {
  return [
    "//! What each message of the contract has to be. Generated from its JSON Schemas",
    "//! by `pnpm gen:importer-contract`; do not edit.",
    "",
    "use crate::schema::Check::{self, *};",
    "use crate::schema::Form::*;",
    "",
    ...Object.entries(schemas).map(
      ([name, schema]) => `pub static ${name}: Check = ${check(schema as JsonSchema)};\n`,
    ),
  ].join("\n");
}
