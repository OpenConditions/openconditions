import type {
  AcquisitionDescriptor,
  MessageWindowDescriptor,
  OperationDescriptor,
} from "@openconditions/ingest-framework/importer";

/** Where SMN keeps the CAP messages its warnings index lists. */
const SMN_MESSAGE_ROOT = "https://ssl.smn.gob.ar/feeds/CAP/xml_generados/";

/**
 * A link to one of them, with its name. The same index names either host of SMN, from one
 * minute to the next (2 January 2027); the message is asked for under the root all the same.
 */
export const SMN_MESSAGE_LINK =
  /^https:\/\/(?:ssl|www3)\.smn\.gob\.ar\/feeds\/CAP\/xml_generados\/(CAP_[A-Za-z0-9_]+)\.xml$/;

/**
 * What else the warnings index lists, and why none of it is read. Both kinds
 * write UTC digits with Argentina's offset, so each message claims to be sent,
 * and to end, three hours later than it was and does (2 January 2027, against
 * the times of SMN's own server). The heat warnings of one day also share one
 * identifier, and some name no area. Their links name a host without HTTPS.
 */
export const SMN_UNREAD: readonly { what: string; link: RegExp }[] = [
  {
    what: "heat warnings",
    link: /^https?:\/\/(?:forms|ssl|www3)\.smn\.gob\.ar\/feeds\/CAP\/oladecalor\/\d+_cap_es\.xml$/,
  },
  {
    what: "short-term warnings",
    link: /^https:\/\/(?:ssl|www3)\.smn\.gob\.ar\/feeds\/CAP\/avisocortoplazo\/\d+(?:_\d+)*_cap_es\.xml$/,
  },
];

/** The RSS indexes SMN's rights and contents were reviewed for, by the plan that reads each. */
const SMN_INDEXES = {
  ar: "https://ssl.smn.gob.ar/CAP/AR.php",
  acp: "https://ssl.smn.gob.ar/feeds/CAP/avisocortoplazo/rss_acpCAP.xml",
} as const;

export type SmnPlan = keyof typeof SMN_INDEXES;

export const isSmnPlan = (plan: string | undefined): plan is SmnPlan =>
  plan !== undefined && Object.hasOwn(SMN_INDEXES, plan);

/** Whether an endpoint asks the very index its plan was reviewed for. */
export const isReviewedIndex = ({ plan, url }: { plan?: string; url?: string }): boolean =>
  isSmnPlan(plan) && url === SMN_INDEXES[plan];

export const SMN_OPERATIONS: Readonly<Record<string, OperationDescriptor>> = {
  index: { role: "alerts", arguments: {}, most: 1 },
  message: {
    url: `${SMN_MESSAGE_ROOT}{name}.xml`,
    arguments: { name: { type: "string", pattern: "CAP_[A-Za-z0-9_]+", from: ["index"] } },
    most: 256,
  },
};

export const SMN_ACQUISITION: AcquisitionDescriptor = {
  name: "SMN",
  byEndpoint: true,
  rounds: 3,
  requests: 257,
  answerBytes: 1024 * 1024,
  totalBytes: 16 * 1024 * 1024,
  // The messages are asked one after another, at most 120 a minute, and a stormy
  // day has more than a hundred.
  timeoutSec: 300,
};

/** The index drops a message while it is still in force, and names none it replaced. */
export const SMN_MESSAGES: MessageWindowDescriptor = {
  role: "alerts",
  operation: "message",
  keepSec: 7 * 86_400,
  aheadSec: 300,
  messages: 4_096,
  bytes: 32 * 1024 * 1024,
};
