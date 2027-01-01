#!/usr/bin/env bash
set -euo pipefail

umask 077

# Cloud Hypervisor v53.0 foundation guest artifacts.
#
# The pinned kernel config is stored alongside this script. It builds a
# PCI-capable kernel (CONFIG_PCI, CONFIG_VIRTIO_PCI,
# CONFIG_PCI_MMCONFIG for ACPI MCFG/PCIe ECAM, CONFIG_VIRTIO_BLK,
# CONFIG_VIRTIO_NET, CONFIG_VIRTIO_CONSOLE, CONFIG_VSOCKETS,
# CONFIG_VIRTIO_VSOCKETS, CONFIG_EXT4_FS, CONFIG_PVH for firmware-less direct
# boot). AWF applies one deterministic overlay, CONFIG_FUSE_FS=y plus
# CONFIG_VIRTIO_FS=y, with the kernel's scripts/config before olddefconfig. The original upstream config
# SHA remains recorded separately from the final emitted kernel.config.
#
# The VMM-neutral guest supervisor uses length-prefixed JSON framing over
# vsock/UDS.
#
# NOTE: these artifacts back the real Cloud Hypervisor lifecycle backend in
# src/cloud-hypervisor/ (preview, gated behind --cloud-hypervisor-preview
# plus --container-runtime cloud-hypervisor on GitHub-hosted Ubuntu x86_64
# KVM runners only). They are published as a versioned GitHub Release asset
# (cloud-hypervisor-test-x86_64.tar.gz, see .github/workflows/release.yml)
# for external tooling to pin against, not just as an ephemeral CI artifact.

CLOUD_HYPERVISOR_VERSION=53.0
# virtiofsd is built from the pinned upstream release source published to
# crates.io (gitlab.com/virtio-fs/virtiofsd tag v${VIRTIOFSD_VERSION}). v1.13+
# is required for --translate-uid/--translate-gid, which AWF uses to squash
# every guest uid/gid (including guest root) to the workspace user. The crate
# digest is pinned, its embedded VCS commit is checked, and the build uses the
# crate's own Cargo.lock with --locked.
VIRTIOFSD_VERSION=1.13.3
VIRTIOFSD_CRATE_SHA256=162e60c45fbfeaf1d3f8407d788d4b5a0a718f49f469ccd3c7140480716d7677
VIRTIOFSD_SOURCE_COMMIT=bbf82173682a3e48083771a0a23331e5c23b4924
VIRTIOFSD_RUST_TOOLCHAIN=1.98.1
CLOUD_HYPERVISOR_BINARY_SHA256=448af3d4e59b22c2987f7df94c213ad40fb53a10d437e42b5ee6c4fce7c29ecc
LINUX_VERSION=6.1.141
LINUX_SHA256=bc3c45faf6f5f0450666c75fa9dad9bc7c0cf7c7cba0dbd94e5cfdc58229c116
KERNEL_CONFIG_SHA256=adbc70ab5e89213ba00594b12d25e09bdf8bb1ed3c252d7449326bb14c22963b
SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH:-1767225600}
BUILD_TOOLS_IMAGE=${BUILD_TOOLS_IMAGE:-ghcr.io/github/gh-aw-firewall/build-tools:latest}
GUEST_BASE_IMAGE=${GUEST_BASE_IMAGE:-awf-cloud-hypervisor-guest-base:build}
PRIMARY_IMAGE=${PRIMARY_IMAGE:-awf-cloud-hypervisor-primary:build}
ENCLAVE_IMAGE=${ENCLAVE_IMAGE:-awf-cloud-hypervisor-enclave:build}
ENCLAVE_AGENT_IMAGE=${ENCLAVE_AGENT_IMAGE:-awf-enclave-agent:local}
CODEX_VERSION=${CODEX_VERSION:-0.159.3}
CLAUDE_VERSION=${CLAUDE_VERSION:-2.1.280}
RELEASE_TAG=${VERSION:-v0.0.0-development}
ARTIFACT_SIGNER_WORKFLOW=${ARTIFACT_SIGNER_WORKFLOW:-github/gh-aw-firewall/.github/workflows/release.yml}
case "$ARTIFACT_SIGNER_WORKFLOW" in
  github/gh-aw-firewall/.github/workflows/release.yml|github/gh-aw-firewall/.github/workflows/test-cloud-hypervisor.yml|github/gh-aw-firewall/.github/workflows/daily-agent-runtime-regression.yml) ;;
  *) echo "unsupported artifact signer workflow" >&2; exit 1 ;;
esac

ROOT=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)
OUTPUT=${OUTPUT:-"$ROOT/release/cloud-hypervisor-test-x86_64"}
BUILD=${BUILD:-"$ROOT/.build/cloud-hypervisor-test-x86_64"}
JOBS=${JOBS:-$(getconf _NPROCESSORS_ONLN)}
# The image-independent host binaries (virtiofsd and the guest kernel) dominate
# build time. AWF_CH_BUILD_STAGE=host-binaries builds only those into $OUTPUT
# with a pin-bound host-binaries.json, so CI can build them in parallel with the
# guest images; AWF_CH_PREBUILT_HOST_BINARIES=<dir> then verifies and reuses them.
AWF_CH_BUILD_STAGE=${AWF_CH_BUILD_STAGE:-all}
AWF_CH_PREBUILT_HOST_BINARIES=${AWF_CH_PREBUILT_HOST_BINARIES:-}
case "$AWF_CH_BUILD_STAGE" in
  all) ;;
  host-binaries)
    if [ -n "$AWF_CH_PREBUILT_HOST_BINARIES" ]; then
      echo "AWF_CH_PREBUILT_HOST_BINARIES cannot be used with AWF_CH_BUILD_STAGE=host-binaries" >&2
      exit 1
    fi
    ;;
  *) echo "unsupported AWF_CH_BUILD_STAGE: $AWF_CH_BUILD_STAGE" >&2; exit 1 ;;
esac

if [ "$(uname -s)" != Linux ] || [ "$(uname -m)" != x86_64 ]; then
  echo "Cloud Hypervisor test artifacts must be built on Linux x86_64 (GitHub-hosted Ubuntu runners only)" >&2
  exit 1
fi

