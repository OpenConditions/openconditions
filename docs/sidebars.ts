import type { SidebarsConfig } from "@docusaurus/plugin-content-docs";

const sidebars: SidebarsConfig = {
  guides: [
    "README",
    {
      type: "category",
      label: "Get started",
      collapsed: false,
      items: ["getting-started", "compose", "openmapx", "how-it-works"],
    },
    {
      type: "category",
      label: "Use the API",
      items: ["api", "licensing", "public-stream-reconnect", "traff", "cifs", "datex-conformance"],
    },
    {
      type: "category",
      label: "Choose feeds",
      items: [
        "feeds",
        "credentials",
        "source-directory",
        "feed-credentials",
        "provider-coverage",
        "jma-ingestion",
        "pun-qualification",
        "sevas",
      ],
    },
    {
      type: "category",
      label: "Run an instance",
      items: [
        "configuration",
        "capacity",
        "identity",
        "ingest",
        "importer-releases",
        "administration-api",
        "reverse-proxies",
        "monitoring",
        "troubleshooting",
        "backup-restore-upgrade",
        "database-migrations",
        "archive",
      ],
    },
    {
      type: "category",
      label: "Roads and routing",
      items: [
        "routing",
        "speed-coverage",
        "graph-binding",
        "tmc-location-tables",
        "situation-deduplication",
      ],
    },
    {
      type: "category",
      label: "Reports and federation",
      items: [
        "contributions",
        "crowd-reporting-limitations",
        "federation-onboarding",
        "federation-registry",
        "federation-gdpr",
        "federation-protocol",
      ],
    },
    {
      type: "category",
      label: "Develop",
      items: [
        "development",
        "adding-feeds",
        "feed-endpoints",
        "feed-discovery",
        "feed-inspection",
        "feed-liveness",
        "model",
        "registry",
        "storage",
        "work-and-locks",
        "documentation",
      ],
    },
  ],
};
export default sidebars;
