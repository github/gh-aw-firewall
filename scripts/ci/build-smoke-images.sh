#!/bin/bash
set -euo pipefail

AWF_SMOKE_IMAGE_TAG="run-${GITHUB_RUN_ID:?}-${GITHUB_RUN_ATTEMPT:?}"
if [ "$#" -eq 0 ]; then
  set -- squid agent api-proxy router
fi
for image in "$@"; do
  case "$image" in
    squid|agent|api-proxy|router|cli-proxy) ;;
    *) echo "Unknown smoke image: $image" >&2; exit 1 ;;
  esac
done
HOST_UID="$(node -p "require('./dist/host-identity').getSafeHostUid()")"
HOST_GID="$(node -p "require('./dist/host-identity').getSafeHostGid()")"
for image in "$@"; do
  build_args=()
  if [ "$image" = agent ]; then
    build_args+=(--build-arg "USER_UID=$HOST_UID" --build-arg "USER_GID=$HOST_GID")
  elif [ "$image" = router ]; then
    contract_sha="$(node -p "require('crypto').createHash('sha256').update(require('fs').readFileSync('containers/router/openapi.yaml')).digest('hex')")"
    build_args+=(--build-arg "OPENAPI_SHA256=$contract_sha")
  fi
  docker build "${build_args[@]}" --tag "awf-smoke/${image}:${AWF_SMOKE_IMAGE_TAG}" "containers/${image}"
  docker image inspect "awf-smoke/${image}:${AWF_SMOKE_IMAGE_TAG}" > /dev/null
done
printf 'AWF_SMOKE_IMAGE_TAG=%s\n' "$AWF_SMOKE_IMAGE_TAG" >> "$GITHUB_ENV"
