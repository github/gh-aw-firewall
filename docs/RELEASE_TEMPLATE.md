# Release Notes Template

This file is used to generate release notes automatically during the release workflow.
Edit this file to change the format of release notes for all future releases.

## Available Placeholders

| Placeholder | Description | Example |
|-------------|-------------|---------|
| `{{CHANGELOG}}` | Auto-generated changelog from GitHub API or git log | PR list or commit list |
| `{{CLI_HELP}}` | Output of `awf --help` command | CLI usage and options |
| `{{REPOSITORY}}` | GitHub repository path | `github/gh-aw-firewall` |
| `{{VERSION}}` | Full version tag with 'v' prefix | `v0.3.0` |
| `{{VERSION_NUMBER}}` | Version number without 'v' prefix | `0.3.0` |

## Template Content

Everything below the `---` separator becomes the release notes.

---

{{CHANGELOG}}

## Breaking change: hosted web is disabled by default

Omitting `apiProxy.hostedWeb.claude`, `.codex`, or `.gemini` now disables that
provider's hosted search, fetch, and retrieval at the sidecar adapter, regardless
of engine or BYOK configuration. `network.allowDomains` is not a fallback, and
there is no unrestricted hosted-web setting.

**Migration:** For supported Claude/Codex hosted search, configure the relevant
provider with `enabled: true` and an explicit `allowedDomains` or `blockedDomains`
policy. Existing explicit enabled Claude/Codex policies are unchanged. Gemini
retains the same config shape, but **all Gemini and Vertex hosted retrieval,
including Google Search, remains unsupported** and is rejected even with an
explicit enabled policy. Accepted configuration does not enable those tools;
non-retrieval tools remain unchanged.

For **gh-aw workflows**, declare `network.hosted-web` or the compiler's equivalent
explicit hosted-web policy, then recompile. Ordinary network allowlists do not
authorize provider-hosted search.

HTTP/SSE remain supported. Hosted-web-enforced routes reject opaque WebSocket
upgrades, compressed request bodies (`hosted_web_transport_unsupported`), and
opaque batch/cache references. OpenAI Chat hosted search is rejected because
it has no supported domain filters. See the
[hosted-web configuration contract](https://github.com/{{REPOSITORY}}/blob/{{VERSION}}/docs/awf-config-spec.md#98-claude-hosted-web-search-and-fetch)
and [Gemini policy](https://github.com/{{REPOSITORY}}/blob/{{VERSION}}/docs/awf-config-spec.md#911-gemini-hosted-web-policy).

## CLI Options

```
{{CLI_HELP}}
```

## Installation

### Installer

The installer verifies GitHub release provenance and requires a trusted,
authenticated `gh` CLI. Obtain and review `install.sh` through an independently
authenticated channel before running it; never pipe an unauthenticated download
into a privileged shell. After authenticating `gh`, explicitly preserve its
token across `sudo`:

```bash
gh auth status
export GH_TOKEN="$(gh auth token)"
sudo --preserve-env=GH_TOKEN bash ./install.sh {{VERSION}}
unset GH_TOKEN
```

This installer:
- Automatically detects your OS (Linux or macOS) and architecture (x86_64/aarch64/arm64)
- Verifies the signed release identity and GitHub artifact attestations before installation
- Verifies the release checksum and downloaded payload
- Validates the file is a valid executable (ELF on Linux, Mach-O on macOS)
- Installs to `/usr/local/bin/awf`

### Manual Binary Installation (Alternative)

**Linux (x64):**
```bash
curl -fL https://github.com/{{REPOSITORY}}/releases/download/{{VERSION}}/awf-linux-x64 -o awf
curl -fL https://github.com/{{REPOSITORY}}/releases/download/{{VERSION}}/checksums.txt -o checksums.txt
sha256sum -c checksums.txt --ignore-missing
chmod +x awf
sudo mv awf /usr/local/bin/
```

**Linux (ARM64):**
```bash
curl -fL https://github.com/{{REPOSITORY}}/releases/download/{{VERSION}}/awf-linux-arm64 -o awf
curl -fL https://github.com/{{REPOSITORY}}/releases/download/{{VERSION}}/checksums.txt -o checksums.txt
sha256sum -c checksums.txt --ignore-missing
chmod +x awf
sudo mv awf /usr/local/bin/
```

**macOS (Apple Silicon / ARM64):**
```bash
curl -fL https://github.com/{{REPOSITORY}}/releases/download/{{VERSION}}/awf-darwin-arm64 -o awf
curl -fL https://github.com/{{REPOSITORY}}/releases/download/{{VERSION}}/checksums.txt -o checksums.txt
shasum -a 256 -c checksums.txt --ignore-missing
chmod +x awf
sudo mv awf /usr/local/bin/
```

**macOS (Intel / x64):**
```bash
curl -fL https://github.com/{{REPOSITORY}}/releases/download/{{VERSION}}/awf-darwin-x64 -o awf
curl -fL https://github.com/{{REPOSITORY}}/releases/download/{{VERSION}}/checksums.txt -o checksums.txt
shasum -a 256 -c checksums.txt --ignore-missing
chmod +x awf
sudo mv awf /usr/local/bin/
```

### NPM Installation (Alternative)

```bash
# Install from tarball
npm install -g https://github.com/{{REPOSITORY}}/releases/download/{{VERSION}}/awf.tgz
```

## Quick Start

```bash
# Basic usage with domain whitelist
sudo awf --allow-domains github.com,api.github.com -- curl https://api.github.com

# Pass environment variables
sudo awf --allow-domains api.github.com -e GITHUB_TOKEN=xxx -- gh api /user

# Mount additional volumes
sudo awf --allow-domains github.com -v /my/data:/data:ro -- cat /data/file.txt

# Set working directory in container
sudo awf --allow-domains github.com --container-workdir /workspace -- pwd
```

See [README.md](https://github.com/{{REPOSITORY}}/blob/{{VERSION}}/README.md) for full documentation.

## Container Images

Published to GitHub Container Registry:
- `ghcr.io/{{REPOSITORY}}/squid:{{VERSION_NUMBER}}`
- `ghcr.io/{{REPOSITORY}}/agent:{{VERSION_NUMBER}}`
- `ghcr.io/{{REPOSITORY}}/squid:latest`
- `ghcr.io/{{REPOSITORY}}/agent:latest`

### Image Verification

All container images are cryptographically signed with [cosign](https://github.com/sigstore/cosign) for authenticity verification.

```bash
# Verify image signature
cosign verify \
  --certificate-identity-regexp 'https://github.com/{{REPOSITORY}}/.*' \
  --certificate-oidc-issuer 'https://token.actions.githubusercontent.com' \
  ghcr.io/{{REPOSITORY}}/squid:{{VERSION_NUMBER}}
```

For detailed instructions including SBOM verification, see [docs/image-verification.md](https://github.com/{{REPOSITORY}}/blob/{{VERSION}}/docs/image-verification.md).
