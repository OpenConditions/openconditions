# Issue triage

The [issue forms](../.github/ISSUE_TEMPLATE/) request native Bug, Feature and Task types. Feed requests use Feature with `feed`. Check rendering, automatic type assignment and labels on a real report after a form change. Local validation alone cannot confirm how GitHub handles the form. Route suspected vulnerabilities through [private reporting](../SECURITY.md).

## Intake and evidence

Use Bug for observed unexpected behavior, Feature for a desired capability and Task for bounded work. A reported bug can remain unconfirmed. Keep uncertain classification for maintainer review and ask for specific missing facts without requiring a diagnosis, a latest-main checkout or invented estimates.

When possible, identify the running image by repository and digest, or give the package version, release asset or deployment identifier. A local Git commit identifies only that checkout. Preserve reproduction attempts, intermittent behavior, actual results, timestamps and useful measurements. Keep logs, tables, links and attribution intact. Redact secrets and personal data before posting.

Feed requests can cover roads, fuel, parking, charging, cameras, hazards, weather, vehicles or border. Reporters can leave format, access or license details unknown. Confirm [reuse rights and attribution](../feeds/README.md#licences-and-terms), rate limits and access conditions before activating a feed. Supported formats can use regional JSONC entries in the [catalogue](../feeds/README.md). New formats may need a parser and domain adapter. Check the [ingest domain registry](../services/ingest/src/domains.ts) for current support.

## Target labels

The [label definitions](../.github/labels.json) list the expected names, colors and descriptions. [GitHub only adds form labels that already exist](https://docs.github.com/en/communities/using-templates-to-encourage-useful-issues-and-pull-requests/syntax-for-issue-forms). Before changing a label, check the forms, Dependabot, atlas and release PRs, feed and link reports, and [issue lifecycle](issue-triage-automation.md). Run `pnpm exec vitest run --project unit scripts/__tests__/issue-triage.test.ts` from the repository root. Compare the definitions with active repository labels separately.

Classify issues with native types and PRs with Conventional Commit titles. Identify generated reports by their author and the producer's title, branch or report marker. Avoid adding generic automation labels or one label per library, language or protocol.

## Maintainer decisions

Keep `needs-triage` until the initial review is complete. Assign a type and relevant labels based on the evidence. Use `needs-info` while a specific linked question awaits an answer. Use `blocked` for a named dependency or decision and explain what would unblock the work. Link dependencies in GitHub where possible. Check whether a reply resolves the question or blocker before removing either label.

Before scheduling implementation, agree on the problem or use case, scope, exclusions and how to verify the result. Resolve or assign blocking decisions. For an investigation, name the questions to answer and the evidence to deliver. Split large efforts into linked tasks that can be verified independently. An issue can stay in the backlog after initial triage.

Anyone can see Priority and Effort on public issues. Both fields are optional. Set Priority according to the issue's current importance. Estimate Effort for the full scope of the issue, including work already completed. A merged PR alone doesn't reduce that estimate. Leave either field unset until the evidence supports a value.

Start date and Target date are optional and visible only to organization members. If you change field visibility, keep the existing field and option IDs.

The [issue lifecycle](issue-triage-automation.md) adds `needs-triage` to eligible new and reopened issues. It removes `needs-triage`, `needs-info` and `blocked` on an eligible close. Preserve closure reasons and links to duplicates or follow-up work. Review delayed, ambiguous or failed transitions manually rather than assuming the automation completed them.

Feed and link monitoring distinguish completed healthy/unhealthy checks from execution or reporting failures. Keep report diagnostics and useful provenance, including source, run, time and coverage when present. A partial or keyless check is not proof that every feed recovered. Review healthy results manually. Monitoring never closes or reopens issues automatically. Resolve a report only with evidence relevant to its failure and preserve its history. Real provider and native reporting acceptance remain separate from source and fixture checks.

## Writing and migration

Write paragraphs naturally without manual prose hard wrapping. Preserve intentional Markdown, code, diagnostic bytes, measurements and attribution. Do not cosmetically rewrite bot reports or other authors' comments. Historical text changes need their own factual review and exact before/after receipts.

Before live migration, refresh labels, issue/PR metadata, hashes, updated times, native types and field values. Keep an exact operation manifest and abort on drift. Migrate references and justified record metadata before deleting obsolete labels. Retain duplicate and closure context and send uncertain classifications for human review. Re-read each write after activation. Historical writing, organization/account activation and legal/CLA terms remain separate from source producer updates.
