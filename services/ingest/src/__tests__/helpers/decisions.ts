/**
 * Decides over a catalogue of a test's own as the service decides over a
 * release's: the same preview, the same commits. Test-only.
 */
import { SecretsKey } from "@openconditions/core/server";
import type { Catalog } from "@openconditions/ingest-framework";
import { TEST_SECRETS_KEY } from "@openconditions/test-database";
import type postgres from "postgres";
import type { AcquisitionPlan } from "../../acquisition/plan.js";
import { type Basis, type InstanceContext, readBasis } from "../../instance/basis.js";
import type { Change, FeedChange } from "../../instance/configuration.js";
import { type Prepared, prepare } from "../../instance/preview.js";
import { commitChange } from "../../instance/settle.js";
import { ExecutionCache } from "../../releases/store.js";
import { INSTANCE, testRelease, tryingRunner, WHO } from "./instance.js";

/** What a test selects: for each feed what is set for it, `{}` to approve it as it is. */
export type Selected = Readonly<Record<string, FeedChange | undefined>>;

export function decider(sql: postgres.Sql, env: NodeJS.ProcessEnv = {}) {
  const image = testRelease(1);
  const ctx: InstanceContext = {
    sql,
    instanceId: INSTANCE,
    secretsKey: SecretsKey.parse(TEST_SECRETS_KEY),
    image,
    cache: new ExecutionCache("/nowhere"),
    importers: tryingRunner(),
    env,
  };
  const over = async (
    catalog: Catalog,
    selected: Selected,
  ): Promise<{
    basis: Basis;
    change: Change;
    prepared: Prepared;
    target: Basis["installed"] & {};
  }> => {
    const target = { release: { ...image, voucher: { origin: "image" as const } }, catalog };
    const retained = Object.entries(selected).find(([, feed]) => feed?.retained)?.[0];
    const basis = { ...(await readBasis(ctx, retained)), installed: target };
    const gone = [...basis.configuration.feeds.keys()].filter((id) => !selected[id]);
    const named = Object.entries(selected).flatMap(([id, feed]) => (feed ? [[id, feed]] : []));
    const change: Change = {
      feeds: Object.fromEntries([...named, ...gone.map((id) => [id, null])]),
    };
    return { basis, change, target, prepared: prepare(ctx, basis, change, target) };
  };
  return {
    ctx,
    /** What selecting exactly `selected` of a catalogue comes to; nothing is written. */
    preview: async (catalog: Catalog, selected: Selected) =>
      (await over(catalog, selected)).prepared,
    over,
    /** Commits it, and returns the plan the primary then works by. */
    async select(catalog: Catalog, selected: Selected): Promise<AcquisitionPlan> {
      const { basis, change, prepared, target } = await over(catalog, selected);
      await commitChange(ctx, basis, prepared, target, change, "configure", WHO);
      return (await over(catalog, standing(selected))).prepared.plan;
    },
    /** The review a feed needs now. */
    async review(catalog: Catalog, id: string): Promise<string> {
      const { prepared } = await over(catalog, { [id]: { approve: false } });
      const { required } = prepared.plan.decisions.get(id) ?? {};
      if (required === undefined) throw new Error(`${id} needs no review`);
      return required;
    },
  };
}

/** The same selection without giving any approval again. */
const standing = (selected: Selected): Selected =>
  Object.fromEntries(Object.keys(selected).map((id) => [id, { approve: false as const }]));
