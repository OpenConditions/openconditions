import type { z } from "zod";
import type { credentialFieldSchema, endpointSchema, feedBaseShape } from "./schema.js";
import type { EffectiveRights, LicenseEvidence, Permissions } from "./terms.js";

export type FeedDefinition = z.input<z.ZodObject<typeof feedBaseShape>>;
export type FeedEndpoint = z.input<typeof endpointSchema>;
export type CredentialField = z.input<typeof credentialFieldSchema>;

/** The fetch a caller injects, so the egress guard and test doubles apply. */
export type FetchFn = typeof fetch;

export interface Maintainer {
  name: string;
  github: string;
}

/** A feed as the loader hands it out: the written definition plus everything derived. */
export interface CatalogFeed extends FeedDefinition {
  /** Daily allowances shared with other feeds by provider account, including limits declared on a sibling. */
  dailyByAccount?: Record<string, number>;
  id: string;
  domain: string;
  region: string;
  /** Upper-case ISO 3166-1 alpha-2; absent for `eu` and `global`. */
  country?: string;
  file: string;
  maintainers: Maintainer[];
  rights: EffectiveRights;
  /** The publisher's statement the rights rest on; null while the claim is unchecked. */
  evidence: LicenseEvidence | null;
  /** Each use's permission, from `rights` and `evidence`; see `permissionsOf`. */
  permissions: Permissions;
  /** The written homepage, else the origin of the first data endpoint; never carries a credential. */
  homepage: string;
  /** Withheld from the public scope; see `isRestricted`. */
  restricted: boolean;
  coverage: { countries?: string[]; bbox?: [number, number, number, number] };
  /** The smallest `cadenceSec` over endpoints without a decoder. */
  cadenceSec: number;
  /**
   * The shared fields the feed reads, by ref (`@overpass.urls`), as
   * `credentials.jsonc` declares them: where a shared field's `default` and
   * `optional` come from.
   */
  sharedFields?: Readonly<Record<string, CredentialField>>;
  /**
   * The shared refs the feed reads that are instance settings, fields of a
   * group of settings (`isSettingsGroup`): base URLs, filled as such.
   */
  settingRefs?: readonly string[];
  /** Base URLs fixed at review time. Rotating a settings file must not redirect a running feed. */
  resolvedSettings?: Readonly<Record<string, string>>;
  parentSourceId?: string;
  policyIds?: string[];
  selectionState?: "approved" | "discovered";
  /** The outputs of its slot this instance keeps, as its operator selected them; absent, all. */
  outputs?: readonly string[];
  /**
   * False where the operator keeps no raw file of it. That is the archive alone: what
   * a poll remembers to ask each endpoint no sooner than its interval, and to read
   * its answers together, is not meant. `rawRetention: "none"` forbids that as well.
   */
  keepsRawFiles?: false;
}