if [ -n "$AWF_CH_PREBUILT_HOST_BINARIES" ]; then
  AWF_CH_PREBUILT_HOST_BINARIES=$(realpath -m -- "$AWF_CH_PREBUILT_HOST_BINARIES")
  for cleanup_dir in "$OUTPUT" "$BUILD"; do
    cleanup_path=$(realpath -m -- "$cleanup_dir")
    case "$AWF_CH_PREBUILT_HOST_BINARIES" in
      "$cleanup_path"|"${cleanup_path%/}/"*)
        echo "AWF_CH_PREBUILT_HOST_BINARIES must be outside OUTPUT and BUILD" >&2
        exit 1
        ;;
    esac
  done
fi

required_tools="curl sha256sum tar make gcc ld mke2fs e2fsck go node docker sudo getcap setcap jq rustup pkg-config python3 unshare timeout mount"
if [ "$AWF_CH_BUILD_STAGE" = host-binaries ]; then
  required_tools="curl sha256sum tar make gcc ld sudo jq rustup pkg-config"
fi
for tool in $required_tools; do
  command -v "$tool" >/dev/null || {
    echo "required build tool not found: $tool" >&2
    exit 1
  }
done

sudo rm -rf "$BUILD"
rm -rf "$OUTPUT"
mkdir -p "$BUILD/downloads" "$OUTPUT"

# Hosted runners have limited disk. Intermediates are deleted as soon as their
# verified outputs exist, and usage is logged at each checkpoint.
report_disk() {
  echo "disk usage after $1:" >&2
  df -h "$BUILD" "$OUTPUT" >&2 || true
}
report_disk setup

download_verified() {
  local url=$1
  local expected=$2
  local destination=$3
  local partial="${destination}.part"

  rm -f "$destination"
  curl \
    --fail \
    --location \
    --proto '=https' \
    --tlsv1.2 \
    --http1.1 \
    --connect-timeout 30 \
    --speed-limit 1024 \
    --speed-time 60 \
    --retry 5 \
    --retry-all-errors \
    --retry-delay 2 \
    --retry-max-time 900 \
    --continue-at - \
    "$url" \
    --output "$partial"

  if ! printf '%s  %s\n' "$expected" "$partial" | sha256sum --check --status; then
    echo "checksum verification failed for $url" >&2
    rm -f "$partial"
    return 1
  fi
  mv -- "$partial" "$destination"
}

if [ "$AWF_CH_BUILD_STAGE" = all ]; then
  # Cloud Hypervisor ships a single statically-linked release binary — no
  # jailer-equivalent process and no archive/SHA256SUMS bundle to unpack.
  binary="$OUTPUT/cloud-hypervisor"
  download_verified \
    "https://github.com/cloud-hypervisor/cloud-hypervisor/releases/download/v${CLOUD_HYPERVISOR_VERSION}/cloud-hypervisor-static" \
    "$CLOUD_HYPERVISOR_BINARY_SHA256" \
    "$binary"
  chmod 0755 "$binary"
fi

host_binaries_pins() {
  jq -n \
    --arg linuxVersion "$LINUX_VERSION" \
    --arg linuxSha256 "$LINUX_SHA256" \
    --arg kernelConfigSha256 "$KERNEL_CONFIG_SHA256" \
    --arg virtiofsdVersion "$VIRTIOFSD_VERSION" \
    --arg virtiofsdCrateSha256 "$VIRTIOFSD_CRATE_SHA256" \
    --arg virtiofsdSourceCommit "$VIRTIOFSD_SOURCE_COMMIT" \
    --arg virtiofsdRustToolchain "$VIRTIOFSD_RUST_TOOLCHAIN" \
    --arg sourceDateEpoch "$SOURCE_DATE_EPOCH" \
    '$ARGS.named'
}

if [ -n "$AWF_CH_PREBUILT_HOST_BINARIES" ]; then
  prebuilt_dir=$AWF_CH_PREBUILT_HOST_BINARIES
  prebuilt_metadata="$prebuilt_dir/host-binaries.json"
  test -f "$prebuilt_metadata" || {
    echo "prebuilt host binaries are missing host-binaries.json" >&2
    exit 1
  }
  if [ "$(jq -cS '.pins' "$prebuilt_metadata")" != "$(host_binaries_pins | jq -cS .)" ]; then
    echo "prebuilt host binaries were built from different pins" >&2
    exit 1
  fi
  for prebuilt_file in virtiofsd vmlinux.bin kernel.config; do
    expected=$(jq -er --arg file "$prebuilt_file" \
      '.sha256[$file] | select(type == "string") | select(length == 64 and test("^[0-9a-fA-F]{64}$"))' \
      "$prebuilt_metadata")
    printf '%s  %s\n' "$expected" "$prebuilt_dir/$prebuilt_file" | sha256sum --check --status || {
      echo "prebuilt $prebuilt_file does not match host-binaries.json" >&2
      exit 1
    }
  done
  install -m 0755 "$prebuilt_dir/virtiofsd" "$OUTPUT/virtiofsd"
  "$OUTPUT/virtiofsd" --version 2>&1 | grep -Eq "(^| )${VIRTIOFSD_VERSION}($| )"
  "$OUTPUT/virtiofsd" --help 2>&1 | grep -Fq -- '--translate-uid'
  install -m 0644 "$prebuilt_dir/vmlinux.bin" "$OUTPUT/vmlinux.bin"
  install -m 0644 "$prebuilt_dir/kernel.config" "$OUTPUT/kernel.config"
  grep -Fx 'CONFIG_VIRTIO_FS=y' "$OUTPUT/kernel.config"
  virtiofsd_cargo_lock_sha256=$(jq -er \
    '.virtiofsd.cargoLockSha256 | select(type == "string") | select(length == 64 and test("^[0-9a-f]{64}$"))' \
    "$prebuilt_metadata") || {
    echo "prebuilt host-binaries.json has an invalid virtiofsd Cargo.lock SHA-256" >&2
    exit 1
  }
  virtiofsd_rustc_version=$(jq -er --arg prefix "rustc $VIRTIOFSD_RUST_TOOLCHAIN " \
    '.virtiofsd.rustToolchain | select(type == "string") | select(startswith($prefix)) | select(test("[^A-Za-z0-9 .()+-]") | not)' \
    "$prebuilt_metadata") || {
    echo "prebuilt host-binaries.json records an unexpected virtiofsd rustc version" >&2
    exit 1
  }
  report_disk 'prebuilt host binaries'
