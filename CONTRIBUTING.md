# Contributing to OpenConditions

Thanks for your interest in contributing. OpenConditions is an open, federated
**live-conditions data commons** — the dynamic layer (road incidents, roadworks,
closures, hazards, congestion) that complements OpenStreetMap's static map. Its
reference consumer is [OpenMapX](https://openmapx.com), but the data and the
libraries are meant to be reused anywhere.

Have a usage question or an idea to discuss? Please start in
[GitHub Discussions](https://github.com/openconditions/openconditions/discussions)
rather than the issue tracker — see [SUPPORT.md](SUPPORT.md). All participation is
covered by our [Code of Conduct](CODE_OF_CONDUCT.md).

## Ways to contribute

- Feed additions use the [multi-domain catalogue](feeds/README.md). For a supported format, add or update a regional JSONC entry under `feeds/<domain>/`; a new format may also need parser and domain-adapter work. The ingest service's domain list is in [`services/ingest/src/domains.ts`](services/ingest/src/domains.ts). Link source documentation, reuse terms and required attribution.
- **Emitters** — outbound projections to standard wire formats live in
  [`@openconditions/publishers`](packages/publishers) (GeoJSON, JSON-LD, TraFF,
  DATEX II, SSE, Valhalla exclusions).
- **The data model** — record classes and the registry live in
  [`@openconditions/model`](packages/model) and its domain modules (roads:
  [`@openconditions/model-roads`](packages/model-roads)); read helpers and the
  database schema in [`@openconditions/core`](packages/core). Schema changes
  follow [database migrations](docs/database-migrations.md).
- **The OpenLR resolver** — the Python map-matcher in
  [`services/openlr-resolver`](services/openlr-resolver).
- **Bug reports / feature requests** — file an issue with reproduction steps and
  your environment (which feeds are configured, the affected component, and the
  version / commit SHA).
- **Documentation** — the README and per-service READMEs welcome improvements.

For on-demand research into additional public catalog listings, use the [catalog discovery command](docs/feed-discovery.md). Its reports retain rights, access and overlap uncertainty for human review.

## Development setup

Requirements:

- Node 26 (`.nvmrc` is authoritative)
- pnpm 12 (the version is pinned in `package.json` `packageManager`)
- Docker if you want to run the testcontainers-based suites or PostGIS locally
- Python 3.12+ only if you work on the OpenLR resolver

```bash
pnpm install

# Run the ingest service against a local PostGIS (any reachable PostGIS works),
# with a secrets key kept in a file Git ignores and a development instance id;
# the database is sealed to both on the first start:
[ -f .secrets-key ] || (umask 077 && openssl rand -hex 32 > .secrets-key)
DATABASE_URL=postgres://postgres:postgres@localhost:5432/openconditions \
OPENCONDITIONS_SECRETS_KEY_FILE="$PWD/.secrets-key" \
OPENCONDITIONS_INSTANCE_ID=dev.localhost \
  pnpm --filter @openconditions/ingest dev

# Work on the Python resolver:
cd services/openlr-resolver
python scripts/check_dependencies.py
python -m pip install --require-hashes --only-binary=:all: -r requirements-build.txt
python -m pip install --require-hashes --no-build-isolation -r requirements-dev.txt
```

## Quality bar

Every PR must pass the same checks CI runs.

TypeScript / Node:

```bash
pnpm lint        # Biome + the import-boundary gate
pnpm check:policy # egress HTTP, code hygiene, declared imports, integration strings, dead files & Knip
pnpm typecheck   # TypeScript 7 across the workspace (turbo)
pnpm check-credentials
pnpm check:migrations # migrations match the schema code (on a committed tree)
pnpm check:model
pnpm check:feed-schemas
pnpm feeds:lint
pnpm check:ci    # CI outcome and main reconciliation command fixtures
pnpm test        # build workspace dependencies, then all Vitest projects
pnpm check:packed-packages # actual tarball / external ESM, CJS and strict TS consumer
pnpm verify:full # all Node checks above, including the packed consumer
```

`verify:full` includes lint/import boundaries, policy/dead-code gates, workspace and script types, generated credentials, the migrations drift gate, model artifacts, feed schemas, feed lint, the full Node suite and the packed-package consumer. The latter uses the pinned pnpm CLI and may fetch pinned consumer tools/type dependencies from npm; it retains the actual tarball identity and consumer lock in its receipt. See the [OCPI qualification instructions](packages/ocpi/README.md#qualify-a-tarball-without-publishing) for supplied immutable bytes. It needs Docker/PostGIS for database tests. For the same OpenLR cross-check as CI, install the hash-pinned `packages/openlr/python/requirements.txt` into your Python environment, put it on `PATH` and set `OPENLR_CROSSCHECK=required`. This command does not run the separate resolver checks, independent interop, dependency audits or container qualification below, or prove live provider/deployment behavior. For a docs-only change, use scoped Prettier checks; for Node behavior, run focused tests while iterating and `verify:full` before review. Resolver, wire-format/federation and dependency changes also need their corresponding checks below. CI retains every applicable gate on every PR.

Model artifact drift is checked once in CI and `verify:full`, by
`scripts/__tests__/model-artifacts.test.ts` during `pnpm test`. That command builds the workspace
first. The test compares all generated schema and registry Markdown bytes and rejects missing or
obsolete schema files; model and domain tests retain schema semantics and determinism coverage.
Use `pnpm check:model` for the standalone check, or `pnpm gen:model` to regenerate artifacts after
changing the registry. Neither commit nor push hooks run these workspace checks.

Python (the resolver):

```bash
cd services/openlr-resolver
ruff check . ../../scripts ../../packages/openlr/python
mypy app scripts tests ../../scripts ../../packages/openlr/python
OPENLR_POSTGIS_TESTS=required python -m pytest
```

This matches CI and requires Docker plus the resolver's locked development dependencies.
PostGIS tests use their own disposable PostgreSQL 19 server, never an operator database.
Local `python -m pytest` defaults to optional database availability; missing Docker or
Testcontainers skips the database cases. Required mode fails if those cases are skipped
or omitted. Use optional mode for focused non-database tests; unknown mode values fail.

Independent implementations (CI's `interop` job; JDK 17+, Python 3.15 and network
access, after `pnpm build`):

```bash
bash scripts/traff-interop/check.sh # TraFF feeds through the pinned libtraff reader
bash scripts/tuf-interop/check.sh   # registry TUF repositories through python-tuf, both ways
```

The OpenMapX integrations (CI's `integration archives` job) are a separate pnpm workspace in `integrations/`, outside the root `pnpm test` and `verify:full`. First populate `integrations/.sdk/` with the pinned OpenMapX packages as [`integrations/README.md`](integrations/README.md#acquiring-the-pinned-openmapx-sdk-and-cli) explains, then:

```bash
pnpm integrations:install # frozen install of the integrations' own lockfile
pnpm integrations:check   # type check, Vitest and openmapx-ext lint of both integrations
pnpm integrations:build   # the two integration archives and the acceptance program
```

Production dependency audits (after installing both sets of development dependencies):

```bash
pnpm audit:production # pnpm audit + pip-audit, with zero findings required
node scripts/check-production-audits.ts --integrations # the integrations' lockfile, same policy
```

Container images are separately built, exercised with disposable PostGIS/native runtime probes,
scanned at every severity and bound to OCI/SBOM artifacts in CI. See
[container qualification](docs/container-qualification.md) for the explicit local command, supported
qualification platform, cleanup and acceptance limits. `verify:full` does not build these images.
Full owning-main CI can also retain [API-bound image evidence](docs/trusted-main-image-evidence.md).
PR artifacts and these factual receipts grant no release or publication authority.

Git hooks check staged work (Husky):

- **pre-commit** — `node scripts/check-staged.mjs` checks staged TS/JS/JSON/JSONC with Biome and
  Markdown/YAML with Prettier, using staged configuration and existing ignore rules. Feed JSONC keeps
  its trailing-comma override; Python remains owned by its own tooling. Empty commits do not start
  pnpm or resolve formatters. Only locally installed tools run; missing tools fail with an explicit
  install instruction. No hook downloads dependencies.
- **commit-msg** — validates the message against Conventional Commits
  (commitlint).
- **pre-push** — no automatic workspace checks, builds, tests or Docker. Run the appropriate explicit
  commands before review; CI enforces the full checks. No shared push lock is used.

The staged helper reads an isolated index snapshot and never formats source files or updates the
index. Partially staged files are checked as they would be committed, even when the working copy is
different. If a check fails, format/fix the working file, inspect the diff and stage only the intended
hunks (`git add -p`). An index or HEAD change during checking fails and requires a retry; concurrent
changes are preserved. Added/renamed regular files are checked; deleted files, symlinks and files
owned by other tooling are not followed or checked. Run `pnpm check:staged` to repeat the hook manually.

CI re-runs lint, typecheck, the full suite, the Python lint/tests, and both
production dependency audits on every push and PR. The audits also run weekly
so newly published advisories fail without waiting for a source change.

The unit and integration tests run in three parallel jobs, `test (1/3)` to `test (3/3)`. Vitest gives each test file to one of them. To repeat one part locally, run `pnpm test --project unit --project integration --shard=1/3`. The `typecheck / test` job runs the static checks and the packed package tests.

### Main validation and required checks

CI reports `required CI` after checking every applicable outcome: source
validation, TypeScript, the split tests, Python, independent interop, production audits and container image qualification. A
failed, cancelled, missing or unexpectedly skipped job fails the aggregate.
The weekly CI schedule intentionally runs only the production audit and source
validation; its skipped ordinary jobs are allowed only on that event.

`full main qualification` additionally requires successful execution of all
coverage and the aggregate on an exact main push or main manual dispatch. A
successful weekly audit or PR run cannot qualify main.

`Reconcile main validation` checks current main after CI/Dependabot completion
and at minutes 17 and 47 each hour. It runs trusted default-branch code without
installing dependencies or reading PR artifacts. The Actions token can dispatch
CI, with an independently read `expected_main_sha`; CI rejects a stale SHA
before installing dependencies. Native Dependabot auto-merge is unchanged.

The dispatcher deduplicates pending full runs and successful, fully qualified
run attempts. It permits one automatic recovery per SHA, identified by the
reserved `Main validation recovery <sha>` run title; ambiguous or missing actor
metadata still consumes that budget. A failed recovery stays visibly red: inspect its exact run and attempt, repair the cause,
and use **Actions → CI → Run workflow**, select **main**, and leave
`expected_main_sha` empty for an explicit maintainer retry. A failed or ambiguous
dispatch request is not retried in the same invocation; the next backstop reads
retained runs before deciding. API reads have at most three transient retries
within a 60-second request budget. No new credentials are required.

Run history can expire under GitHub's [retention policy](https://docs.github.com/en/organizations/managing-organization-settings/configuring-the-retention-period-for-github-actions-artifacts-and-logs-in-your-organization).
To keep expiration from resetting the recovery budget, automatic dispatch is
limited to the first 23 hours after a verified GitHub-created commit (the
`web-flow` committer). The immutable signed commit time anchors this window;
new runs, triggers and schedules cannot extend it. Older, unsigned, non-GitHub
or unverifiable commits fail closed and require the explicit main dispatch
above. Retained successful full qualification and already pending full runs
remain valid independently of that automatic-dispatch cutoff. This limits
recovery availability when scheduling is delayed; it does not relax any gate.

The backstop validates the current main commit, so intermediate auto-merges can
be coalesced. Its recovery target is the next nominal half-hour interval plus
GitHub queue/run time, not a wall-clock guarantee. Only exact commits with the
full marker are qualified. Source fixtures, PR CI, and actual post-merge bot-path
qualification are separate evidence. Required-check settings are migrated only
after the new producers have real successful PR evidence; keep existing check
coverage until that migration is read back.

### Testing

Tests run from one root `vitest.config.ts`, with `unit`, `integration` and `packed` projects covering packages, services and scripts. The OpenMapX integrations in `integrations/` have their own Vitest configuration and run with `pnpm integrations:check` (see the quality bar). The packed-package process tests run after integration, with one worker, so their external installs and compilers do not overlap the application suites. They remain part of `pnpm test`; use `pnpm exec vitest run --project packed` for a focused run. The
integration project runs after the unit project, two files at a time, against
one PostGIS container its global setup starts and migrates as a template
(`OC_TEST_POSTGIS_PROFILE=pg16|pg18|pg19` picks the server, PG19 by default). Dedicated
federation/storage servers and the disposable restriction smoke honor the same
profile while keeping their own containers and transaction horizons. Each checks
and logs its physical server major before migrations; an invalid profile fails
before container startup. The opt-in public-stream benchmark keeps its PG16
baseline, and the opt-in client-attribution experiment deliberately uses PG18.
CI runs PG19, the server OpenMapX installs. Before you use SQL that depends on
the server version, also run the tests on PG18 for OpenMapX installations that
have not upgraded, and on PG16 for other operators' databases. The PG16 image
runs on amd64 only. Run from the repo root:

```bash
pnpm test                                  # build, then both projects
pnpm test:unit                             # build, then tests without Docker
pnpm test:integration                      # build, then disposable database tests
OC_TEST_POSTGIS_PROFILE=pg18 pnpm test:integration # the same on PG18
pnpm exec vitest run --project unit packages/core # targeted run after building
pnpm test:coverage                         # V8 coverage report (written to coverage/)
```

Conventions:

- **Co-locate** tests as `*.test.ts` next to the code (or a sibling `__tests__/`).
- **Keep parsers/emitters pure** and test them table-driven against captured
  fixtures — most of `roads` and `publishers` is tested this way.
- **Database-backed suites** use `*.integration.test.ts` and take a fresh
  database cloned from the migrated template with `createTestDatabase()` from
  `@openconditions/test-database`; keep them deterministic and independently
  seeded. Only suites that observe the server as a whole (its version and WAL,
  or the transaction horizon the federation outbox fence reads) start a
  container of their own.
- The scripts build dependencies first because workspace exports resolve to
  `dist`. Direct `vitest` invocations assume an up-to-date build. Unit runs use
  four workers and integration runs two; use `--maxWorkers` to adjust for the
  available memory.

### Code style

- Biome handles formatting and linting; configuration lives in `biome.json`.
  `pnpm format` writes formatting; `pnpm exec biome check --write .` also
  applies safe lint fixes and sorts imports. Don't reformat unrelated code in a
  feature PR.
- Biome cannot parse Markdown or YAML, so Prettier owns exactly those
  extensions and nothing else. One tool per file type, so the two never format
  the same file. The feed catalogue (`feeds/**/*.jsonc`) is JSONC, formatted by
  Biome with trailing commas, and is additionally checked by `pnpm feeds:lint`;
  `pnpm feeds:check <file…>` fetches and parses the feeds of region files live.
  See [`feeds/README.md`](feeds/README.md).
- Two recommended rules are relaxed, both for reasons specific to this
  codebase: `useLiteralKeys` is off because untyped source payloads are read
  through index access on purpose, and `noNonNullAssertion` is off in tests,
  where asserting on a known fixture value is the point.
- Architecture import boundaries live in `scripts/check-import-boundaries.ts`
  rather than in the linter, because Biome has no `no-restricted-syntax`
  equivalent. `scripts/__tests__/architecture-guards.test.ts` is their
  specification.
- TypeScript everywhere on the Node side. Avoid `any`; prefer `unknown` plus a
  narrowing type guard at the boundary.
- Don't add divider comments (`// ----` or `// ====`).
- Add a comment only when the _why_ is non-obvious. Don't narrate the _what_ —
  well-named identifiers cover that.

### Commit messages

This repo uses [Conventional Commits](https://www.conventionalcommits.org),
enforced by commitlint via Husky and by the `pr-title` GitHub Action.

```text
feat(roads): add the Open511 parser for the BC feed
fix(ingest): keep last-good rows when the site table fetch fails
docs(readme): document the public emitter feeds
```

## Repository protection

Changes to `main` go through a pull request and the required checks. Independent human approval is optional; all review conversations must be resolved. Merge with squash using the PR title and body. Required checks use loose freshness, with no merge queue. Keep the PR title conventional and its description useful as the resulting commit message.

The [repository guardrails runbook](docs/repository-guardrails.md) lists the required check producers, Actions protections and the maintainer-only emergency process. An agent never has standing authority to bypass checks or push directly to `main`. Report vulnerabilities privately using [SECURITY.md](SECURITY.md).

## Issues and pull requests

Use the Bug, Feature, Feed or Task form to describe observations and the desired outcome. Reproduction attempts, intermittent failures and unknown details are useful; you do not need a diagnosis or the latest main checkout. For installed software, identify its image digest, package version or release asset when possible. A local git HEAD identifies only that checkout.

For a change with uncertain scope, discuss it in an issue or [Discussions](https://github.com/openconditions/openconditions/discussions) before implementation. Small, well-defined changes can go directly to a PR. Start from `main`, use a Conventional Commit title, and explain what changed and why. Link related work when useful.

Record relevant verification, actual results and remaining limits. Keep local tests, hosted CI, deployed behavior and untested assumptions distinct. Note known release or upgrade impact, including migration or configuration work. Docs, backend and catalogue changes need no screenshots. Include visual evidence when it helps assess a visible change.

Write natural paragraphs without manual prose hard wrapping. Preserve tables, code, diagnostic logs, attribution and intentional Markdown breaks. Authors remain responsible for factual claims and verification, including assisted work. Remove unused PR-template sections.

Maintainers use [issue triage](docs/issue-triage.md) to classify work and request missing information. The runbook tracks label migration and native form acceptance; both remain separate activation checks. Required checks must pass and review conversations must be resolved before merging.

## Licensing and the CLA

OpenConditions uses a two-license split: the network services (ingest, contributions API and federation) are AGPL-3.0-or-later, as is the shared persistence projection in `packages/storage` and the OpenMapX integrations in `integrations/`. Other reusable libraries, among them the signing client `@openconditions/contrib-client`, are Apache-2.0, except for the explicitly isolated AGPL probe spike. See [LICENSING.md](LICENSING.md) for the full breakdown.

Contributions are accepted under a Contributor License Agreement
([CLA.md](CLA.md)). You keep ownership of your contributions; the CLA grants the
maintainer the rights needed to keep the project sustainable, including offering
a commercial license alongside the AGPL.

You don't sign anything by hand. When you open your first pull request, an
automated assistant comments asking you to confirm you agree to the CLA by
replying:

```text
I have read the CLA Document and I hereby sign the CLA
```

Your agreement is recorded against your GitHub account and applies to future
contributions, so you only confirm once. If you contribute as part of your job,
make sure you're authorized to agree on your own or your employer's behalf.

## Reporting security issues

Please don't file public issues for security vulnerabilities. See
[SECURITY.md](SECURITY.md) for the private disclosure process.

## Code of Conduct

By participating you agree to follow the [Code of Conduct](CODE_OF_CONDUCT.md).

### Conditional release information

Describe changes and any user action in ordinary PR prose. Authors and reviewers decide when a public package change deserves a Changeset or product notes would help release curation. Routine work needs no machine-readable declaration, waiver or mandatory fragment; bots follow the same source checks. See [release information](docs/release-information.md) for public-only notes and canonical version validation.
