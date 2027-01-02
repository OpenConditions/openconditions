#!/usr/bin/env bash
# Extract only the independent expectations from reviewed Git history. Neither
# the service nor the fixtures ever come from the downloaded archive.
set -euo pipefail
revision=$(git rev-parse --verify "$1^{commit}")
mkdir "$2"
git archive "$revision" services/ingest/src/__tests__/ledger 'packages/*/src/__tests__/fixtures/*' |
  tar -xf - -C "$2"
printf '%s\n' "$revision" > "$2/revision"
