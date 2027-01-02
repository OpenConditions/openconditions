import { z } from "zod";
import { DENIED_BY_DEFAULT } from "../acquisition/deny.js";
import {
  type Change,
  changeSchema,
  configurationFileSchema,
  retaining,
} from "../instance/configuration.js";
import { type Actor, type Decision, pendingActivation } from "../instance/decisions.js";
import type { InstanceOperations } from "../instance/operations.js";
import type { Attempts } from "./attempts.js";
import {
  accountParams,
  accountStandingSchema,
  applyRequest,
  attemptParams,
  attemptSchema,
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
  resumeRequest,
  type ShownStatus,
  shownDecision,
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
    given: {
      params: Parsed<P>;
      query: Parsed<Q>;
      body: Parsed<B>;
      file: string;
      signal?: AbortSignal;
    },
    attempts: Attempts,
  ) => Promise<z.input<R>>;
}

const route = <P extends Shape, Q extends Shape, B extends Shape, R extends z.ZodType>(
  given: AdminRoute<P, Q, B, R>,
): AdminRoute => given as unknown as AdminRoute;

/** The record says who came through the API, whatever they call themselves. */
export const apiActor = (actor: string): string => `api:${actor}`;

const recorded = ({ actor, reason, request }: Actor): Actor => ({
  actor: apiActor(actor),
  reason,
  request,
});

const changeIn = async (
  operations: InstanceOperations,
  given: z.output<typeof previewRequest>,
): Promise<Change> =>
  retaining(
    "change" in given ? given.change : await operations.changeOf(given.configuration),
    given.retained ?? [],
  );

const decided = async (decision: Promise<Decision>) => shownDecision(await decision);

const CONFIGURATION_BYTES = 4 * 1024 * 1024;

export const ADMIN_ROUTES: readonly AdminRoute[] = [
  route({
    method: "GET",
    path: "/status",
    operationId: "getStatus",
    summary:
      "The instance as it is committed, as each process has taken it up, and as it runs: compare `revision` with `roles[].adoptedRevision`, and see `roles[].problems` and `feeds[].waiting` for what stands still.",
    response: statusSchema,
    run: async (operations): Promise<ShownStatus> => {
      const status = await operations.status();
      return { ...status, decisions: status.decisions.map(shownDecision) };
    },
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
    run: (operations, { body, signal }) => operations.check(recorded(body), signal),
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
    run: (operations, { query, file, signal }) => operations.import(file, recorded(query), signal),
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
      "Applies exactly what was previewed. An identical retry can recover the same decision. A reused name or preview with different inputs returns 409. Allow a minute for each active process to try new importers.",
    body: applyRequest,
    bodyLimit: CONFIGURATION_BYTES,
    response: decisionSchema,
    run: async (operations, { body }) => {
      const { expected, code, uncertainCost, credentialHosts } = body;
      return decided(
        operations.apply({
          ...recorded(body),
          resolve: () => changeIn(operations, body),
          intent: { api: body },
          expected,
          ...(code ? { code } : {}),
          ...(uncertainCost ? { uncertainCost } : {}),
          ...(credentialHosts ? { credentialHosts } : {}),
        }),
      );
    },
  }),
  route({
    method: "GET",
    path: "/attempts/{key}",
    operationId: "getAttempt",
    summary:
      "Look up a lost reply. Wait while running. Check unresolved claims before taking any further action. Only retry a missing request under the same name.",
    params: attemptParams,
    response: attemptSchema,
    run: async (operations, { params: { key } }, attempts) => {
      // Looked at first: one that ends meanwhile has left its decision by then.
      const running = attempts.isRunning(key);
      const found =
        key.length === 64 ? await operations.decision(key) : await operations.requested(key);
      if (!running && !found && key.length !== 64 && (await operations.requestClaimed(key))) {
        return { state: "claimed" as const };
      }
      return {
        state:
          running || (found && pendingActivation(found))
            ? ("running" as const)
            : found
              ? ("decided" as const)
              : ("none" as const),
        ...(found ? { decision: shownDecision(found) } : {}),
      };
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
    run: async (operations, { query }) =>
      (await operations.decisions(query.limit)).map(shownDecision),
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
      return shownDecision(found);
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
  route({
    method: "POST",
    path: "/pause",
    operationId: "pauseFeeds",
    summary:
      "Has selected feeds stand still under the approval they have, whatever else is decided meanwhile.",
    body: feedsRequest,
    response: decisionSchema,
    run: (operations, { body }) => decided(operations.pause(body.ids, recorded(body))),
  }),
  route({
    method: "POST",
    path: "/resume",
    operationId: "resumeFeeds",
    summary:
      "Has paused feeds go on under the approval they have. Answers 409 when one was decided about since it was seen.",
    body: resumeRequest,
    response: decisionSchema,
    run: (operations, { body }) => decided(operations.resumeFeeds(body.feeds, recorded(body))),
  }),
  route({
    method: "POST",
    path: "/repair",
    operationId: "repairInstance",
    summary:
      "Makes what is installed whole again and has every process take it up once more. It changes no approval.",
    body: whoSchema,
    response: decisionSchema,
    run: (operations, { body }) => decided(operations.repair(recorded(body))),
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
      "Replaces the credentials of one account as a whole set. Write-only: nothing reads them back. Work under way ends with the ones it began with. Answers 409 when the account is another one than was `seen`.",
    params: accountParams,
    body: credentialsRequest,
    response: decisionSchema,
    run: (operations, { params, body }) =>
      decided(operations.setCredentials({ ...body, ...recorded(body), account: params.account })),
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
      decided(operations.revokeCredentials({ ...recorded(body), account: params.account })),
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
    path: "/logins/{account}/complete",
    operationId: "completeLogin",
    summary:
      "Ends a login with what the provider showed. One that was begun for another account is refused before the provider is asked.",
    params: accountParams,
    body: loginAnswerRequest,
    failure: 502,
    response: decisionSchema,
    run: (operations, { params, body }) =>
      decided(operations.completeLogin({ ...body, ...recorded(body), account: params.account })),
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
      decided(operations.importGrant({ ...body, ...recorded(body), account: params.account })),
  }),
];