else
  for library in libcap-ng libseccomp; do
    pkg-config --exists "$library" || {
      echo "virtiofsd build requires the $library development package" >&2
      exit 1
    }
  done
  virtiofsd_crate="$BUILD/downloads/virtiofsd-${VIRTIOFSD_VERSION}.crate"
  download_verified \
    "https://static.crates.io/crates/virtiofsd/virtiofsd-${VIRTIOFSD_VERSION}.crate" \
    "$VIRTIOFSD_CRATE_SHA256" \
    "$virtiofsd_crate"
  tar --extract --gzip --file "$virtiofsd_crate" --directory "$BUILD"
  virtiofsd_src="$BUILD/virtiofsd-${VIRTIOFSD_VERSION}"
  jq -er '.git.sha1' "$virtiofsd_src/.cargo_vcs_info.json" | grep -Fxq "$VIRTIOFSD_SOURCE_COMMIT" || {
    echo "virtiofsd crate does not record upstream commit $VIRTIOFSD_SOURCE_COMMIT" >&2
    exit 1
  }
  test -f "$virtiofsd_src/Cargo.lock" || {
    echo "virtiofsd crate is missing its Cargo.lock" >&2
    exit 1
  }
  virtiofsd_cargo_lock_sha256=$(sha256sum "$virtiofsd_src/Cargo.lock" | awk '{print $1}')
  rustup toolchain install "$VIRTIOFSD_RUST_TOOLCHAIN" --profile minimal --no-self-update
  virtiofsd_rustc_version=$(rustup run "$VIRTIOFSD_RUST_TOOLCHAIN" rustc --version)
  TIMEFORMAT='[timing] virtiofsd cargo build: %R s'
  time env \
    CARGO_HOME="$BUILD/cargo-home" \
    CARGO_TARGET_DIR="$BUILD/virtiofsd-target" \
    CARGO_INCREMENTAL=0 \
    SOURCE_DATE_EPOCH="$SOURCE_DATE_EPOCH" \
    RUSTFLAGS="--remap-path-prefix=$virtiofsd_src=/virtiofsd --remap-path-prefix=$BUILD/cargo-home=/cargo" \
    rustup run "$VIRTIOFSD_RUST_TOOLCHAIN" cargo build \
      --manifest-path "$virtiofsd_src/Cargo.toml" \
      --release \
      --locked
  virtiofsd_built="$BUILD/virtiofsd-target/release/virtiofsd"
  "$virtiofsd_built" --version 2>&1 | grep -Eq "(^| )${VIRTIOFSD_VERSION}($| )"
  "$virtiofsd_built" --help 2>&1 | grep -Fq -- '--translate-uid'
  install -m 0755 "$virtiofsd_built" "$OUTPUT/virtiofsd"
  rm -rf "$BUILD/virtiofsd-target" "$BUILD/cargo-home" "$virtiofsd_src" "$virtiofsd_crate"
  report_disk virtiofsd

  linux_tar="$BUILD/downloads/linux-${LINUX_VERSION}.tar.xz"
  kernel_config="$ROOT/guest/cloud-hypervisor/kernel.config"
  download_verified \
    "https://cdn.kernel.org/pub/linux/kernel/v6.x/linux-${LINUX_VERSION}.tar.xz" \
    "$LINUX_SHA256" \
    "$linux_tar"
  printf '%s  %s\n' "$KERNEL_CONFIG_SHA256" "$kernel_config" | sha256sum --check --status
  tar --extract --xz --file "$linux_tar" --directory "$BUILD"
  cp "$kernel_config" "$BUILD/linux-${LINUX_VERSION}/.config"
  "$BUILD/linux-${LINUX_VERSION}/scripts/config" \
    --file "$BUILD/linux-${LINUX_VERSION}/.config" \
    --enable FUSE_FS \
    --enable VIRTIO_FS
  make -C "$BUILD/linux-${LINUX_VERSION}" \
    ARCH=x86_64 \
    KBUILD_BUILD_TIMESTAMP="@${SOURCE_DATE_EPOCH}" \
    KBUILD_BUILD_USER=awf \
    KBUILD_BUILD_HOST=github \
    LOCALVERSION=-awf-cloud-hypervisor \
    olddefconfig
  grep -Fx 'CONFIG_VIRTIO_FS=y' "$BUILD/linux-${LINUX_VERSION}/.config"
  TIMEFORMAT='[timing] kernel bzImage build: %R s'
  time make -C "$BUILD/linux-${LINUX_VERSION}" \
    -j"$JOBS" \
    ARCH=x86_64 \
    KBUILD_BUILD_TIMESTAMP="@${SOURCE_DATE_EPOCH}" \
    KBUILD_BUILD_USER=awf \
    KBUILD_BUILD_HOST=github \
    LOCALVERSION=-awf-cloud-hypervisor \
    bzImage
  install -m 0644 \
    "$BUILD/linux-${LINUX_VERSION}/arch/x86/boot/bzImage" \
    "$OUTPUT/vmlinux.bin"
  install -m 0644 "$BUILD/linux-${LINUX_VERSION}/.config" "$OUTPUT/kernel.config"
  sudo rm -rf "$BUILD/linux-${LINUX_VERSION}" "$linux_tar"
  report_disk kernel
fi

if [ "$AWF_CH_BUILD_STAGE" = host-binaries ]; then
  jq -n \
    --argjson pins "$(host_binaries_pins)" \
    --arg cargoLockSha256 "$virtiofsd_cargo_lock_sha256" \
    --arg rustToolchain "$virtiofsd_rustc_version" \
    --arg virtiofsd "$(sha256sum "$OUTPUT/virtiofsd" | awk '{print $1}')" \
    --arg vmlinux "$(sha256sum "$OUTPUT/vmlinux.bin" | awk '{print $1}')" \
    --arg config "$(sha256sum "$OUTPUT/kernel.config" | awk '{print $1}')" \
    '{
      pins: $pins,
      virtiofsd: {cargoLockSha256: $cargoLockSha256, rustToolchain: $rustToolchain},
      sha256: {virtiofsd: $virtiofsd, "vmlinux.bin": $vmlinux, "kernel.config": $config}
    }' > "$OUTPUT/host-binaries.json"
  exit 0
fi

# Build the VMM-neutral AWF guest supervisor.
supervisor="$OUTPUT/awf-supervisor"
VERSION="${VERSION:-v${CLOUD_HYPERVISOR_VERSION}}" \
  OUTPUT="$supervisor" \
  "$ROOT/guest/microvm-supervisor/build.sh"

