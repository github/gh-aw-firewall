# Contributing to Agentic Workflow Firewall

Thank you for your interest in contributing! We welcome contributions from the community and are excited to work with you.

## 🚀 Quick Start for Contributors

1. **Fork and clone the repository**
   ```bash
   git clone https://github.com/yourname/gh-aw-firewall.git
   cd awf
   ```

2. **Set up the development environment**
   ```bash
   # Install dependencies
   npm install

   # Build the project
   npm run build

3. **Submit your contribution**
   - Create a new branch for your feature or fix
   - Make your changes
   - Run tests and linter to ensure all checks pass
   - Submit a pull request

## 🛠️ Development Setup

### Prerequisites
- **Docker**: Must be running for integration tests
- **Node.js**: v22.0.0+ and npm for AWF; Node 22.22.2+ on the Node 22 line for Markdown lint tooling
- **Root/Sudo Access**: Required for testing iptables functionality
- **Git**: For version control

### Build Commands
- `npm install` - Install dependencies
- `npm run build` - Build TypeScript to dist/
- `npm run dev` - Watch mode (rebuilds on changes)
- `npm test` - Run tests
- `npm test:watch` - Run tests in watch mode
- `npm run lint` - Lint TypeScript files
- `npm run lint:md` - Lint Markdown with `markdownlint-cli`, including hidden workflow files, using `.markdownlint.json`; excludes dependency directories, `.specify`, and `.claude`
- `npm run clean` - Clean build artifacts

### npm Package Feed

All repository packages use the Microsoft-approved npm feed,
`https://packagefeedproxy.microsoft.io/npm/`. Each package root has a `.npmrc`
because npm does not inherit the repository root configuration when installing
from an independent nested package. Lockfiles use the same feed without changing
package versions or integrity hashes.

CI and npm-capable container images also set `NPM_CONFIG_REGISTRY` so global
installs and scratch-directory installs use the approved feed. Agentic workflow
post-processing preserves this environment setting and permits the feed in
sandboxes that already allow npm package downloads. After recompiling workflows,
run `npx tsx scripts/ci/postprocess-smoke-workflows.ts` as usual.

Keep package installs and `npm outdated` on this feed. The dependency audit may
query `registry.npmjs.org` for advisory data only; it is not an install fallback.
Do not override the registry to bypass feed failures. Report the failing package
and feed response instead.

### Code Health reviews

[Architecture](.github/workflows/code-health-architecture.md) looks for recurring maintenance costs.
[Contracts](.github/workflows/code-health-contracts.md) traces supported inputs to incorrect behavior.
Each runs four times per weekday. Maintainers can also select **Run workflow** in Actions and
provide a file or directory as the optional `target` instead of sampling.

Both reviews inspect a read-only checkout and file at most one finding per run, not a pull request.
They pause at 20 open `code-health-finding` issues across both reviews. Findings expire after seven days.
The [shared protocol](.github/workflows/shared/code-health.md) and
[sampler](.github/workflows/shared/code-health-explore.cjs) are adapted from `github/gh-aw`.

## 📝 How to Contribute

### Reporting Issues
- Use the GitHub issue tracker to report bugs
- Include detailed steps to reproduce the issue
- Include version information (`awf --version`)
- Include Docker version (`docker --version`)
- Include relevant log output (use `--log-level debug`)

### Suggesting Features
- Open an issue describing your feature request
- Explain the use case and how it would benefit users
- Include examples if applicable

### Contributing Code

#### Code Style
- Follow TypeScript best practices
- Use `npm run lint` to check code style
- Ensure all tests pass (`npm test`)
- Write tests for new functionality
- Add JSDoc comments for public APIs

#### Logging
When adding log output, always use the logger from `src/logger.ts`:

```typescript
import { logger } from './logger';

// Use appropriate log levels
logger.info('Starting operation...');
logger.debug('Configuration details:', config);
logger.warn('Potential issue detected');
logger.error('Operation failed:', error);
logger.success('Operation completed successfully');
```

#### File Organization
- Prefer creating new files grouped by functionality over adding to existing files
- Place core logic in `src/`
- Place container configurations in `containers/`
- Place CI/CD scripts in `scripts/ci/`
- Add tests alongside your code (e.g., `feature.ts` and `feature.test.ts`)

### Documentation
- Update documentation for any new features
- Add examples where helpful
- Ensure documentation is clear and concise

### Interactive Visualizations

Use the [cracktro skill](.github/skills/cracktro/SKILL.md) to create interactive
AWF visualizations, animated architecture diagrams, and talk decks. It links to
the maintained [upstream skill](https://github.com/githubnext/cracktro/tree/main/skills/cracktro)
and documents how to install its helpers when needed. On first use, follow its
setup guide to discover and confirm this repository's deck layout; gh-aw's deck
paths are examples, not AWF defaults.

### Testing
- Write unit tests for new functionality
- Ensure all tests pass (`npm test`)
- Test manually with Docker containers when possible
- Integration tests require sudo access for iptables

## 🔄 Pull Request Process

1. **Before submitting:**
   - Run `npm run lint` to check code style
   - Run `npm test` to ensure all tests pass
   - Run `npm run build` to verify clean build
   - Keep `--ignore-scripts` on all workflow lock-file `npm install -g` steps for engine CLIs (for example `@anthropic-ai/claude-code` and `@openai/codex`)
   - Test your changes manually
   - Update documentation if needed

2. **Pull request requirements:**
   - Clear description of what the PR does
   - Reference any related issues
   - Include tests for new functionality
   - Ensure CI passes (including test coverage checks)
   - Review the automated coverage report posted as a PR comment

3. **Review process:**
   - Maintainers will review your PR
   - The coverage report bot will automatically comment with test coverage metrics
   - Address any feedback
   - Once approved, your PR will be merged

## 🏗️ Project Structure

```
/
├── src/                     # TypeScript source code
│   ├── cli.ts               # CLI entry point
│   ├── docker-manager.ts    # Docker container management
│   ├── squid-config.ts      # Squid proxy configuration
│   ├── host-iptables.ts     # Host-level iptables management
│   ├── logger.ts            # Logging utilities
│   └── types.ts             # TypeScript type definitions
├── containers/              # Docker container definitions
│   ├── squid/               # Squid proxy container
│   └── agent/               # Agent execution container
├── scripts/                 # Utility scripts
│   └── ci/                  # CI/CD scripts
├── docs/                    # Documentation
├── .github/workflows/       # GitHub Actions CI/CD
├── dist/                    # Built JavaScript (generated)
├── package.json             # npm package configuration
└── tsconfig.json            # TypeScript configuration
```

## 🤝 Community

- Participate in discussions on GitHub issues
- Help other contributors and users

## 📜 Code of Conduct

This project follows the GitHub Community Guidelines. Please be respectful and inclusive in all interactions.

## ❓ Getting Help

- Check the [README.md](README.md) for usage instructions
- Review the [Quick Start Guide](docs/quickstart.md) for setup
- Explore [AGENTS.md](AGENTS.md) for detailed development guidance
- Ask questions in GitHub issues
- Look at existing code and tests for examples

Thank you for contributing to Agentic Workflow Firewall! 🎉
