# Contributing to OpenConditions

Use [Discussions](https://github.com/OpenConditions/openconditions/discussions) for questions and open-ended ideas, the [issue forms](https://github.com/OpenConditions/openconditions/issues/new/choose) for bugs and proposals, and [private reporting](SECURITY.md) for suspected vulnerabilities. Read the [Code of Conduct](CODE_OF_CONDUCT.md) and [CLA](#licensing-and-the-cla).

## Ways to contribute

| Task                                                                       | Start here                                                                                                                                  |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Add or fix a feed                                                          | [Add a feed](docs/adding-feeds.md) and [inspect a sample](docs/feed-inspection.md)                                                          |
| Research a source                                                          | [Catalogue discovery](docs/feed-discovery.md)                                                                                               |
| Change GeoJSON, JSON-LD, TraFF, CIFS, DATEX II, SSE or Valhalla exclusions | [Publishers](packages/publishers)                                                                                                           |
| Change a record type or how it is stored                                   | [Model](packages/model), [roads module](packages/model-roads), [core](packages/core) and [database migrations](docs/database-migrations.md) |
| Change how polls, changes or maintenance run                               | [Work and locks](docs/work-and-locks.md)                                                                                                    |
| Work on the Python map matcher                                             | [OpenLR resolver](services/openlr-resolver)                                                                                                 |
| Change what appears in OpenMapX                                            | [OpenMapX integrations](integrations/README.md)                                                                                             |
| Improve instructions                                                       | [Write and check documentation](docs/documentation.md)                                                                                      |

For a supported feed format, edit the regional JSONC file under `feeds/<domain>/`. A new format may need a parser and domain adapter. Before enabling a feed, check the publisher's reuse terms, attribution, access conditions and rate limits. Record the [rights evidence](docs/adding-feeds.md#licences-and-terms) and preserve restrictions on redistribution. Catalogue discovery can flag gaps and overlaps for review.

## Issues and triage

Search [existing issues](https://github.com/OpenConditions/openconditions/issues) first. For a bug, describe what happened, what you expected and what you tried, even if it happens only occasionally. Include the affected component, feed ID and environment where relevant. Identify the running image digest, package version or release asset if you can. A local Git commit identifies only that checkout. Remove credentials, private URLs and personal data from examples and logs.

For a feature, describe who needs it and why. Use the Feed request form for a specific source and share any public documentation or terms you have. Leave unknown details for triage. Use Task for a bounded change or investigation.

Maintainers follow [issue triage](docs/issue-triage.md) to classify reports and ask for missing details. Before starting substantial work, agree on the scope, dependencies, open decisions and how to verify the result. A small, well-defined fix can go straight to a [pull request](#issues-and-pull-requests).

## Project governance

OpenConditions is founder-led. Florian Rachmann is the project steward and makes the final decisions on project direction, licensing and releases. The goal is to keep a fully functional, self-hostable open-source edition available alongside any commercial offerings. The [CLA](CLA.md#open-source-commitment) sets out the steward’s specific obligations to contributors.

Propose major architectural or licensing changes in [Discussions](https://github.com/OpenConditions/openconditions/discussions) or a public issue before starting work. Describe who would be affected and what alternatives you considered. Maintainers invite feedback and record the decision and its reasons in the public thread. Report [security issues](SECURITY.md) privately.

If you’d like to maintain a component you regularly work on, start a discussion with examples of your contributions and the responsibilities you want to take on. If the steward invites you to maintain it, agree on those responsibilities together and record them publicly.

Maintaining a component doesn’t make you the project steward. Before a voluntary handover, the outgoing steward will explain the change in the repository, name the successor and give the effective date. The successor must accept the CLA obligations in writing.

### Interoperability and independent projects

For a [federation protocol](docs/federation-protocol.md) change that affects other peers, start or join an [Ideas discussion](https://github.com/OpenConditions/openconditions/discussions/categories/ideas) before writing code. Describe the problem, who needs the change and which alternatives you considered. Use a sample request and response to show what happens when the publisher upgrades first and when the subscriber upgrades first.

Invite independent implementers to try the example and operators to flag migration problems. Maintainers explain the decision in the same discussion and link the PR. Update the specification and [test vectors](docs/federation-protocol.md#9-test-vectors) together. Clarifications and small fixes that preserve compatibility can go straight to a PR.

For an independent implementation, see the [reuse terms for the specification and examples](LICENSING.md#reusing-the-federation-protocol). We welcome independently maintained libraries under compatible licenses. Link to the upstream project and its terms when proposing a dependency. Contribute upstream under its own rules. If several projects depend on a shared specification, anyone can propose joint governance in Discussions, including who would review changes and decide compatibility questions.

## Development setup

See [Development setup](docs/development.md) to trace a record from a feed to the API. For site-only changes, use the [standalone documentation build](docs/documentation.md#build-and-preview).

Use Node 26 from [`.nvmrc`](.nvmrc) and the pnpm 12 version pinned in [`package.json`](package.json). From the repository root, run `pnpm install --frozen-lockfile`. Build the workspace with `pnpm build` before running a service or testing workspace exports directly. The database test suites need Docker.

To run ingest, follow the [local trial](docs/getting-started.md) with a disposable PostGIS database. The first start runs migrations, binds the database to the instance ID and secrets key, and starts polling enabled feeds. Keep the same ID and key on later starts.

For the OpenLR resolver, use a Python 3.12+ virtual environment. CI uses Python 3.15. Install the locked dependencies from the repository root.

```bash
cd services/openlr-resolver
python scripts/check_dependencies.py
python -m pip install --require-hashes --only-binary=:all: -r requirements-build.txt
python -m pip install --require-hashes --no-build-isolation -r requirements-dev.txt
```

## Quality bar

Run the checks for your change from the repository root. CI checks every PR, including documentation changes. Report the checks you ran, the results and any gaps.

| Change                                                                   | Local checks                                                                                                                                                                                         |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Documentation                                                            | Run `pnpm exec prettier --check CONTRIBUTING.md`, substituting the files you changed. For the site, [build, check links and inspect the result](docs/documentation.md#build-and-preview).            |
| Issue forms or labels                                                    | Check formatting, validate the YAML or JSON and run `pnpm exec vitest run --project unit scripts/__tests__/issue-triage.test.ts`. Verify GitHub rendering and assignment separately on real reports. |
| Node behavior                                                            | Run [focused tests](#testing) while editing and `pnpm verify:full` before review. The full check requires Docker and PostGIS.                                                                        |
| Feed catalogue                                                           | Run `pnpm feeds:lint`. [Live feed checks](docs/feed-liveness.md) contact the provider. Report skipped sources and network failures.                                                                  |
| Resolver, wire formats, federation, integrations, dependencies or images | Run the applicable [additional checks](#additional-checks) below.                                                                                                                                    |

### Node checks

Use these commands to repeat individual parts of verification or run the full set.

```bash
pnpm lint        # Biome, Prettier and the import-boundary gate
pnpm check:policy # egress HTTP, code hygiene, declared imports, integration strings, license metadata, dead files & Knip
pnpm typecheck   # TypeScript 7 across the workspace (turbo)
pnpm check-credentials
pnpm check:compose # the standalone Compose file matches the service manifests
pnpm check:migrations # migrations match the schema code (on a committed tree)
pnpm check:model
pnpm check:feed-schemas
pnpm feeds:lint
pnpm check:ci    # CI outcome and main reconciliation command fixtures
pnpm test        # build workspace dependencies, then all Vitest projects
pnpm check:packed-packages # actual tarball / external ESM, CJS and strict TS consumer
pnpm verify:full # full Node verification, including the packed consumer
```

For the same OpenLR cross-check as CI, install the hash-pinned `packages/openlr/python/requirements.txt` into your Python environment, put it on `PATH` and set `OPENLR_CROSSCHECK=required`. The packed consumer uses the pinned pnpm CLI and may fetch pinned tools and type dependencies from npm. Its receipt records the tarball identity and consumer lock. See [OCPI qualification](packages/ocpi/README.md#qualify-a-tarball-without-publishing) for supplied immutable bytes.

`pnpm test` builds the workspace first. CI and `verify:full` check model artifacts once through `scripts/__tests__/model-artifacts.test.ts`. It compares all generated schema and registry Markdown bytes and rejects missing or obsolete schema files. Model and domain tests check schema semantics and determinism. Use `pnpm check:model` for the standalone check, or `pnpm gen:model` to regenerate artifacts after changing the registry. After changing a message of the federation contract, run `pnpm gen:federation`. Neither commit nor push hooks run these workspace checks.

### Additional checks

`pnpm verify:full` covers the root Node workspace. The following checks run separately. These checks alone cannot confirm live provider or deployment behavior.

For the Python resolver, start at the repository root with the [development dependencies](#development-setup) installed.

```bash
cd services/openlr-resolver
ruff check . ../../scripts ../../packages/openlr/python
mypy app scripts tests ../../scripts ../../packages/openlr/python
OPENLR_POSTGIS_TESTS=required python -m pytest
```

This matches CI and requires Docker plus the resolver's locked development dependencies. PostGIS tests use their own disposable PostgreSQL 19 server, never an operator database. Local `python -m pytest` defaults to optional database availability. Missing Docker or Testcontainers skips the database cases. Required mode fails if those cases are skipped or omitted. Use optional mode for focused non-database tests. Unknown mode values fail.

The [native importers](importers/README.md) are a Rust workspace. Its README lists the checks CI's `native importers` jobs run. Without Rust, `importers/build.sh` builds them in Docker.

For independent interoperability checks, return to the repository root and run `pnpm build`. CI's `interop` job uses JDK 17, a C++20 compiler, Boost.Regex, Python 3.15 and network access. See the [TraFF reader prerequisites](docs/traff.md#independent-reader-checks).

```bash
bash scripts/traff-interop/check.sh # TraFF feeds through libtraff and CoMaps
bash scripts/tuf-interop/check.sh   # registry TUF repositories through python-tuf, both ways
```

The OpenMapX integrations (CI's `integration archives` job) are a separate pnpm workspace in `integrations/`, outside the root `pnpm test` and `verify:full`. First populate `integrations/.sdk/` with the pinned OpenMapX packages as [`integrations/README.md`](integrations/README.md#acquiring-the-pinned-openmapx-sdk-and-cli) explains. Then run the following commands from the root.

```bash
pnpm integrations:install # frozen install of the integrations' own lockfile
pnpm integrations:check   # type check, Vitest and openmapx-ext lint of both integrations
pnpm integrations:build   # the two integration archives and the acceptance program
```

For dependency changes, install the Node and Python development dependencies and the integration workspace, then run the production audits and check the Python build prerequisites.

```bash
pnpm audit:production # pnpm audit + pip-audit, with zero findings required
node scripts/check-production-audits.ts --integrations # the integrations' lockfile, same policy
(cd services/openlr-resolver && python -m pip_audit --strict --require-hashes --disable-pip -r requirements-build.txt)
```

Container images are separately built, exercised with disposable PostGIS/native runtime probes, scanned at every severity and bound to OCI/SBOM artifacts in CI. See [container qualification](docs/container-qualification.md) for the explicit local command, supported qualification platform, cleanup and acceptance limits. `verify:full` does not build these images. The full CI run on `main` can also retain [API-bound image evidence](docs/trusted-main-image-evidence.md). PR artifacts and these factual receipts grant no release or publication authority.

### Git hooks

- The **pre-commit** hook runs `node scripts/check-staged.mjs`. It checks staged TS/JS/JSON/JSONC with Biome and Markdown/YAML with Prettier, using staged configuration and existing ignore rules. Feed JSONC keeps its trailing-comma override. Python remains owned by its own tooling. Empty commits do not start pnpm or resolve formatters. Only locally installed tools run. Missing tools fail with an explicit install instruction. No hook downloads dependencies.
- The **commit-msg** hook validates the message against Conventional Commits (commitlint).
- The **pre-push** hook runs no automatic workspace checks, builds, tests or Docker. Run the checks for your change before review. CI enforces the full checks. No shared push lock is used.

The Husky pre-commit hook reads an isolated index snapshot and never formats source files or updates the index. Partially staged files are checked as they would be committed, even when the working copy is different. If a check fails, format/fix the working file, inspect the diff and stage only the intended hunks (`git add -p`). An index or HEAD change during checking fails and requires a retry. Concurrent changes are preserved. Added/renamed regular files are checked. Deleted files, symlinks and files owned by other tooling are not followed or checked. Run `pnpm check:staged` to repeat the hook manually.

### Main validation and required checks

CI splits the unit and integration tests across three parallel jobs, `test (1/3)` to `test (3/3)`. Vitest assigns each file to one job. To repeat one part locally, run `pnpm test --project unit --project integration --shard=1/3`. The `typecheck / test` job runs the static checks and the packed package tests.

On pull requests, merge groups and pushes to `main`, CI reports `required CI` after checking source validation, TypeScript, split tests, Python, independent interoperability, production audits, integration archives and container image qualification. A failed, cancelled, missing or unexpectedly skipped job fails the aggregate. The weekly schedule runs only source validation and the production audit. Only that event allows the other jobs to be skipped.

`full main qualification` requires all jobs listed above and the aggregate to pass for the exact commit on a push to `main` or a manual CI run on `main`. Weekly audits, PR runs and merge groups cannot qualify that commit.

`Reconcile main validation` checks current main after CI/Dependabot completion and at minutes 17 and 47 each hour. It runs trusted default-branch code without installing dependencies or reading PR artifacts. The Actions token can dispatch CI, with an independently read `expected_main_sha`; CI rejects a stale SHA before installing dependencies. Native Dependabot auto-merge is unchanged.

The dispatcher deduplicates pending full runs and successful, fully qualified run attempts. It permits one automatic recovery per SHA, identified by the reserved `Main validation recovery <sha>` run title. Ambiguous or missing actor metadata still consumes that budget. If recovery fails, inspect the exact run and attempt and repair the cause. To retry as a maintainer, open **Actions → CI → Run workflow**, select **main** and leave `expected_main_sha` empty. A failed or ambiguous dispatch request is not retried in the same invocation. The next backstop reads retained runs before deciding. API reads have at most three transient retries within a 60-second request budget. No new credentials are required.

Run history can expire under GitHub's [retention policy](https://docs.github.com/en/organizations/managing-organization-settings/configuring-the-retention-period-for-github-actions-artifacts-and-logs-in-your-organization). To keep expiration from resetting the recovery budget, automatic dispatch is limited to the first 23 hours after a verified GitHub-created commit (the `web-flow` committer). The immutable signed commit time anchors this window. New runs, triggers and schedules cannot extend it. Older, unsigned, non-GitHub or unverifiable commits fail closed and require the explicit main dispatch above. Retained successful full qualification and already pending full runs remain valid independently of that automatic-dispatch cutoff. This limits recovery availability when scheduling is delayed. It does not relax any gate.

Reconciliation validates the current `main` commit. If several PRs merge automatically in quick succession, intermediate commits can be skipped. Allow until the next half-hour check plus GitHub queue and run time. Scheduling delays can extend that window. Confirm the full qualification marker on the exact commit after a bot merge. Before changing required checks, verify the new workflows on a real PR and retain existing coverage until you have read back the updated rules.

### Testing

The root `vitest.config.ts` defines the `unit`, `integration` and `packed` projects. The OpenMapX integrations have [separate checks](#additional-checks). The packed-package tests run last, with one worker, so external installs and compilers run separately from the application suites. Use `pnpm exec vitest run --project packed` to run them alone.

The integration project runs after the unit project, two files at a time, against one PostGIS container its global setup starts and migrates as a template (`OC_TEST_POSTGIS_PROFILE=pg16|pg18|pg19` picks the server, PG19 by default). Dedicated federation/storage servers and the disposable restriction smoke honor the same profile while keeping their own containers and transaction horizons. Each checks and logs its physical server major before migrations. An invalid profile fails before container startup. The opt-in public-stream benchmark keeps its PG16 baseline, and the opt-in client-attribution experiment deliberately uses PG18.

CI runs PG19, the server OpenMapX installs. Before you use SQL that depends on the server version, also run the tests on PG18 for OpenMapX installations that have not upgraded, and on PG16 for other operators' databases. The PG16 image runs on amd64 only. Run these commands from the repository root.

```bash
pnpm test                                  # build, then all three projects
pnpm test:unit                             # build, then tests without Docker
pnpm test:integration                      # build, then disposable database tests
OC_TEST_POSTGIS_PROFILE=pg18 pnpm test:integration # the same on PG18
pnpm exec vitest run --project unit packages/core # targeted run after building
pnpm test:coverage                         # V8 coverage report (written to coverage/)
```

### Test conventions

- **Co-locate** tests as `*.test.ts` next to the code (or a sibling `__tests__/`).
- **Keep parsers/emitters pure** and test them table-driven against captured fixtures. Most of `roads` and `publishers` is tested this way.
- **Database-backed suites** use `*.integration.test.ts` and take a fresh database cloned from the migrated template with `createTestDatabase()` from `@openconditions/test-database`. Keep them deterministic and independently seeded. Only suites that observe the server as a whole (its version and WAL, or the transaction horizon the federation outbox fence reads) start a container of their own.
- The scripts build dependencies first because workspace exports resolve to `dist`. Direct `vitest` invocations assume an up-to-date build. Unit runs use four workers and integration runs two. Use `--maxWorkers` to adjust for the available memory.

### Code style

- Biome handles formatting and linting. Configuration lives in `biome.json`. `pnpm format` writes formatting. `pnpm exec biome check --write .` also applies safe lint fixes and sorts imports. Don't reformat unrelated code in a feature PR.
- Biome cannot parse Markdown or YAML, so Prettier owns exactly those extensions and nothing else. One tool per file type, so the two never format the same file. The feed catalogue (`feeds/**/*.jsonc`) is JSONC, formatted by Biome with trailing commas, and is additionally checked by `pnpm feeds:lint`. `pnpm feeds:check <file…>` fetches and parses the feeds of region files live. See [`feeds/README.md`](feeds/README.md).
- The `useLiteralKeys` rule is off because parsers use index access for untyped source payloads. Tests can use non-null assertions on known fixtures.
- Architecture import boundaries live in `scripts/check-import-boundaries.ts` rather than in the linter, because Biome has no `no-restricted-syntax` equivalent. `scripts/__tests__/architecture-guards.test.ts` is their specification.
- TypeScript everywhere on the Node side. Avoid `any`. Prefer `unknown` plus a narrowing type guard at the boundary.
- Don't add divider comments (`// ----` or `// ====`).
- Add a comment only when the _why_ is non-obvious. Don't narrate the _what_. Well-named identifiers cover that.

### Commit messages

Commit messages and PR titles use [Conventional Commits](https://www.conventionalcommits.org). Husky runs commitlint on local messages. The `pr-title` workflow checks PR titles.

```text
feat(roads): add the Open511 parser for the BC feed
fix(ingest): keep last-good rows when the site table fetch fails
docs(readme): document the public emitter feeds
```

### Conditional release information

Explain compatibility changes, migrations, configuration and any operator action in the PR. Authors and reviewers decide when a public package change deserves a Changeset or a product note would help with release preparation. Routine work needs no declaration, waiver or mandatory fragment. Bots follow the same source checks. See [release information](docs/release-information.md) for public package notes and version validation.

## Issues and pull requests

1. Discuss substantive work in an issue or [Discussions](https://github.com/OpenConditions/openconditions/discussions). Create a branch from `main` in your fork or the shared repository.
2. Update the existing guide when your change affects a reader's task. Remove obsolete steps and check the examples and links.
3. Run the [checks for your change](#quality-bar). Open a PR with a [Conventional Commit title](#commit-messages). Workflows from external forks need maintainer approval before they run.
4. Check the CI results, address review comments and keep the final title, description and attribution accurate. They become the squash commit message.

### Descriptions and visual evidence

Explain the problem and the resulting behavior. Link related work and use closing keywords only if the PR completes the issue. Describe how to repeat your checks, what you observed and which checks remain. Distinguish local results from hosted CI, live provider responses and deployed behavior. Include any [release and upgrade impact](#conditional-release-information). Combine or omit unused template sections.

For visible changes to the OpenMapX application, put inspected screenshots beside the explanation. Show labeled before and after views with comparable data and viewports, or a contextual after view for a new screen. Include affected states and relevant mobile or desktop views. Redact personal data, credentials and private locations. Check that the hosted images open after upload. A recording can supplement screenshots. Documentation, configuration, backend and catalogue changes with no visible UI effect need no screenshots.

Write natural paragraphs without manual line wrapping. Preserve intentional Markdown breaks, code, tables, diagnostic logs and attribution.

### AI assistance and accountability

You can use AI tools and coding agents for authorized work. You are responsible for understanding the change, checking its accuracy, verifying it and responding to review. The same checks and screenshot requirements apply. Report only what you observed. Preserve meaningful provenance and credit quoted AI output where relevant. No AI declaration, footer or list of tools or models is required. Answer honestly if asked.

## Maintainer guides

- [Issue automation](docs/issue-triage-automation.md), [security triage](docs/security-triage.md) and [link monitoring](docs/link-monitoring.md)
- [Docker contexts](docs/docker-contexts.md), [container qualification](docs/container-qualification.md) and [image evidence](docs/trusted-main-image-evidence.md)
- [Validate road restrictions](docs/road-restrictions-local-validation.md), [measure observation writes](docs/observation-write-load.md) and [check location references](docs/location-reference-research.md)
- [Release information](docs/release-information.md) and [release procedure](docs/releases.md)

## Repository protection

All changes to `main`, including maintainer changes, go through a PR. Independent approval is optional. Required checks must pass and every review conversation must be resolved. Address the finding, explain a disagreement or agree on a follow-up before resolving a thread. Approval to run a fork workflow is separate from code review.

Before adding a PR to the merge queue, check the title and body. They become the squash commit message. GitHub tests the change on top of `main` and any PRs ahead of it, then merges it automatically if the checks pass. You don't need to update the branch every time `main` changes. If GitHub removes the PR from the queue, check the reason, fix the problem and queue it again when ready.

Check the [repository guardrails](docs/repository-guardrails.md) for the active rules, required workflows and maintainer emergency process. Agents have no standing authority to bypass checks or push directly to `main`.

## Licensing and the CLA

OpenConditions uses AGPL-3.0-or-later for the ingest, contributions and federation services, the OpenMapX integrations and several internal packages. The standalone OpenLR resolver and reusable libraries such as `@openconditions/contrib-client` use Apache-2.0. Check the [code inventory](LICENSING.md#code-inventory) for your component.

Read the [individual Contributor License Agreement v3](CLA.md) before signing. You keep ownership and your moral rights. You can discuss an idea, share a draft or review a PR without signing. Tell us when a draft is ready for inclusion.

The steward can offer proprietary licenses for your work. Under [Section 2](CLA.md#open-source-commitment), the steward must publish the source of the parts they use by the first merge, distribution, license grant or use in a service offered to others. That includes a patch used in a hosted service even if the PR never merges. Other changes can stay private where the applicable licenses allow.

### Signing once

When CLA Assistant asks, open the [archived terms](https://github.com/OpenConditions/openconditions/blob/5846b4e413ae7028f09c0e7f3c880f3fb05c4751/agreements/v3.md). If you agree and have permission to contribute, post the following sentence as a comment on the PR, on its own.

```text
I have read and agree to the OpenConditions CLA v3 (79622d82fd08).
```

Your comment and signature record are public. Opening a PR alone doesn’t sign the CLA. You sign once per repository and version. Your signature covers the changes you’ve submitted for inclusion in your open PRs, subject to the rule for reopened PRs below. Each time you choose to submit another change, including a later commit, you accept the terms for that change. You don’t have to contribute again.

If you signed an earlier version, sign v3 before your open PRs merge, even if the old check is green. If the check stays red, comment `recheck` or ask a maintainer for help.

Once you sign v3 publicly, earlier versions stop applying between you and the steward to anything you submit or discuss afterwards. The steward agrees to stop relying on earlier moral-rights waivers, including for pending and previously accepted work. From then on, the steward’s promises about publishing your source, keeping it available and passing on responsibility for the project also cover your previously accepted work. You grant no new rights over that work. Earlier signatures stay with their original agreements.

### Whose work is in the PR?

- List co-authors and identify third-party material, its source, license, attribution and restrictions. Obtain any employer permission first. Contact the maintainer before submitting work that needs a corporate agreement.
- Before applying a review suggestion, ask the reviewer to submit the change themselves. They can also link to the exact suggestion in a PR comment and explicitly submit it under v3. Check that they’ve signed. If the bot misses a reviewer or co-author, ask them to make a commit under their own account or open a separate PR.
- If someone reopens a PR that closed without merging, each contributor must confirm in a comment which changes they’re resubmitting under v3. You can also submit the work in a new PR. If you’ve signed v3, you don’t need to sign again.
- For a confidential security fix, follow [SECURITY.md](SECURITY.md). Even for an emailed patch, record your acceptance privately with the steward before use. Identify the fix, the archived agreement and the public revision you started from. Agree on any disclosure delay in writing.

## Reporting security issues

Report suspected vulnerabilities privately through [SECURITY.md](SECURITY.md) before opening a public issue or PR.

## Code of Conduct

By participating you agree to follow the [Code of Conduct](CODE_OF_CONDUCT.md).
