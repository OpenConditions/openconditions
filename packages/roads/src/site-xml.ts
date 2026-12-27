import { SaxesParser } from "saxes";
import type { FlowSite, FlowSites } from "./flow-output.js";

/** Incremental, streaming site-table parser. */
export interface SiteTableParser {
  /** Feed a chunk of decoded XML text. Chunks may split mid-element. */
  write(chunk: string): void;
  /** Finalise parsing and return the sites by id. */
  close(): FlowSites;
}

/** Both reference publications retain only sites completed before the first error. */
export function createSiteXmlReader() {
  const map = new Map<string, FlowSite>();
  // Parse a complete document, including declarations split across chunks.
  // Handlers strip prefixes themselves. Leave namespace and position tracking off.
  const parser = new SaxesParser({ position: false });
  parser.on("doctype", () => {
    throw new Error("XML DOCTYPE/entity declarations are not allowed");
  });

  // With no SAX error listener, the first syntax error aborts the current write.
  let failed = false;
  const reader: SiteTableParser = {
    write(chunk) {
      if (failed) return;
      try {
        parser.write(chunk);
      } catch {
        failed = true;
      }
    },
    close() {
      if (!failed) {
        try {
          parser.close();
        } catch {
          failed = true;
        }
      }
      return map;
    },
  };
  return { parser, map, reader };
}

export function readSites(input: string | Buffer, parser: SiteTableParser): FlowSites {
  parser.write(Buffer.isBuffer(input) ? input.toString("utf8") : input);
  return parser.close();
}
