import { defineImporter } from "@openconditions/ingest-framework/importer";
import type { ChargingReaderFeed } from "../feed-schema.js";
import { parseAfdc } from "../formats/afdc.js";
import { parseBnetza } from "../formats/bnetza.js";
import { parseChargy } from "../formats/chargy.js";
import { parseCircuitElectrique } from "../formats/circuit-electrique.js";
import { parseCynap } from "../formats/cynap.js";
import { parseDimenc } from "../formats/dimenc.js";
import { parseEvroam } from "../formats/evroam.js";
import { parseLta } from "../formats/lta.js";
import { parseNobil } from "../formats/nobil.js";

/** The registers one publisher writes in its own format, without live states of their own. */
export default defineImporter<ChargingReaderFeed>({
  family: "charging/registers",
  slots: {
    "charging/afdc": { full: parseAfdc },
    "charging/bnetza": { full: parseBnetza },
    "charging/chargy": { full: parseChargy },
    "charging/circuit-electrique": { full: parseCircuitElectrique },
    "charging/cynap": { full: parseCynap },
    "charging/dimenc": { full: parseDimenc },
    "charging/evroam": { full: parseEvroam },
    "charging/lta": { full: parseLta },
    "charging/nobil": { full: parseNobil },
  },
});
