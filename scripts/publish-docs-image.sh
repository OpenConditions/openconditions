#!/usr/bin/env bash
# Tag only the digest that passed both scans in the docs workflow.
set -euo pipefail

if [[ ! "$DIGEST" =~ ^sha256:[0-9a-f]{64}$ || ! "$RELEASE_SHA" =~ ^[0-9a-f]{40}$ ]]; then
  echo "Expected a scanned image digest and full source commit" >&2
  exit 1
fi

# GHCR may briefly return the old digest or fail a read after a tag moves.
verify_tag() {
  local ref=$1 seen attempt
  for ((attempt = 1; attempt <= 12; attempt++)); do
    seen=$(docker buildx imagetools inspect "$ref" --format '{{.Manifest.Digest}}') || seen=unavailable
    if [[ "$seen" == "$DIGEST" ]]; then
      return 0
    fi
    if ((attempt < 12)); then sleep 5; fi
  done
  echo "Published digest mismatch for $ref: expected $DIGEST, got $seen" >&2
  return 1
}

release_id="${RELEASE_SHA}-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"
for tag in "$release_id" "$RELEASE_SHA" latest; do
  docker buildx imagetools create --prefer-index=false --tag "$IMAGE:$tag" "$IMAGE@$DIGEST"
  verify_tag "$IMAGE:$tag"
done

printf '%s\n' "### Published documentation" "" "Source revision: $RELEASE_SHA" "" \
  "Image: $IMAGE@$DIGEST" "" "Rollback tag: $IMAGE:$release_id" >> "$GITHUB_STEP_SUMMARY"
