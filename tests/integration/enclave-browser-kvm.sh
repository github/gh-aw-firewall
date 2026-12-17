#!/usr/bin/env bash
set -euo pipefail

artifacts=${1:?supply the same-commit primary guest artifact directory}
(cd "$artifacts" && sha256sum --strict --check SHA256SUMS)
chmod 0755 "$artifacts"/{cloud-hypervisor,virtiofsd,awf-supervisor}

server_fixture=tests/fixtures/enclave-server
browser_fixture=tests/fixtures/enclave-browser
server_image=localhost:5000/awf/server
browser_image=localhost:5000/awf/browser

registry=$(docker run -d --publish 127.0.0.1:5000:5000 \
  registry:2.8.3@sha256:a3d8aaa63ed8681a604f1dea0aa03f100d5895b6a58ace528858a7b332415373)
trap 'rm -f "$server_fixture/server" "$browser_fixture/browser"; docker rm -fv "$registry"' EXIT

CGO_ENABLED=0 go build -trimpath -o "$server_fixture/server" "$server_fixture/main.go"
CGO_ENABLED=0 go build -trimpath -o "$browser_fixture/browser" "$browser_fixture/main.go"
docker build -t "$server_image:fixture" "$server_fixture"
docker build -t "$browser_image:fixture" "$browser_fixture"
curl -fsS --retry 10 --retry-connrefused http://127.0.0.1:5000/v2/
docker push "$server_image:fixture"
docker push "$browser_image:fixture"
server_ref=$(docker image inspect --format='{{index .RepoDigests 0}}' "$server_image:fixture")
browser_ref=$(docker image inspect --format='{{index .RepoDigests 0}}' "$browser_image:fixture")
docker image rm "$server_image:fixture" "$browser_image:fixture"

sudo --preserve-env=GITHUB_ACTIONS,RUNNER_ENVIRONMENT,ImageOS \
  AWF_CLOUD_HYPERVISOR_DEVELOPMENT_ALLOW_UNATTESTED_ARTIFACTS=1 \
  timeout --kill-after=30s 240s "$(command -v node)" \
  tests/integration/enclave-browser-kvm.cjs "$artifacts" "$server_ref" "$browser_ref"
