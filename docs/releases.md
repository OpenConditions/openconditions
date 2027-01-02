# Product releases

Use **Actions → Product release** on main. The workflow has three explicit operations:

1. **Prepare** by entering a version and curated notes. CI checks current main and its original image and integration archive artifacts, then opens a preparation PR with nine files. Review `extension.json`, the four service manifests, both [Compose files](../deploy/compose/README.md), the candidate `docs/release-notes/<version>.json` and its notes `docs/release-notes/<version>.md`. GitHub may require a maintainer to start checks on a bot-created PR. The summary links the PR and explains the next step.
2. **Review**: enter the committed version. CI verifies source, images and manifests, runs the bounded installation/recovery and rights/privacy checks, and uploads the complete review artifact. Inspect the readable summary, notes and results. Review has no publication permissions.
3. **Publish**: enter the same version. CI repeats those checks, then waits for one approval in the native `product-release` environment. After approval it rechecks the exact artifact and current source, copies the original tested images without rebuilding, verifies the complete draft assets, publishes the immutable prerelease, and moves preview last. No stable channel is moved.

If importers or feeds changed since the last published [importer release](importer-publishing.md#publish-a-release), raise its `sequence` before you prepare a product release. Importer releases have their own workflow, keys and approval.

Run IDs, image digests, local paths and passing readiness JSON are not operator inputs. Pending or failed current-main CI blocks the operation with a diagnostic; an older green run, PR or fork cannot substitute for it. Product publication does not publish npm packages or deploy a host.

## Extension release rehearsal

Before **Prepare**, install the exact bytes of image source **A** into OpenMapX as a community extension. A published release is immutable, so the extension, its two integrations and its images are tried before a version is spent. This is a different check from the local-service recovery rehearsal under [Tested scope](#tested-scope): it runs OpenMapX's own install, reinstall and removal against a scratch release. It needs a scratch repository on GitHub with package write access, and a Linux host with `gh` and `skopeo`; no container is started there.

1. Download the artifacts of A's CI run: `integration-archives-<attempt>`, `image-ingest-<attempt>` and `image-contributions-api-<attempt>`. The SHA-256 of both archives and of `openmapx-acceptance.mjs` must equal `integration-archives.json`.
2. Push the two images to the scratch registry by digest: `skopeo copy --preserve-digests oci-archive:<artifact>/image.oci.tar docker://ghcr.io/<scratch>/<image>:a-<short A>`, for `ingest` and `contributions-api`. Each pushed digest must equal `platformManifestDigest` in the artifact's `identity.json`. Write both into `digests.json` as `{ "ingest": "sha256:…", "contributions-api": "sha256:…" }`.
3. In a clone at A, on a new branch, point the service manifests at those images and commit the result:

   ```bash
   node scripts/rehearsal-manifest.mjs services --image-prefix ghcr.io/<scratch> --tag a-<short A> --digests digests.json
   ```

   This rewrites `services/ingest`, `services/ingest-heavy` (which runs the ingest image) and `services/contributions-api`; only their image, tag and digest change. Federation keeps its published image: it is registered and never started. Push the branch to the scratch repository; its commit is **R**.

4. Write the rehearsal extension manifest, which takes every service from R and every integration from the scratch release:

   ```bash
   node scripts/rehearsal-manifest.mjs extension --repo https://github.com/<scratch> --ref <R> --release-base https://github.com/<scratch>/releases/download/rehearsal-1 --archives integration-archives.json --out extension.json
   ```

   Publish the scratch pre-release `rehearsal-1` with `extension.json`, the two archives as `openconditions.integration.tar.gz` and `crowd-reports.integration.tar.gz`, and `openmapx-acceptance.mjs`.

5. Dispatch OpenMapX's `install-smoke.yml` with the manifest URL `https://github.com/<scratch>/releases/download/rehearsal-1/extension.json` and the trusted SHA-256 of `openmapx-acceptance.mjs` from the archive index. Choose an OpenMapX revision that supports `--skip-service` and shows ingest and contributions under **Optional services to start** in the preview. Use the default selection for the local rehearsal. Set `instanceId` in the workflow’s extension settings. The acceptance program reads it from `INSTALL_SMOKE_STORE_EXTENSION_SETTINGS` and approves the test feeds for that instance only. To inspect those settings by hand, run `node openmapx-acceptance.mjs --settings --instance-id <that ID>`. Without an ID the program prints no feed approvals. Require every check to print `ok` after install, after a reinstall that keeps the data and after removal.

A failure is fixed where the defect lies, and the rehearsal repeats from the first step that the fix changes. When it passes, continue with **Prepare** on the same source. Remove the scratch release and packages after publication.

## Owner setup, once

Before the first publication, configure the **product-release** environment with a required maintainer reviewer and restrict deployment branches to **main**. Self-review is allowed for this single-maintainer repository. The native environment gate supplies approval; the workflow also rejects a missing reviewer rule to catch an accidentally auto-created unprotected environment. Allow Actions to create preparation PRs through the normal repository setting.

Enable [release immutability](https://docs.github.com/en/code-security/how-tos/secure-your-supply-chain/establish-provenance-and-integrity/prevent-release-changes) in the repository settings. This is owner setup, not a per-release administrative API check or a reason to create an App/PAT. Publication reads the release's own `immutable` status before moving preview. If immutability has been disabled, publication stops with preview unchanged; the release may already have been published. Setup and later administrator changes are not an atomic security boundary.

Hold the [key ceremony for importer releases](importer-publishing.md#create-the-keys) before the first product release that carries importers. An image built without a trust root can never take an importer release or learn of a withdrawal. Every fix to an importer then needs a new image. Nothing in the workflow checks this.

## What is checked

Image source **A** is the successful main commit that built the four original Linux amd64 images, the two OpenMapX integration archives and the acceptance program. Its CI job `integration archives` builds them against the pinned OpenMapX packages and retains them as `integration-archives-<attempt>`, with an index that names A and the SHA-256 of each file. Manifest source **B** is the later main commit containing the reviewed preparation. A green A or preparation PR does not qualify B. The workflow independently verifies B's successful main checks, A's native artifact IDs, ZIP digests, reports and expiry, and unchanged application build inputs through all four effective BuildKit contexts. The candidate binds each archive's hash to A; an archive built by another commit is refused. Between A and B, preparation updates the descriptor versions and image pins, the integration archive URLs and hashes, the release candidate and the curated notes. Both generated Compose files must match their inputs byte for byte. The OpenLR resolver pin comes from the candidate because it has no OpenMapX service manifest. Qualification hashes all nine files. The release tag targets B; image and archive provenance continue to name A.

Finish any release already in preparation before changing the Compose generator. Review and publication use the current generator to check both source commits. If its output changes, even for a header or PostGIS pin, prepare the release again from a qualified commit with the updated files. A source from before the two Compose files existed cannot pass this check.

The pinned public OpenMapX CLI and admission implementation check the extension and all service manifests: five manifest validations at preparation, and at review, also two archive validations, one `openmapx-ext check-install` of each archive from A's run. CI builds these tools in its own installation from reviewed source and dependency inputs; it does not depend on a developer's Mac cache. All four services are optional. Ingest and contributions-api start by default. Heavy ingest and federation stay off. Configuration, networking, licensing, membership and schemas cannot be changed as release metadata. Such a change needs an ordinary source PR and newly qualified image source.

The release assets include `openconditions.integration.tar.gz`, `crowd-reports.integration.tar.gz` and `openmapx-acceptance.mjs`: the original bytes of A's CI run, never rebuilt. The published `extension.json` pins each service to the release commit, while the committed file names the tag. The published file differs from the committed one in the service refs only, and its integrations point at these assets by URL and SHA-256.

An integration's `version` (in its `manifest.json` and `package.json` under `integrations/`) is not stamped by preparation and is not tied to the extension's version. It is what OpenMapX's review shows beside the archive's content digest, so it must change in an ordinary source PR whenever the archive's bytes change, and stay the same while they do not. A fallback release cut from the same image source A, such as a second version after a failed publication, carries A's archives byte for byte and therefore their unchanged integration versions, even though the extension's version moves on. Keep integration versions unchanged in the preparation PR. A release whose integrations should carry a new version needs a source PR that changes them and a newly qualified image source.

The review artifact contains the exact descriptors, candidate, notes, integration archives, acceptance program, source/image provenance, qualification, actual SBOM/scan bytes, portable/admission and archive results and bounded test results, with a complete hash inventory. Publication accepts only the successful owning job's digest-bound artifact. It rechecks source, current main CI, original images, history and expiry after approval. No rebuild or expiry renewal is performed during promotion.

## Tested scope

The ingest image job exercises both [standalone Compose database modes](compose.md#checking-the-deployment) on the candidate archive. After publication, run `python3 scripts/smoke-compose.py --published` from the release tag to check the registry pins. Record that result separately. The 0.12.0 ingest image predates the bootstrap command.

The local-service rehearsal starts the original ingest and contributions-api images on an owned internal network with synthetic configuration and remote feeds disabled. It checks migrations and health, writes a synthetic marker, stops the service, dumps the migrated schema, drops and restores it, verifies the marker, then restarts and checks health. Owned resources are cleaned up, and failed cleanup fails the operation. Separate integration fixtures exercise representative rights/privacy behavior against disposable databases.

This is bounded Linux amd64/PostgreSQL 19 installation and recovery evidence, not a new production support policy or comprehensive certification. It does not prove an upgrade from an actual prior deployment, optional federation/TUF, every provider/privacy contract, live feeds or other platforms. Review these limits and the release-specific notes when deciding whether to approve. The workflow never accesses an operator database or performs a live installation.

## Conflicts and interrupted publication

An existing identical version, image or asset is verified and reused. A conflicting tag target, digest, release identity or asset stops before overwrite. Failed or unknown writes stop without automatic retry, rollback or deletion: inspect GitHub/GHCR read-only before rerunning the same unexpired candidate. To resume the same review artifact, rerun the failed publication job in its original Actions run while the evidence remains valid. A new complete validation run can produce different execution evidence and is not an identical retry. A changed candidate or expired original evidence needs fresh qualification, not a reset of its timestamps.

Preview moves only after the complete immutable release and version images are confirmed. Its four tags update sequentially: an interruption can leave mixed preview versions. Inspect the native digests and resume the identical candidate to finish. GitHub/registry reads and writes are not transactional; final read/write races remain. Existing latest/history consumers are untouched, and main remains development. Merging this source does not select a version, create a release, configure protections or publish anything.
