#!/usr/bin/env bash
# setup-node's shared cache can be replaced while another runner is using it.
set -euo pipefail

node_bin="$(dirname "$(command -v node)")"
node_version="$(node --version)"
npm_version="$(npm --version)"
runtime="$(mktemp -d "${RUNNER_TEMP:?}/pm-changelog-node.XXXXXX")"
# Keep npm's distribution-relative symlinks and their targets together.
cp -a -- "$node_bin/.." "$runtime/node"
export PATH="$runtime/node/bin:$PATH"
test "$(command -v node)" = "$runtime/node/bin/node"
test "$(command -v npm)" = "$runtime/node/bin/npm"
test "$(node --version)" = "$node_version"
test "$(npm --version)" = "$npm_version"
printf '%s\n' "$runtime/node/bin" >> "${GITHUB_PATH:?}"