resolve_guest_image() {
  local requested_image=$1
  local target=$2
  local resolved_image=$requested_image
  if [[ "$requested_image" == *@sha256:* ]]; then
    local manifest
    local child_digest
    manifest=$(docker manifest inspect --verbose "$requested_image")
    child_digest=$(jq -r '
      if type == "array" then
        [.[] | select(
          .Descriptor.platform.os == "linux"
          and .Descriptor.platform.architecture == "amd64"
        ) | .Descriptor.digest] | if length == 1 then .[0] else empty end
      elif .Descriptor.platform.os == "linux"
        and .Descriptor.platform.architecture == "amd64" then
        .Descriptor.digest
      else
        empty
      end
    ' <<<"$manifest")
    [[ "$child_digest" =~ ^sha256:[a-f0-9]{64}$ ]] || {
      echo "could not resolve one linux/amd64 child manifest for $requested_image" >&2
      return 1
    }
    resolved_image="${requested_image%@sha256:*}@${child_digest}"
    if ! docker image inspect "$resolved_image" >/dev/null 2>&1; then
      docker pull "$resolved_image" >&2
    fi
  else
    if ! docker image inspect "$resolved_image" >/dev/null 2>&1; then
      TIMEFORMAT="[timing] $target image: %R s"
      time docker build \
        --platform linux/amd64 \
        --file "$ROOT/containers/cloud-hypervisor/Dockerfile" \
        --target "$target" \
        --build-arg "GUEST_BASE_IMAGE=$GUEST_BASE_IMAGE" \
        --build-arg "BUILD_TOOLS_IMAGE=$BUILD_TOOLS_IMAGE" \
        --build-arg "ENCLAVE_AGENT_IMAGE=$ENCLAVE_AGENT_IMAGE" \
        --tag "$resolved_image" \
        "$ROOT/containers" >&2
    fi
  fi
  printf '%s\n' "$resolved_image"
}

if ! docker image inspect "$GUEST_BASE_IMAGE" >/dev/null 2>&1; then
  if [[ "$GUEST_BASE_IMAGE" == *@sha256:* ]]; then
    docker pull --platform linux/amd64 "$GUEST_BASE_IMAGE"
  else
    TIMEFORMAT='[timing] guest-base image: %R s'
    time docker build --platform linux/amd64 \
      --build-context "supervisor=$OUTPUT" \
      --file "$ROOT/containers/cloud-hypervisor/Dockerfile" \
      --target guest-base --tag "$GUEST_BASE_IMAGE" "$ROOT/containers"
  fi
fi
guest_base_image_id=$(docker image inspect --format '{{.Id}}' "$GUEST_BASE_IMAGE")
# A restored Docker script image supplies the Python entrypoint, not a Linux
# microVM sysroot. Reuse it and the restored agent image in a CH-only wrapper.
if docker image inspect "$ENCLAVE_IMAGE" >/dev/null 2>&1 \
  && [ "$(docker image inspect --format '{{index .Config.Labels "io.github.awf.enclave.role"}}' "$ENCLAVE_IMAGE")" = script ]; then
  ENCLAVE_SCRIPT_IMAGE=$ENCLAVE_IMAGE
  ENCLAVE_IMAGE=${CH_ENCLAVE_IMAGE:-awf-cloud-hypervisor-enclave:build}
fi
if ! docker image inspect "$ENCLAVE_AGENT_IMAGE" >/dev/null 2>&1; then
  if [[ "$ENCLAVE_AGENT_IMAGE" == *@sha256:* ]]; then
    docker pull --platform linux/amd64 "$ENCLAVE_AGENT_IMAGE"
  elif [[ "$ENCLAVE_IMAGE" != *@sha256:* && "$ENCLAVE_AGENT_IMAGE" == "awf-enclave-agent:local" ]]; then
    TIMEFORMAT='[timing] enclave-agent image: %R s'
    time docker build \
      --platform linux/amd64 \
      --file "$ROOT/containers/enclave/Dockerfile" \
      --target enclave-agent \
      --build-arg "BUILD_TOOLS_IMAGE=$BUILD_TOOLS_IMAGE" \
      --build-arg "CODEX_VERSION=$CODEX_VERSION" \
      --build-arg "CLAUDE_VERSION=$CLAUDE_VERSION" \
      --tag "$ENCLAVE_AGENT_IMAGE" \
      "$ROOT/containers"
  fi
fi
primary_runtime_image=$(resolve_guest_image "$PRIMARY_IMAGE" primary)
enclave_runtime_image=$(resolve_guest_image "$ENCLAVE_IMAGE" enclave)
if [ "${AWF_CH_PRUNE_DOCKER_BUILD_CACHE:-0}" = 1 ]; then
  # CI-only: builder stages are not artifacts. Tagged images are retained.
  docker builder prune --all --force >/dev/null
fi
report_disk 'enclave images'

export_guest_tree() {
  local image=$1 tree=$2
  local container
  container=$(docker create --platform linux/amd64 "$image")
  sudo mkdir -p "$tree"
  if ! docker export "$container" \
    | sudo tar \
        --extract \
        --directory "$tree" \
        --numeric-owner \
        --preserve-permissions \
        --same-owner; then
    docker rm -f "$container" >/dev/null 2>&1 || true
    return 1
  fi
  docker rm -f "$container" >/dev/null

  sudo rm -f "$tree/.dockerenv"
  sudo find "$tree/dev" "$tree/proc" "$tree/sys" \
    -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +
  sudo mkdir -p "$tree/dev" "$tree/proc" "$tree/sys"
  test -z "$(sudo find "$tree/proc" "$tree/sys" -mindepth 1 -print -quit)"
  sudo cmp "$supervisor" "$tree/usr/sbin/awf-supervisor"
}

assemble_guest_rootfs() {
  local tree=$1 rootfs=$2 uuid=$3 headroom=$4
  sudo find "$tree" -print0 \
    | sudo xargs -0 touch --no-dereference --date="@${SOURCE_DATE_EPOCH}"
  local usage_bytes rootfs_bytes rootfs_blocks available_bytes staging_bytes estimated_allocated_bytes
  usage_bytes=$(sudo du --summarize --block-size=1 "$tree" | awk '{print $1}')
  staging_bytes=$(sudo du --summarize --block-size=1 "$BUILD" | awk '{print $1}')
  rootfs_bytes=$((usage_bytes + usage_bytes / 4 + headroom))
  rootfs_blocks=$(((rootfs_bytes + 4095) / 4096))
  estimated_allocated_bytes=$((usage_bytes + usage_bytes / 4 + 64 * 1024 * 1024))
  available_bytes=$(df -B1 --output=avail "$OUTPUT" | tail -1 | tr -d ' ')
  echo "rootfs staging: allocated=${staging_bytes}B tree=${usage_bytes}B logical_target=${rootfs_bytes}B estimated_peak=$((staging_bytes + estimated_allocated_bytes))B free=${available_bytes}B" >&2
  if (( available_bytes < estimated_allocated_bytes )); then
    echo "insufficient disk for rootfs peak staging usage" >&2
    return 1
  fi
  sudo env E2FSPROGS_FAKE_TIME="$SOURCE_DATE_EPOCH" mke2fs \
    -t ext4 -F -q -b 4096 -d "$tree" -U "$uuid" \
    -E lazy_itable_init=0,lazy_journal_init=0 "$rootfs" "$rootfs_blocks"
  sudo env E2FSPROGS_FAKE_TIME="$SOURCE_DATE_EPOCH" e2fsck -f -y "$rootfs" >/dev/null
  sudo chown "$(id -u):$(id -g)" "$rootfs"
  chmod 0600 "$rootfs"
  echo "rootfs final allocated blocks: $(du --block-size=4096 "$rootfs" | awk '{print $1}')" >&2
}

build_enclave_rootfs() {
  local image=$1
  local tree="$BUILD/enclave-rootfs"
  local rootfs="$OUTPUT/enclave-rootfs.ext4"

  export_guest_tree "$image" "$tree"
  # Reuse the Docker enclave's sealed engines, including nested native optional
  # packages. Copying just the JS entrypoints leaves Codex unable to launch.
  local engine_container
  engine_container=$(docker create --platform linux/amd64 "$ENCLAVE_AGENT_IMAGE")
  sudo mkdir -p "$tree/usr/local/lib/node_modules" "$tree/usr/local/bin"
  for scope in @openai @anthropic-ai; do
    if ! docker cp "$engine_container:/usr/local/lib/node_modules/$scope" - \
      | sudo tar --extract --directory "$tree/usr/local/lib/node_modules" \
          --numeric-owner --preserve-permissions --same-owner; then
      docker rm -f "$engine_container" >/dev/null 2>&1 || true
      return 1
    fi
  done
  for engine in codex claude run-enclave-agent public_debug_capture.py; do
    if ! docker cp "$engine_container:/usr/local/bin/$engine" - \
      | sudo tar --extract --directory "$tree/usr/local/bin" \
          --numeric-owner --preserve-permissions --same-owner; then
      docker rm -f "$engine_container" >/dev/null 2>&1 || true
      return 1
    fi
  done
  docker rm -f "$engine_container" >/dev/null
  if [ -n "${ENCLAVE_SCRIPT_IMAGE:-}" ]; then
    local script_container
    script_container=$(docker create --platform linux/amd64 "$ENCLAVE_SCRIPT_IMAGE")
    for entrypoint in run-enclave-script public_debug_capture.py; do
      if ! docker cp "$script_container:/usr/local/bin/$entrypoint" - \
        | sudo tar --extract --directory "$tree/usr/local/bin" \
            --numeric-owner --preserve-permissions --same-owner; then
        docker rm -f "$script_container" >/dev/null 2>&1 || true
        return 1
      fi
    done
    docker rm -f "$script_container" >/dev/null
  fi
  sudo mkdir -p \
    "$tree/dev/shm" \
    "$tree/run" \
    "$tree/tmp" \
    "$tree/query" \
    "$tree/input-seed" \
    "$tree/input-request" \
    "$tree/output" \
    "$tree/runtime" \
    "$tree/session-handoff" \
    "$tree/session-state" \
    "$tree/awf/seed" \
    "$tree/awf/out" \
    "$tree/etc/awf"
  test -z "$(sudo find "$tree/dev" -mindepth 1 ! -path "$tree/dev/shm" -print -quit)"

  # Package-management and image-build tooling is never part of an enclave
  # invocation. The role runtime is fixed and cannot install more software.
  sudo rm -f \
    "$tree/sbin/apk" \
    "$tree/usr/bin/apt" \
    "$tree/usr/bin/apt-cache" \
    "$tree/usr/bin/apt-get" \
    "$tree/usr/bin/dpkg" \
    "$tree/usr/bin/dpkg-deb" \
    "$tree/usr/bin/dpkg-query" \
    "$tree/usr/local/bin/pip" \
    "$tree/usr/local/bin/pip3" \
    "$tree/etc/shadow" \
    "$tree/etc/gshadow"
  sudo find "$tree" -xdev \( -type f -o -type l \) \
    \( -name apk -o -name apt -o -name apt-cache -o -name apt-get -o -name apt-mark \
       -o -name dpkg -o -name dpkg-deb -o -name dpkg-query \
       -o -name rpm -o -name dnf -o -name yum -o -name zypper -o -name pacman -o -name emerge \
       -o -name pip -o -name pip3 -o -name pipx -o -name npm -o -name npx -o -name corepack \
       -o -name yarn -o -name pnpm -o -name gem -o -name bundle \) -delete
  sudo find "$tree/usr/bin" -maxdepth 1 \
    \( -name 'apt*' -o -name 'dpkg*' \) -delete
  sudo find "$tree/usr/local/bin" -maxdepth 1 \
    \( -name 'pip*' -o -name 'idle*' -o -name 'pydoc*' \) -delete
  # Launchers are not enough: `python3 -m pip` and `python3 -m ensurepip`
  # would still install or recreate a package manager in writable tmpfs.
  sudo find "$tree" -xdev -type d \
    \( -path '*/lib/python3*/ensurepip' \
       -o -path '*/lib/python3*/site-packages/pip' \
       -o -path '*/lib/python3*/site-packages/pip-*.dist-info' \
       -o -path '*/lib/python3*/dist-packages/pip' \
       -o -path '*/lib/python3*/dist-packages/pip-*.dist-info' \) \
    -prune -exec rm -rf -- {} +
  test -z "$(sudo find "$tree" -xdev \
    \( -path '*/lib/python3*/ensurepip' \
       -o -path '*/lib/python3*/*-packages/pip' \
       -o -path '*/lib/python3*/*-packages/pip-*.dist-info' \) -print -quit)"
  for python in /usr/local/bin/python3 /usr/bin/python3; do
    if sudo test -x "$tree$python"; then
      sudo chroot "$tree" "$python" -I -c \
        'import importlib.util, sys; sys.exit(any(importlib.util.find_spec(m) for m in ("pip", "ensurepip")))'
    fi
  done
  sudo rm -rf \
    "$tree/root/.cache" \
    "$tree/root/.config" \
    "$tree/root/.npm" \
    "$tree/tmp/"*

  sudo mkdir -p "$tree/agent" "$tree/run/awf-enclave-github"
  sudo chroot "$tree" /usr/bin/ip -Version
  for tool in gcc g++ make cmake pkg-config; do
    sudo chroot "$tree" /usr/bin/"$tool" --version
  done

  test -x "$tree/usr/local/bin/run-enclave-script"
  test -x "$tree/usr/local/bin/run-enclave-agent"
  sudo chroot "$tree" /usr/bin/python3 -c 'import json, runpy, pathlib'
  test -x "$tree/usr/sbin/awf-supervisor"
  test -z "$(sudo find "$tree/awf/seed" -mindepth 1 -print -quit)"

  # Rootfs contents are immutable at runtime. Invocation-private tmpfs and
  # virtio-fs mounts provide the only writable locations.
  sudo find "$tree" -xdev \( -type f -o -type d \) -print0 \
    | sudo xargs -0 chmod go-w
  sudo chmod 01777 "$tree/tmp"
  sudo chown -R 0:0 "$tree"
  sudo mkdir -p "$tree/home/awf-enclave"
  sudo chown 65534:65534 "$tree/home/awf-enclave"
  sudo chmod 0700 "$tree/home/awf-enclave"

  while IFS= read -r capability_file; do
    sudo setcap -r "$capability_file"
  done < <(sudo getcap -r "$tree" 2>/dev/null | sed 's/ [^ ]*=.*$//')
  sudo find "$tree" -xdev -type f -perm /6000 -exec chmod a-s -- {} +
  test -z "$(sudo find "$tree" -xdev -type f -perm /6000 -print -quit)"
  test -z "$(sudo getcap -r "$tree" 2>/dev/null)"
  test -z "$(sudo find "$tree" -xdev \
    \( -name '.git-credentials' -o -name '.netrc' -o -name 'credentials' \
       -o -name 'id_rsa' -o -name 'id_ed25519' \) -print -quit)"

  sudo tee "$tree/etc/awf/enclave-role.json" >/dev/null <<EOF
{"schemaVersion":1,"role":"shared","uid":65534,"gid":65534,"entrypoints":["/usr/local/bin/run-enclave-script","/usr/local/bin/run-enclave-agent"]}
EOF
  sudo chmod 0444 "$tree/etc/awf/enclave-role.json"
  sudo tee "$tree/etc/resolv.conf" >/dev/null <<'EOF'
# Direct DNS is intentionally unavailable in Cloud Hypervisor enclave guests.
EOF

  # The exported tree has no procfs until boot. Probe in disposable namespaces,
  # not a bare chroot or a bind of host /proc. PID 1 exit kills all descendants;
  # unshare waits for it, so private mounts disappear before packaging/cleanup.
  for engine in copilot codex claude; do
    sudo env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin \
      timeout --signal=TERM --kill-after=5s 30s \
      unshare --mount --pid --fork --kill-child=KILL --net --ipc --uts --propagation=private \
      /usr/bin/python3 -I "$ROOT/guest/cloud-hypervisor/verify-guest-engine.py" \
      "$tree" "$engine" < /dev/null
  done
  test -z "$(sudo find "$tree/proc" -mindepth 1 -print -quit)"

  assemble_guest_rootfs "$tree" "$rootfs" \
    1862c171-7198-4f19-a07d-8eeb61d1ed01 $((64 * 1024 * 1024))
}

build_enclave_rootfs "$enclave_runtime_image"

if [[ "$enclave_runtime_image" == *@sha256:* ]]; then
  enclave_image_digest=${enclave_runtime_image##*@sha256:}
else
  enclave_image_digest=$(docker image inspect --format '{{.Id}}' "$enclave_runtime_image")
  enclave_image_digest=${enclave_image_digest#sha256:}
fi
enclave_image_id=$(docker image inspect --format '{{.Id}}' "$enclave_runtime_image")

sudo node "$ROOT/guest/cloud-hypervisor/generate-enclave-rootfs-sbom.mjs" \
  --role enclave \
  --rootfs-tree "$BUILD/enclave-rootfs" \
  --rootfs "$OUTPUT/enclave-rootfs.ext4" \
  --output "$OUTPUT/enclave-rootfs.sbom.spdx.json" \
  --release-tag "$RELEASE_TAG" \
  --source-image "$ENCLAVE_IMAGE" \
  --source-image-digest "$enclave_image_digest" \
  --source-date-epoch "$SOURCE_DATE_EPOCH"
sudo chown "$(id -u):$(id -g)" "$OUTPUT/enclave-rootfs.sbom.spdx.json"
# The inventory binds normalized file contents to the final ext4 digest.
sudo rm -rf "$BUILD/enclave-rootfs"
report_disk 'enclave rootfs SBOMs'
install -m 0755 \
  "$ROOT/guest/cloud-hypervisor/setup-enclave-artifacts.sh" \
  "$OUTPUT/setup-cloud-hypervisor-enclave-artifacts.sh"

rootfs_tree="$BUILD/rootfs"
primary_image_id=$(docker image inspect --format '{{.Id}}' "$primary_runtime_image")
if [[ "$primary_runtime_image" == *@sha256:* ]]; then
  primary_image_digest=${primary_runtime_image##*@sha256:}
else
  primary_image_digest=${primary_image_id#sha256:}
fi
guest_dockerfile_sha256=$(sha256sum "$ROOT/containers/cloud-hypervisor/Dockerfile" | awk '{print $1}')
cleanup_build_tools_container() {
  if [ -n "${rootfs_tree:-}" ] && [ -d "$rootfs_tree" ]; then
    sudo rm -rf "$rootfs_tree"
  fi
}
trap cleanup_build_tools_container EXIT
export_guest_tree "$primary_runtime_image" "$rootfs_tree"
sudo mkdir -p "$rootfs_tree/tmp" "$rootfs_tree/workspace"
sudo mkdir -p "$rootfs_tree/home/awf"
sudo chown 1000:1000 "$rootfs_tree/home/awf"
if ! grep -q '^awf:' "$rootfs_tree/etc/passwd"; then
  printf 'awf:x:1000:1000:AWF guest:/workspace:/bin/bash\n' \
    | sudo tee -a "$rootfs_tree/etc/passwd" >/dev/null
fi
if ! grep -q '^awf:' "$rootfs_tree/etc/group"; then
  printf 'awf:x:1000:\n' | sudo tee -a "$rootfs_tree/etc/group" >/dev/null
fi
sudo tee "$rootfs_tree/etc/resolv.conf" >/dev/null <<'EOF'
# Direct DNS is intentionally unavailable in the Cloud Hypervisor foundation guest.
EOF
sudo chmod 01777 "$rootfs_tree/tmp"
rootfs="$OUTPUT/rootfs.ext4"
assemble_guest_rootfs "$rootfs_tree" "$rootfs" \
  2f6f6e8f-2f2a-4b6a-9b9a-7d6a4a1c5c3a $((512 * 1024 * 1024))
sudo node "$ROOT/guest/cloud-hypervisor/generate-enclave-rootfs-sbom.mjs" \
  --role primary \
  --rootfs-tree "$rootfs_tree" \
  --rootfs "$rootfs" \
  --output "$OUTPUT/rootfs.sbom.spdx.json" \
  --release-tag "$RELEASE_TAG" \
  --source-image "$PRIMARY_IMAGE" \
  --source-image-digest "$primary_image_digest" \
  --source-date-epoch "$SOURCE_DATE_EPOCH"
sudo chown "$(id -u):$(id -g)" "$OUTPUT/rootfs.sbom.spdx.json"
sudo rm -rf "$rootfs_tree"
report_disk 'primary rootfs'

(
  cd "$OUTPUT"
  sha256sum \
    cloud-hypervisor \
    virtiofsd \
    vmlinux.bin \
    kernel.config \
    rootfs.ext4 \
    rootfs.sbom.spdx.json \
    awf-supervisor \
    > SHA256SUMS
  sha256sum \
    enclave-rootfs.ext4 \
    enclave-rootfs.sbom.spdx.json \
    > enclave-rootfs.SHA256SUMS
)

cat >"$OUTPUT/manifest.json" <<EOF
{
  "schemaVersion": 1,
  "purpose": "AWF Cloud Hypervisor preview test artifacts; not production defaults",
  "architecture": "x86_64",
  "sourceDateEpoch": ${SOURCE_DATE_EPOCH},
  "release": {
    "repository": "github/gh-aw-firewall",
    "workflow": "${ARTIFACT_SIGNER_WORKFLOW}",
    "tag": "${RELEASE_TAG}",
    "sourceCommit": "$(git -C "$ROOT" rev-parse HEAD)"
  },
  "artifacts": {
    "cloudHypervisor": {
      "file": "cloud-hypervisor",
      "version": "${CLOUD_HYPERVISOR_VERSION}",
      "sha256": "$(sha256sum "$OUTPUT/cloud-hypervisor" | awk '{print $1}')"
    },
    "virtiofsd": {
      "file": "virtiofsd",
      "version": "${VIRTIOFSD_VERSION}",
      "sha256": "$(sha256sum "$OUTPUT/virtiofsd" | awk '{print $1}')"
    },
    "kernel": {
      "file": "vmlinux.bin",
      "version": "${LINUX_VERSION}",
      "sha256": "$(sha256sum "$OUTPUT/vmlinux.bin" | awk '{print $1}')"
    },
    "rootfs": {
      "file": "rootfs.ext4",
      "version": "${RELEASE_TAG}",
      "sha256": "$(sha256sum "$OUTPUT/rootfs.ext4" | awk '{print $1}')",
      "sbom": {
        "file": "rootfs.sbom.spdx.json",
        "sha256": "$(sha256sum "$OUTPUT/rootfs.sbom.spdx.json" | awk '{print $1}')"
      }
    },
    "supervisor": {
      "file": "awf-supervisor",
      "version": "${RELEASE_TAG}",
      "sha256": "$(sha256sum "$OUTPUT/awf-supervisor" | awk '{print $1}')"
    }
  },
  "cloudHypervisor": {
    "version": "${CLOUD_HYPERVISOR_VERSION}",
    "binarySha256": "${CLOUD_HYPERVISOR_BINARY_SHA256}"
  },
  "virtiofsd": {
    "version": "${VIRTIOFSD_VERSION}",
    "source": "https://gitlab.com/virtio-fs/virtiofsd/-/tree/v${VIRTIOFSD_VERSION}",
    "sourceTag": "v${VIRTIOFSD_VERSION}",
    "sourceCommit": "${VIRTIOFSD_SOURCE_COMMIT}",
    "crate": "https://static.crates.io/crates/virtiofsd/virtiofsd-${VIRTIOFSD_VERSION}.crate",
    "crateSha256": "${VIRTIOFSD_CRATE_SHA256}",
    "cargoLockSha256": "${virtiofsd_cargo_lock_sha256}",
    "build": "cargo build --release --locked",
    "rustToolchain": "${virtiofsd_rustc_version}",
    "binarySha256": "$(sha256sum "$OUTPUT/virtiofsd" | awk '{print $1}')"
  },
  "kernel": {
    "version": "${LINUX_VERSION}",
    "sourceSha256": "${LINUX_SHA256}",
    "configSha256": "${KERNEL_CONFIG_SHA256}",
    "upstreamConfigSha256": "${KERNEL_CONFIG_SHA256}",
    "configSource": "guest/cloud-hypervisor/kernel.config (PCI-capable)",
    "configOverlay": "scripts/config --enable FUSE_FS --enable VIRTIO_FS followed by olddefconfig",
    "finalConfigSha256": "$(sha256sum "$OUTPUT/kernel.config" | awk '{print $1}')"
  },
  "userspace": {
    "base": "awf-cloud-hypervisor-guest-base",
    "baseImage": "${GUEST_BASE_IMAGE}",
    "baseImageId": "${guest_base_image_id}",
    "image": "${PRIMARY_IMAGE}",
    "imageId": "${primary_image_id}",
    "dockerfileSha256": "${guest_dockerfile_sha256}",
    "distribution": "ubuntu:26.04"
  }
}
EOF

cat >"$OUTPUT/enclave-manifest.json" <<EOF
{
  "schemaVersion": 2,
  "artifactType": "awf-cloud-hypervisor-enclave-rootfs-set",
  "architecture": "x86_64",
  "release": {
    "repository": "github/gh-aw-firewall",
    "workflow": "${ARTIFACT_SIGNER_WORKFLOW}",
    "tag": "${RELEASE_TAG}",
    "sourceCommit": "$(git -C "$ROOT" rev-parse HEAD)"
  },
  "compatibility": {
    "cloudHypervisorVersion": "${CLOUD_HYPERVISOR_VERSION}",
    "kernelVersion": "${LINUX_VERSION}",
    "supervisorVersion": "${RELEASE_TAG}"
  },
  "guestBase": {
    "image": "${GUEST_BASE_IMAGE}",
    "imageId": "${guest_base_image_id}"
  },
  "entrypoints": {
    "script": "/usr/local/bin/run-enclave-script",
    "agent": "/usr/local/bin/run-enclave-agent"
  },
  "rootfs": {
    "file": "enclave-rootfs.ext4",
    "version": "${RELEASE_TAG}",
    "sha256": "$(sha256sum "$OUTPUT/enclave-rootfs.ext4" | awk '{print $1}')",
    "sizeBytes": $(stat -c '%s' "$OUTPUT/enclave-rootfs.ext4"),
    "uid": 65534,
    "gid": 65534,
    "sourceImage": "${ENCLAVE_IMAGE}",
    "sourceImageDigest": "${enclave_image_digest}",
    "sourceImageId": "${enclave_image_id}",
    "sbom": {
      "file": "enclave-rootfs.sbom.spdx.json",
      "sha256": "$(sha256sum "$OUTPUT/enclave-rootfs.sbom.spdx.json" | awk '{print $1}')"
    }
  }
}
EOF

cat >"$OUTPUT/sbom.spdx.json" <<EOF
{
  "spdxVersion": "SPDX-2.3",
  "dataLicense": "CC0-1.0",
  "SPDXID": "SPDXRef-DOCUMENT",
  "name": "awf-cloud-hypervisor-test-x86_64",
  "documentNamespace": "https://github.com/github/gh-aw-firewall/cloud-hypervisor-test/${SOURCE_DATE_EPOCH}",
  "creationInfo": {
    "created": "2026-01-01T00:00:00Z",
    "creators": ["Tool: guest/cloud-hypervisor/build-test-artifacts.sh"]
  },
  "packages": [
    {
      "name": "cloud-hypervisor",
      "SPDXID": "SPDXRef-CloudHypervisor",
      "versionInfo": "${CLOUD_HYPERVISOR_VERSION}",
      "downloadLocation": "https://github.com/cloud-hypervisor/cloud-hypervisor/releases/tag/v${CLOUD_HYPERVISOR_VERSION}",
      "filesAnalyzed": false,
      "licenseConcluded": "Apache-2.0 OR BSD-3-Clause",
      "licenseDeclared": "Apache-2.0 OR BSD-3-Clause",
      "copyrightText": "NOASSERTION"
    },
    {
      "name": "linux",
      "SPDXID": "SPDXRef-Linux",
      "versionInfo": "${LINUX_VERSION}",
      "downloadLocation": "https://cdn.kernel.org/pub/linux/kernel/v6.x/linux-${LINUX_VERSION}.tar.xz",
      "filesAnalyzed": false,
      "licenseConcluded": "GPL-2.0-only",
      "licenseDeclared": "GPL-2.0-only",
      "copyrightText": "NOASSERTION"
    },
    {
      "name": "virtiofsd",
      "SPDXID": "SPDXRef-Virtiofsd",
      "versionInfo": "${VIRTIOFSD_VERSION}",
      "downloadLocation": "https://static.crates.io/crates/virtiofsd/virtiofsd-${VIRTIOFSD_VERSION}.crate",
      "filesAnalyzed": false,
      "licenseConcluded": "Apache-2.0 AND BSD-3-Clause",
      "licenseDeclared": "Apache-2.0 AND BSD-3-Clause",
      "copyrightText": "NOASSERTION"
    },
    {
      "name": "awf-build-tools-sysroot",
      "SPDXID": "SPDXRef-BuildTools",
      "versionInfo": "${primary_image_id}",
      "downloadLocation": "NOASSERTION",
      "filesAnalyzed": false,
      "licenseConcluded": "NOASSERTION",
      "licenseDeclared": "NOASSERTION",
      "copyrightText": "NOASSERTION"
    }
  ],
  "relationships": [
    { "spdxElementId": "SPDXRef-DOCUMENT", "relationshipType": "DESCRIBES", "relatedSpdxElement": "SPDXRef-CloudHypervisor" },
    { "spdxElementId": "SPDXRef-DOCUMENT", "relationshipType": "DESCRIBES", "relatedSpdxElement": "SPDXRef-Virtiofsd" },
    { "spdxElementId": "SPDXRef-DOCUMENT", "relationshipType": "DESCRIBES", "relatedSpdxElement": "SPDXRef-Linux" },
    { "spdxElementId": "SPDXRef-DOCUMENT", "relationshipType": "DESCRIBES", "relatedSpdxElement": "SPDXRef-BuildTools" }
  ]
}
EOF

TIMEFORMAT='[timing] guest bundle packaging: %R s'
time tar \
  --sort=name \
  --mtime="@${SOURCE_DATE_EPOCH}" \
  --owner=0 \
  --group=0 \
  --numeric-owner \
  --create \
  --gzip \
  --file "$OUTPUT/awf-cloud-hypervisor-test-x86_64.tar.gz" \
  --directory "$OUTPUT" \
  cloud-hypervisor \
  virtiofsd \
  vmlinux.bin \
  kernel.config \
  rootfs.ext4 \
  rootfs.sbom.spdx.json \
  awf-supervisor \
  SHA256SUMS \
  manifest.json \
  sbom.spdx.json

TIMEFORMAT='[timing] enclave bundle packaging: %R s'
time tar \
  --sort=name \
  --mtime="@${SOURCE_DATE_EPOCH}" \
  --owner=0 \
  --group=0 \
  --numeric-owner \
  --create \
  --gzip \
  --file "$OUTPUT/awf-cloud-hypervisor-enclave-rootfs-x86_64.tar.gz" \
  --directory "$OUTPUT" \
  enclave-rootfs.ext4 \
  enclave-rootfs.sbom.spdx.json \
  enclave-rootfs.SHA256SUMS \
  enclave-manifest.json
report_disk packaging
