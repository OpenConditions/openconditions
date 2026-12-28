# Repository guardrails

Changes to the protected default branch `main` use a pull request. GitHub enforces zero required approving reviews, resolved review conversations, linear history, and protection against branch deletion and force pushes. Code-owner approval and approval of the last push are not mandatory. The [merge queue](#qualify-the-merge-queue) tests changes against the latest base. PR branches do not have to be up to date before joining the queue. Review and checks should remain meaningful even though a human approval is optional.

## Required checks

The main ruleset retains the existing six contexts and requires the complete CI aggregate and dependency review. Each context is bound to its observed GitHub Actions producer (integration ID `15368`):

- `typecheck / test`
- `python lint / test (openlr-resolver)`
- `Validate conventional commit title`
- `check / record signature`
- `Analyze (javascript-typescript)`
- `Analyze (python)`
- `required CI`
- `review dependencies`

`required CI` accepts only successful execution of every applicable source, TypeScript, split test, Python, independent interop, container image, integration archive and zero-finding production-audit outcome. The `integration archives` and `test (1/3)` to `test (3/3)` jobs are required through this aggregate, not as ruleset contexts of their own. The weekly audit-only schedule has its own allowed skips. Dependency review is separately required. Both CodeQL language analyses remain required; a successful analysis does not mean that all security alerts have been resolved. The active native code-scanning rule selects CodeQL with security alerts `high_or_higher` and general alerts `none`; Scorecard is not selected. The separate synthetic `CodeQL` check is not substituted for either language context. See [security triage](security-triage.md) for finding qualification, observed native behavior and remaining acceptance limits.

Successful PR CI is distinct from exact post-merge `full main qualification`. Native Dependabot patch/minor auto-merge remains subject to the applicable protections. Trusted main reconciliation and its bounded recovery behavior are described in [CONTRIBUTING.md](../CONTRIBUTING.md#main-validation-and-required-checks); a legitimate bot merge must still qualify that operational path independently.

## Merge and Actions settings

Squash is the allowed merge method. The default squash commit uses the PR title and body, so edit them before merging when the final change differs from the original proposal.

Remote actions must use full commit SHAs. The allowed-actions policy remains `all`. Workflow tokens default to read access. The repository allows Actions to create and approve pull requests so [release preparation](releases.md) can open a PR. This combined setting grants no approval or merge authority to agents. Grant write permissions only where needed. Review the head diff, workflows and invoked scripts before approving CI for **any external fork contributor**, including returning contributors. Check each update before allowing it to run.

Secret scanning, push protection and immutable releases are enabled. Stage the complete set of assets in a draft before publishing. Correct a published artifact in a new release. These settings confer no release, publication or deployment authority.

## Qualify the merge queue

The [queue rule](https://github.com/OpenConditions/openconditions/rules/30700826) requires squash merges to `main`. GitHub can build two candidates at a time and merges one PR at a time. A candidate includes the changes ahead of it in the queue. Adding a PR authorizes GitHub to merge it when the checks pass. A maintainer may need to enqueue a Dependabot PR because its built-in token cannot add entries itself.

On a queued change, match all eight [required checks](#required-checks) and the native CodeQL rule to the `merge_group` commit. The title and signature jobs report the PR checks already required for admission. Dependency review compares the group's base and head. Keep version PRs isolated so their exact tree can be validated. After merge, confirm [full main qualification](../CONTRIBUTING.md#main-validation-and-required-checks) separately on the resulting commit.

If a required check is missing, remove the affected entry and inspect the workflow trigger, job name and GitHub App. For a queue-wide failure, record the current rules and disable only the queue rule while repairing it. Keep the existing checks and severity rule in force. Before reactivation, verify that the workflows on `main` handle `merge_group` and that all eight checks pass on a real PR. Test the queue again with an authorized low-risk change.

## Contributor agreements

The required `check / record signature` job uses the base branch workflow. Never check out a contributor's branch in that job. The pinned assistant uses the job token to update the same repository's `cla-signatures` branch. Keep linear history and block force pushes and deletion there. Requiring a PR for each signature would prevent the bot from writing. Check the commit history as well as the current contents when investigating a record.

Before merging, match the signers to the actual authors, including co-authors and people behind automated submissions. The assistant looks at the first 100 commits, uses the linked author or a fallback committer and reads only the first page of PR comments. Split large submissions, correct unlinked identities and resolve missing signatures before merging. A green check cannot establish authorship, employer permission or rights to third-party material.

For a new agreement, review the exact UTF-8 bytes of `CLA.md`. Start an archive branch from the latest `cla-signatures`. Add only the identical `agreements/vN.md` and a new `signatures/cla/vN-<sha256>.json` with the document version, path, SHA-256 and an empty `signedContributors` array. Use the full archive commit in the document link and the first 12 hex digits of the document SHA-256 in the new signing statement. Update the workflow, contributor guide and tests together. Never reuse an earlier statement, move signatures or overwrite historical terms.

After review, pause merges and drain the queue. Before queueing the workflow change, fast-forward `cla-signatures` to the reviewed archive commit. If a signature arrived in the meantime, rebuild the archive commit on the new tip and update the pinned links for review. Never force-push. Check the archived bytes against `CLA.md`, the digest against the ledger path and metadata, and the previous records against the parent commit.

For every open PR after the change, request a new commit to trigger the updated base workflow. If a PR was closed at signing, have the author resubmit the work under the current terms. Unlock any previously locked discussion before requesting signatures. Confirm the current agreement, signer record and successful check on the current head before merging or queueing. A previous green check can survive a policy change. If a write races, check branch history and comment `recheck` on the PR. The assistant matches retries by branch name, which can coincide across forks. If necessary, rerun the failed `pull_request_target` check for this exact PR and commit after confirming the record. The queue relies on the individual PR checks.

## Organization access and succession

Keep base repository permissions at **None**. Grant access explicitly and reserve repository creation, visibility changes, deletion and transfer for owners. Limit repository administrators to people trusted to invite outside collaborators. Review invitations and GitHub App access when roles change. Use GitHub's recommended security configuration for new public repositories. Check existing repositories separately, especially those with custom CodeQL workflows.

Require two-factor authentication. Before enforcing secure methods only, check everyone affected, including owners and outside collaborators. Test an independent backup factor and store recovery codes offline. Never put credentials or recovery material in this repository. Verify the organization's domain with GitHub's DNS challenge and keep control of the registrar and its recovery mailbox documented privately.

With one owner, losing account access can prevent anyone from administering the organization. Choose a trusted successor and arrange a second owner with explicit authorization while the current owner can still sign in. Have the successor test access independently. Inventory DNS, package registries, release environments, signing keys, Actions integrations and security notifications. Use individual accounts and rotate credentials on handover. Record the stewardship transfer required by the CLA separately. Confirm access and delivery before removing the outgoing owner's access. If locked out, use [GitHub account recovery](https://docs.github.com/en/authentication/securing-your-account-with-two-factor-authentication-2fa/recovering-your-account-if-you-lose-your-2fa-credentials).

## Maintainer emergency process

Repository administrators have a pull-request-only emergency bypass. This preserves a PR and its audit trail; it does not authorize routine direct pushes to `main`. Agents never have standing bypass or merge authority.

An administrator considering an emergency bypass must record the incident reason in the PR, identify each failed or unavailable check, describe the verification that was possible, and name the follow-up needed to restore ordinary checks. Resolve review conversations and preserve evidence of the bypass. Normal work waits for the checks; recurring failures are repaired instead of repeatedly bypassed. A bypass must not be used to perform a release or deployment without its separate authorization.

## Private security reporting

Use [Report a vulnerability](https://github.com/OpenConditions/openconditions/security/advisories/new) from the public [Security page](https://github.com/OpenConditions/openconditions/security). GitHub sign-in is required to submit a report. Maintainers with advisory permissions can create a draft advisory directly. See [SECURITY.md](../SECURITY.md) for the email fallback, best-effort response targets, credit, anonymity and safe harbor.

Public discovery and the enabled repository setting can be checked without submitting a vulnerability. They do not prove that an independent signed-in non-maintainer can complete the form, that an owner has reviewed notification routing, or that the fallback mailbox is monitored. Those account and delivery checks require separate evidence; do not send test reports or email merely to label them accepted.
