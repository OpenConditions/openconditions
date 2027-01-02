import type { AuxiliaryDescriptor } from "@openconditions/ingest-framework/importer";
import { z } from "zod";

/**
 * What an OCPI party says of itself: the versions it speaks and the modules it
 * serves in one of them. No poll reads either: a feed states its endpoints in
 * the catalogue. An operator's command does, to write or correct one.
 */

const url = z.url({ protocol: /^https$/ });

/** A version of the protocol and where its details are, from the versions endpoint. */
export const OCPI_VERSIONS: AuxiliaryDescriptor<{ version: string; url: string }> = {
  id: "ocpi-versions",
  family: "ocpi",
  item: z.strictObject({ version: z.string().regex(/^\d+(?:\.\d+){1,2}$/), url }),
};

export interface OcpiModule {
  identifier: string;
  /** Which side serves it; OCPI 2.1.1 and before name none. */
  role?: "SENDER" | "RECEIVER";
  url: string;
}

/** The modules one version's details list. */
export const OCPI_MODULES: AuxiliaryDescriptor<OcpiModule> = {
  id: "ocpi-modules",
  family: "ocpi",
  arguments: { version: { type: "string", pattern: "\\d+(?:\\.\\d+){1,2}" } },
  item: z.strictObject({
    identifier: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/i),
    role: z.enum(["SENDER", "RECEIVER"]).optional(),
    url,
  }),
};

export const CHARGING_AUXILIARY = [OCPI_VERSIONS, OCPI_MODULES];
