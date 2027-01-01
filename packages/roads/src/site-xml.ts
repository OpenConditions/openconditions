import { SaxesParser } from "saxes";
import { type Publication, PublicationGuard } from "./datex-document.js";
import type { FlowSite, FlowSites } from "./flow-output.js";

/** Incremental, streaming site-table parser. */
export interface SiteTableParser {
  /** Feed a chunk of decoded XML text. Chunks may split mid-element. */
  write(chunk: string): void;
  /** The sites by id. Throws unless the document was whole and the publication expected. */
  close(): FlowSites;
}

/**
 * What both reference publications are read with: a scanner whose handlers pass
 * every element on to the `guard` first. Nothing is returned of a document that
 * broke off, is not well-formed or is another one: a part of a table would take
 * the place of the whole one, and every site it lacks would lose its readings.
 */
export function createSiteXmlReader(publication: Publication) {
  const map = new Map<string, FlowSite>();
  const guard = new PublicationGuard(publication);
  // Parse a complete document, including declarations split across chunks.
  // Handlers strip prefixes themselves. Leave namespace and position tracking off.
  const parser = new SaxesParser({ position: false });
  parser.on("doctype", () => {
    throw new Error("XML DOCTYPE/entity declarations are not allowed");
  });

  // With no SAX error listener, the first syntax error aborts the current write.
  let failure: { error: unknown } | undefined;
  const attempt = (step: () => void) => {
    if (failure !== undefined) return;
    try {
      step();
    } catch (error) {
      failure = { error };
    }
  };
  const reader: SiteTableParser = {
    write: (chunk) => attempt(() => void parser.write(chunk)),
    close() {
      attempt(() => {
        parser.close();
        guard.finish();
      });
      if (failure !== undefined) throw failure.error;
      return map;
    },
  };
  return { parser, map, guard, reader };
}
