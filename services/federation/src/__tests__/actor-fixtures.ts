import type { InstanceKey, PeerRecord } from "@openconditions/federation";
import { TEST_SECRETS_KEY } from "@openconditions/test-database";

export const BASE_URL = "https://conditions.example.org";

export const routeActor = (protocolVersion?: string) => ({
  instanceId: "oc-test",
  baseUrl: BASE_URL,
  operator: "Test Operator",
  jurisdiction: "NL",
  coverage: { iso3166: ["NL"] },
  license: "ODbL-1.0",
  trustTier: 1,
  capabilities: {
    convergenceBound: 300,
    ...(protocolVersion ? { protocolVersion } : {}),
  },
});

export function routeEnv(peerA: InstanceKey, peerB: InstanceKey, third: PeerRecord) {
  const config = routeActor();
  return {
    OPENCONDITIONS_FEDERATION_ENABLED: "true",
    OPENCONDITIONS_SECRETS_KEY: TEST_SECRETS_KEY,
    OPENCONDITIONS_INSTANCE_ID: config.instanceId,
    OPENCONDITIONS_FEDERATION_ACTOR: JSON.stringify(config),
    OPENCONDITIONS_FEDERATION_PEERS: JSON.stringify([
      {
        instanceId: "peer-a",
        actorUrl: "https://a.example.net/.well-known/openconditions/actor.json",
        trustTier: 1,
        pinnedKeys: [peerA.keyId],
      },
      {
        instanceId: "peer-b",
        actorUrl: "https://b.example.net/.well-known/openconditions/actor.json",
        trustTier: 1,
        pinnedKeys: [peerB.keyId],
      },
      third,
    ]),
  };
}

export const peerSettingsEnv = () => ({
  OPENCONDITIONS_FEDERATION_ENABLED: "true",
  OPENCONDITIONS_SECRETS_KEY: TEST_SECRETS_KEY,
  OPENCONDITIONS_INSTANCE_ID: "me.example.org",
  OPENCONDITIONS_FEDERATION_ACTOR: JSON.stringify({
    instanceId: "me.example.org",
    baseUrl: "https://me.example.org",
    operator: "Me",
    jurisdiction: "NL",
    coverage: {},
    license: "ODbL-1.0",
    trustTier: 1,
    capabilities: { convergenceBound: 300 },
  }),
});
