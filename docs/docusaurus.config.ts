import type * as Preset from "@docusaurus/preset-classic";
import type { Config } from "@docusaurus/types";
import { themes as prismThemes } from "prism-react-renderer";

const config: Config = {
  title: "OpenConditions",
  tagline: "Read live conditions and run your own data service",
  favicon: "favicon.ico",

  // Improve compatibility with the upcoming Docusaurus v4.
  future: {
    v4: true,
  },

  url: "https://docs.openconditions.org",
  baseUrl: "/",

  organizationName: "OpenConditions",
  projectName: "openconditions",

  onBrokenLinks: "throw",
  onBrokenAnchors: "throw",

  markdown: {
    mermaid: true,
    format: "detect",
    hooks: {
      onBrokenMarkdownLinks: "throw",
    },
  },

  i18n: {
    defaultLocale: "en",
    locales: ["en"],
  },

  presets: [
    [
      "classic",
      {
        docs: {
          // Docs-only mode: serve documentation from the site root.
          path: ".",
          include: ["*.md"],
          // Keep the repository runbooks out of guides and search.
          exclude: [
            "issue-triage*.md",
            "link-monitoring.md",
            "repository-guardrails.md",
            "security-triage.md",
            "releases.md",
            "importer-publishing.md",
            "release-information.md",
            "container-qualification.md",
            "docker-contexts.md",
            "trusted-main-image-evidence.md",
            "observation-write-load.md",
            "road-restrictions-local-validation.md",
            "location-reference-research.md",
          ],
          routeBasePath: "/",
          sidebarPath: "./sidebars.ts",
          editUrl: "https://github.com/OpenConditions/openconditions/tree/main/docs/",
          breadcrumbs: true,
        },
        blog: false,
        theme: {
          customCss: "./src/css/custom.css",
        },
      } satisfies Preset.Options,
    ],
  ],

  themes: [
    "@docusaurus/theme-mermaid",
    [
      "@easyops-cn/docusaurus-search-local",
      {
        // The site root also contains dependencies. Avoid recursively hashing their Markdown.
        hashed: false,
        indexBlog: false,
        docsRouteBasePath: "/",
        highlightSearchTermsOnTargetPage: true,
      },
    ],
  ],

  themeConfig: {
    image: "img/mark.png",
    colorMode: {
      respectPrefersColorScheme: true,
    },
    navbar: {
      title: "OpenConditions",
      logo: {
        alt: "OpenConditions",
        src: "img/mark.png",
      },
      items: [
        { to: "/getting-started", label: "Install", position: "left" },
        { to: "/api", label: "API", position: "left" },
        { to: "/feeds", label: "Feeds", position: "left" },
        { to: "/configuration", label: "Operate", position: "left" },
        { to: "/development", label: "Develop", position: "left" },
        {
          href: "https://github.com/OpenConditions/openconditions",
          label: "GitHub",
          position: "right",
        },
      ],
    },
    footer: {
      style: "light",
      links: [
        {
          title: "OpenConditions",
          items: [
            { label: "Project", href: "https://openconditions.org" },
            { label: "Find a feed", href: "https://openconditions.org/feeds/" },
            {
              label: "Releases",
              href: "https://github.com/OpenConditions/openconditions/releases",
            },
          ],
        },
        {
          title: "Community",
          items: [
            { label: "GitHub", href: "https://github.com/OpenConditions/openconditions" },
            {
              label: "Ask a question",
              href: "https://github.com/OpenConditions/openconditions/discussions",
            },
            { label: "Issues", href: "https://github.com/OpenConditions/openconditions/issues" },
          ],
        },
        {
          title: "Legal",
          items: [
            { label: "Privacy Policy", href: "https://openconditions.org/privacy-policy" },
            { label: "Terms", href: "https://openconditions.org/terms" },
            { label: "Legal Notice", href: "https://openconditions.org/imprint" },
          ],
        },
      ],
      copyright: `Copyright © ${new Date().getFullYear()} OpenConditions`,
    },
    prism: {
      // Maintain at least 4.5:1 contrast for commands, flags and comments.
      theme: {
        plain: prismThemes.github.plain,
        styles: [
          {
            types: ["comment", "prolog", "doctype", "cdata"],
            style: { color: "#5c646d", fontStyle: "italic" },
          },
          { types: ["string", "attr-value"], style: { color: "#a41556" } },
          {
            types: [
              "entity",
              "url",
              "symbol",
              "number",
              "boolean",
              "variable",
              "constant",
              "property",
              "regex",
              "inserted",
            ],
            style: { color: "#086961" },
          },
          { types: ["atrule", "keyword", "attr-name", "selector"], style: { color: "#075ba0" } },
          { types: ["function", "deleted", "tag"], style: { color: "#b3293b" } },
          { types: ["function-variable"], style: { color: "#6f42c1" } },
        ],
      },
      darkTheme: {
        ...prismThemes.dracula,
        styles: [
          ...prismThemes.dracula.styles,
          { types: ["comment"], style: { color: "#a4b2d8" } },
          { types: ["deleted"], style: { color: "#ff8585" } },
        ],
      },
      additionalLanguages: ["bash", "json", "yaml", "sql", "diff", "nginx", "docker"],
    },
  } satisfies Preset.ThemeConfig,
};

export default config;
