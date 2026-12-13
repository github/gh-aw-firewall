#!/usr/bin/env bash
set -euo pipefail

artifacts=${1:?supply the same-commit primary guest artifact directory}
(cd "$artifacts" && sha256sum --strict --check SHA256SUMS)
chmod 0755 "$artifacts"/{cloud-hypervisor,virtiofsd,awf-supervisor}

# Only the loopback registry runs under Docker; the scratch image is never
# started there. Drop its tag locally to exercise the production digest pull.
fixture=tests/fixtures/enclave-server
image=localhost:5000/awf/server
registry=$(docker run -d --publish 127.0.0.1:5000:5000 \
  registry:2.8.3@sha256:a3d8aaa63ed8681a604f1dea0aa03f100d5895b6a58ace528858a7b332415373)
trap 'rm -f "$fixture/server"; docker rm -fv "$registry"' EXIT
CGO_ENABLED=0 go build -trimpath -o "$fixture/server" "$fixture/main.go"
docker build -t "$image:fixture" "$fixture"
curl -fsS --retry 10 --retry-connrefused http://127.0.0.1:5000/v2/
docker push "$image:fixture"
reference=$(docker image inspect --format='{{index .RepoDigests 0}}' "$image:fixture")
docker image rm "$image:fixture"

deadline=240s
if [[ ${2:-} == --unified ]]; then deadline=660s; fi
sudo --preserve-env=GITHUB_ACTIONS,RUNNER_ENVIRONMENT,ImageOS \
  AWF_CLOUD_HYPERVISOR_DEVELOPMENT_ALLOW_UNATTESTED_ARTIFACTS=1 \
  timeout --kill-after=30s "$deadline" "$(command -v node)" \
  tests/integration/enclave-server-kvm.cjs "$artifacts" "$reference" "${@:2}"
