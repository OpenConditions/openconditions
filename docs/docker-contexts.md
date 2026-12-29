# Image contexts and release metadata

The CI image matrix in `.github/workflows/ci.yml` invokes `scripts/qualify-container-images.py` with these literal inputs:

| Image             | Build context              | Recipe                                  | Default ignore file                      |
| ----------------- | -------------------------- | --------------------------------------- | ---------------------------------------- |
| ingest            | repository root            | `services/ingest/Dockerfile`            | `.dockerignore`                          |
| contributions-api | repository root            | `services/contributions-api/Dockerfile` | `.dockerignore`                          |
| federation        | repository root            | `services/federation/Dockerfile`        | `.dockerignore`                          |
| openlr-resolver   | `services/openlr-resolver` | `services/openlr-resolver/Dockerfile`   | `services/openlr-resolver/.dockerignore` |

A `<recipe>.dockerignore`, if present, overrides the context-root ignore file. The ingest service's
adjacent `.dockerignore` does **not** control its repository-root build. Docker applies the actual
ignore patterns; the context checker does not implement another ignore parser.

The root ignore excludes `extension.json`, `services/*/service.json`, `docs/`, `integrations/`, `advisor-plans/` and `plans/`. The descriptors configure the host. The site has its [own Docker build](documentation.md#build-and-preview) with `docs/` as its entire context. Neither site dependencies nor release notes belong in a service image.

The Node recipes copy service bundles, production dependencies and package manifests into their runners. Migrations and feeds travel inside the bundles. The resolver uses its service directory. The root ignore excludes root `LICENSE` and `LICENSES`. Nested package and resolver licences and notices remain inputs. Verify delivery in the built images separately.

## Publish the documentation image

[Build, Scan & Publish Docs](../.github/workflows/docs.yml) publishes `ghcr.io/openconditions/docs` for Linux on AMD64. It runs on pushes to `main` that change `docs/`, the workflow, its publication script or `.nvmrc`. Pull requests check the site without publishing. This image has its own build and does not participate in product releases.

The workflow checks out current `main` when the job starts, including on a rerun. To rebuild on demand, run the workflow on `main` in GitHub Actions. Monday's scheduled build skips the layer cache. Set the repository variable `OPENCONDITIONS_FORCE_DOCS_REBUILD=true` to skip it on other runs. Clear the variable afterwards.

Buildx pushes the candidate by digest with provenance and a software bill of materials. Trivy reports high and critical vulnerabilities and blocks tagging if a fix is available. If a scan fails, inspect the run before retrying. Once the scans pass, the workflow tags the same digest with `<commit>-<run-id>-<attempt>`, the full commit SHA and finally `latest`. It checks each tag before moving to the next one.

For a deployment, copy the `ghcr.io/openconditions/docs@sha256:…` reference from the successful run summary. Save the previous digest for rollback. A rebuild of the same commit can move both the commit tag and `latest`. Publishing an image leaves running containers alone.

On first publication, check [package visibility and access](https://docs.github.com/en/packages/learn-github-packages/configuring-a-packages-access-control-and-visibility). GitHub creates new packages as private by default. A host needs read access unless the package is public.

## Compare two committed sources

With Git, tar, Docker and Buildx installed and a local BuildKit daemon running:

```bash
node scripts/check-docker-contexts.mjs --image-source <40-character-SHA-A> --release-source <40-character-SHA-B>
```

The command validates the four producer context/recipe mappings, archives the exact Git commits,
and disables object replacement for every Git read, including custom replacement namespaces. It
checks archived bytes against Git blob identities and preserves Git executable modes. It rejects
symlinks, submodules, unsafe paths and archives altered by export attributes. Neither the working tree
nor the index is modified. Untracked files, local secrets and build scratch never enter these archived
contexts. Tracked secrets still require the repository's normal credential controls.

For each image and snapshot it uses an external `FROM scratch; COPY . /` Dockerfile with a
Dockerfile-specific ignore containing the **exact bytes** selected by that producer. The original
recipe remains unchanged inside its context. Each real BuildKit local export is inventoried by sorted
relative file path, content SHA-256 and permission mode, with a hash of that inventory and BuildKit
build identity in the JSON result. Nonzero tool exits, missing/malformed receipts, unexpected exported
files or modes and missing essential inputs fail. Temporary snapshots and exports are removed even
on failure. No image is loaded, tagged or pushed; the command supplies no registry credentials,
network build steps or publisher permissions. BuildKit may retain its ordinary local build cache.

Exit 0 means all four effective contexts match. Changed recipes, selected/default ignore rules or the
producer workflow fail before export, even if an ignore would otherwise hide them. Other differences
produce exit 1 and per-image changed paths. Unit process failure cases and required Docker integration
cases are in `scripts/__tests__/docker-contexts*.test.ts` and run in the existing test projects. No
Docker work is added to commit or push hooks.

## Release acceptance remains separate

Context equality is only a prerequisite for reusing an image. It permits no arbitrary changes to
excluded service configuration. A release validator must separately enforce exact allowed JSON
pointers and value bindings, reject duplicate keys, freeze every other descriptor field and verify
candidate digest/source/run/attempt/artifact identities. Environment, resources, secrets, networking,
readiness, identity and dependency changes need an ordinary source change and newly qualified images,
even when contexts compare equal.

Image-source commit A needs successful trusted-main image builds, native and runtime checks, scans, a software bill of materials and provenance for its supported platforms. Release-metadata commit B needs its own full protected-main qualification after merge and the separate release contract. Image provenance must continue to name A even when the contexts match.

The context validator pins the reviewed qualification script bytes and checks the CI matrix and invocation. Changes to that producer require a fresh review of the context/recipe contract and an updated pin. The retired publisher is not a producer authority.
