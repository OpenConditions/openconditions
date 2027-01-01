import { z } from "zod";
import { DENIED_BY_DEFAULT } from "../acquisition/deny.js";
import type { Change } from "../instance/configuration.js";
import { changeSchema, configurationFileSchema } from "../instance/configuration.js";
import type { Actor } from "../instance/decisions.js";
import type { InstanceOperations } from "../instance/operations.js";
import {
  accountParams,
  accountStandingSchema,
  applyRequest,
  costsSchema,
  credentialsRequest,
  decisionSchema,
  decisionsQuery,
  denialSchema,
  denyRequest,
  feedDetailSchema,
  feedParams,
  feedsRequest,
  feedViewSchema,
  grantImportRequest,
  intakeSchema,
  loginAnswerRequest,
  loginStartSchema,
  presetParams,
  presetQuery,
  previewParams,
  previewRequest,
  previewSchema,
  statusSchema,
  whoSchema,
} from "./contract.js";

/** Where every path of the API begins; another version of it gets another. */
export const ADMIN_BASE = "/admin/v1";

/** A request the API answers 404: what it names is not there. */
export class NotFound extends Error {}

type Parsed<S> = S extends z.ZodType ? z.output<S> : undefined;
type Shape = z.ZodType | undefined;

/** One operation of the API: what it takes, what it gives and which operation of the instance it is. */
export interface AdminRoute<
  P extends Shape = Shape,
  Q extends Shape = Shape,
  B extends Shape = Shape,
  R extends z.ZodType = z.ZodType,
> {
  method: "GET" | "POST" | "PUT";
  /** Below {@link ADMIN_BASE}, `{name}` for a path parameter. */
  path: string;
  operationId: string;
  summary: string;
  params?: P;
  query?: Q;
  body?: B;
  /** Takes a file's bytes as its body, which `run` finds under the path it is given. */
  file?: true;
  /** The largest JSON body, in bytes; default 256 KiB. */
  bodyLimit?: number;
  /** What a plain failure counts as where it is no fault of this service: the input's or a provider's. */
  failure?: 422 | 502;
  response: R;
  run: (
    operations: InstanceOperations,
    given: { params: Parsed<P>; query: Parsed<Q>; body: Parsed<B>; file: string },
  ) => Promise<z.input<R>>;
}

const route = <P extends Shape, Q extends Shape, B extends Shape, R extends z.ZodType>(
  given: AdminRoute<P, Q, B, R>,
): AdminRoute => given as unknown as AdminRoute;

/** The record says who came through the API, whatever they call themselves. */
/** Who decides, as the instance records it. */
export const apiActor = (actor: string): string => `api:${actor}`;

const recorded = ({ actor, reason }: Actor): Actor => ({ actor: apiActor(actor), reason });

const changeIn = async (
  operations: InstanceOperations,
  { change, configuration }: z.output<typeof previewRequest>,
): Promise<Change> =>
  configuration === undefined ? (change as Change) : operations.changeOf(configuration);

const CONFIGURATION_BYTES = 4 * 1024 * 1024;

