import { isDeepStrictEqual } from "node:util";
import { buildRegistry, kernelModule, sealRecord } from "@openconditions/model";
import { roadsModule } from "@openconditions/model-roads";

const registry = buildRegistry([kernelModule, roadsModule]);

export const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

export function sealGolden(drafts: readonly Record<string, unknown>[], recordedAt: string) {
  const sealed = drafts.map((d) =>
    sealRecord(registry, d, { instanceId: "golden.test", revision: 1, recordedAt }),
  );
  const failures = sealed.flatMap((s, i) => {
    if (!s.ok) return [{ id: drafts[i]!["id"], issues: s.issues.slice(0, 5) }];
    // A sealed record is a stored record as it is: validating it changes nothing.
    const stored = registry.validate(s.value);
    return stored.ok && isDeepStrictEqual(stored.value, s.value)
      ? []
      : [{ id: drafts[i]!["id"], issues: stored.ok ? ["changed by validation"] : stored.issues }];
  });
  return { values: sealed.flatMap((s) => (s.ok ? [s.value] : [])), failures };
}
