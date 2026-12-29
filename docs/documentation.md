---
title: Write and check documentation
sidebar_label: Documentation
description: Choose the right guide, update generated tables and preview a change in Docusaurus and on GitHub.
---

# Write and check documentation

Start with the task someone is trying to finish. If a new setting changes how an operator selects feeds, update [Choose feeds](feeds.md) where they make that choice. Put the default and accepted values in [configuration](configuration.md). Link to them from the task.

## Where a change belongs

- Use the [overview](README.md) and [sidebar](https://github.com/OpenConditions/openconditions/blob/main/docs/sidebars.ts) to find the existing guide. Add a page only for a separate task or a reference people need to look up on its own.
- Keep package READMEs useful from a checkout. Link to the guide for the full procedure. Leave release records, test evidence, fixture provenance and maintainer runbooks in the repository, outside the public guides.
- Update the catalogue, credential declarations or model registry before changing generated information. Run `pnpm gen:credentials` or `pnpm gen:model` from a [built checkout](development.md) and inspect the whole diff. The model generator owns the marked tables in [the registry](registry.md).
- For a source with special terms, explain the effect on access, retention, redistribution or credit [where operators choose it](provider-coverage.md). Keep the evidence alongside the feed. A successful download says nothing about permission to republish.

## Write the procedure

Check the command, default and result against the current code. Distinguish the checkout from available releases. Give readers the starting directory and prerequisites, one working path and a way to recognise success. Warn about lost data, exposed credentials or external requests before the relevant step. Explain what to do if the result is empty.

Use names from the API or interface. Write plain paragraphs without manual line wrapping. Avoid middle dot separators and em or en dashes. Write ranges with “to”. Keep the exact punctuation of required notices. Omit development history, dates of implementation and test results. Preserve dates that change a reader's decision, such as a licence deadline. Keep private details and real secrets out of examples.

Use ordinary Markdown in `docs/*.md` with a title, description and one matching first-level heading. Link to other guides by relative filename, including `.md`, so they also work on GitHub. Link to files outside the site by their full GitHub URL. Check incoming links from the project website, packages, manifests and other guides before changing a heading or moving a file.

## Build and preview

Use Node.js 26.15.1 or later in the 26 series and pnpm 12.30.1. The site has its own lockfile. From the repository root run

```bash
pnpm -C docs install --frozen-lockfile
pnpm -C docs typecheck
pnpm -C docs build
pnpm -C docs serve --host 127.0.0.1 --no-open
```

Open the printed address. The build checks internal links and anchors. Test search in the built site, follow the task on a narrow screen, check keyboard navigation and switch themes. Review GitHub links and external references separately. Use `pnpm -C docs start` for live edits.

The static files are in `docs/build/`. The site expects the root of a host. To test the [nginx configuration](https://github.com/OpenConditions/openconditions/blob/main/docs/nginx.conf), build with `docker build -t oc-docs:local docs` and run `docker run --rm -p 127.0.0.1:8080:80 oc-docs:local`. Check a deep link such as `/api` and confirm that a missing page returns HTTP 404. For the published image, see [build triggers, scan results and rollback](https://github.com/OpenConditions/openconditions/blob/main/docs/docker-contexts.md#publish-the-documentation-image).