export const ADMIN_ROUTES: readonly AdminRoute[] = [
  route({
    method: "GET",
    path: "/status",
    operationId: "getStatus",
    summary:
      "The instance as it is committed, as each process has taken it up, and as it runs: compare `revision` with `roles[].adoptedRevision`, and see `roles[].problems` and `feeds[].waiting` for what stands still.",
    response: statusSchema,
    run: (operations) => operations.status(),
  }),
  route({
    method: "GET",
    path: "/feeds",
    operationId: "listFeeds",
    summary: "Every feed the instance could select, in id order, and how each stands.",
    response: z.array(feedViewSchema),
    run: (operations) => operations.feeds(),
  }),
  route({
    method: "GET",
    path: "/feeds/{id}",
    operationId: "getFeed",
    summary:
      "One feed with the terms and the scope its review covers, and what changed since its last approval.",
    params: feedParams,
    response: feedDetailSchema,
    run: async (operations, { params }) => {
      const feed = await operations.feed(params.id);
      if (feed === undefined) throw new NotFound(`there is no feed ${params.id}`);
      return feed;
    },
  }),
  route({
    method: "POST",
    path: "/check",
    operationId: "checkRelease",
    summary:
      "Asks the publisher's fixed address what it offers and takes that in, staged and never installed. The only operation here, beside a login, that leaves the host.",
    body: whoSchema,
    failure: 502,
    response: intakeSchema,
    run: (operations, { body }) => operations.check(recorded(body)),
  }),
  route({
    method: "POST",
    path: "/import",
    operationId: "importRelease",
    summary: "Takes in the importer bundle sent as the body, staged and never installed.",
    query: whoSchema,
    file: true,
    failure: 422,
    response: intakeSchema,
    run: (operations, { query, file }) => operations.import(file, recorded(query)),
  }),
  route({
    method: "POST",
    path: "/preview",
    operationId: "previewChange",
    summary:
      "What a change or a configuration file would come to. It writes nothing and contacts nobody. Apply it with its `revision` and `digest` while nothing else changed.",
    body: previewRequest,
    bodyLimit: CONFIGURATION_BYTES,
    response: previewSchema,
    run: async (operations, { body }) => operations.preview(await changeIn(operations, body)),
  }),
  route({
    method: "POST",
    path: "/apply",
    operationId: "applyChange",
    summary:
      "Applies exactly what was previewed. Sent again with the same `expected` it answers with the decision already made, so a request whose answer was lost is repeated. Answers 409 when something else changed meanwhile. It can take a minute: every process at work tries new importers first.",
    body: applyRequest,
    bodyLimit: CONFIGURATION_BYTES,
    response: decisionSchema,
    run: async (operations, { body }) => {
      const { expected, code, ...rest } = body;
      const earlier = await operations.made(expected.digest);
      if (earlier !== undefined) return earlier;
      return operations.apply({
        ...recorded(body),
        change: await changeIn(operations, rest),
        expected,
        ...(code ? { code } : {}),
      });
    },
  }),
  route({
    method: "GET",
    path: "/costs",
    operationId: "getCosts",
    summary:
      "What everything selected now takes to run, in ranges that say what they rest on. It contacts nobody.",
    response: costsSchema,
    run: (operations) => operations.costs(),
  }),
  route({
    method: "GET",
    path: "/presets/{kind}",
    operationId: "getPreset",
    summary:
      "The configuration with the choices of one kind of installation written out for the feeds selected now: edit it, then preview it.",
    params: presetParams,
    query: presetQuery,
    response: configurationFileSchema,
    run: (operations, { params, query }) => operations.preset(params.kind, query.area),
  }),
  route({
    method: "GET",
    path: "/rollback",
    operationId: "getRollback",
    summary:
      "The change that goes back to the release before the installed one, to preview and apply like any other.",
    response: z.object({ change: changeSchema }),
    run: async (operations) => ({ change: await operations.rollback() }),
  }),
  route({
    method: "GET",
    path: "/decisions",
    operationId: "listDecisions",
    summary:
      "The last decisions about the instance, the newest first: who, why and what came of it.",
    query: decisionsQuery,
    response: z.array(decisionSchema),
    run: (operations, { query }) => operations.decisions(query.limit),
  }),
  route({
    method: "GET",
    path: "/decisions/{preview}",
    operationId: "getDecision",
    summary: "What became of a preview that was applied, by its digest.",
    params: previewParams,
    response: decisionSchema,
    run: async (operations, { params }) => {
      const found = await operations.decision(params.preview);
      if (found === undefined) throw new NotFound("no decision was made on this preview");
      return found;
    },
  }),
  route({
    method: "POST",
    path: "/deny",
    operationId: "denyFeeds",
    summary:
      "Takes uses from sources and their children and ends their approval, at once: no preview, no release and no other process is needed.",
    body: denyRequest,
    response: denialSchema,
    run: (operations, { body }) =>
      operations.deny({ ...recorded(body), ids: body.ids, uses: body.uses ?? DENIED_BY_DEFAULT }),
  }),
  ...(["pause", "resume"] as const).map((verb) =>
    route({
      method: "POST",
      path: `/${verb}`,
      operationId: `${verb}Feeds`,
      summary:
        verb === "pause"
          ? "Has selected feeds stand still under the approval they have."
          : "Has paused feeds go on under the approval they have.",
      body: feedsRequest,
      response: decisionSchema,
      run: (operations, { body }) => operations.pause(body.ids, verb === "pause", recorded(body)),
    }),
  ),
  route({
    method: "POST",
    path: "/repair",
    operationId: "repairInstance",
    summary:
      "Makes what is installed whole again and has every process take it up once more. It changes no approval.",
    body: whoSchema,
    response: decisionSchema,
    run: (operations, { body }) => operations.repair(recorded(body)),
  }),
  route({
    method: "GET",
    path: "/configuration",
    operationId: "exportConfiguration",
    summary:
      "The configuration as a file to keep or to give another instance, which still reviews every feed itself. It holds no credential.",
    response: configurationFileSchema,
    run: (operations) => operations.export(),
  }),
  route({
    method: "GET",
    path: "/credentials",
    operationId: "listAccounts",
    summary:
      "The provider accounts the installed release needs, what each asks for and whether it is held; never a value.",
    response: z.array(accountStandingSchema),
    run: (operations) => operations.accounts(),
  }),
  route({
    method: "PUT",
    path: "/credentials/{account}",
    operationId: "setCredentials",
    summary:
      "Replaces the credentials of one account as a whole set. Write-only: nothing reads them back. Work under way ends with the ones it began with.",
    params: accountParams,
    body: credentialsRequest,
    response: decisionSchema,
    run: (operations, { params, body: { values, access, ...who } }) =>
      operations.setCredentials({
        ...recorded(who),
        account: params.account,
        ...(values ? { values } : {}),
        ...(access ? { access } : {}),
      }),
  }),
  route({
    method: "POST",
    path: "/credentials/{account}/revoke",
    operationId: "revokeCredentials",
    summary:
      "Takes an account's credentials and login away at once. Work under way with them sends nothing more.",
    params: accountParams,
    body: whoSchema,
    response: decisionSchema,
    run: (operations, { params, body }) =>
      operations.revokeCredentials({ ...recorded(body), account: params.account }),
  }),
  route({
    method: "POST",
    path: "/logins/{account}",
    operationId: "beginLogin",
    summary: "Where the operator logs in to an account. Nothing is stored or sent by it.",
    params: accountParams,
    response: loginStartSchema,
    run: (operations, { params }) => operations.beginLogin(params.account),
  }),
  route({
    method: "POST",
    path: "/logins",
    operationId: "completeLogin",
    summary: "Ends a login with what the provider showed.",
    body: loginAnswerRequest,
    failure: 502,
    response: decisionSchema,
    run: (operations, { body }) => operations.completeLogin({ ...body, ...recorded(body) }),
  }),
  route({
    method: "POST",
    path: "/logins/{account}/import",
    operationId: "importLogin",
    summary:
      "Takes over a login made elsewhere by its refresh token, which is spent once to prove it.",
    params: accountParams,
    body: grantImportRequest,
    failure: 502,
    response: decisionSchema,
    run: (operations, { params, body }) =>
      operations.importGrant({ ...body, ...recorded(body), account: params.account }),
  }),
];
