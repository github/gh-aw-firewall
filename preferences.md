# Engine preferences

These settings are inferred conventions for the weekly architecture workflows,
not an explicit user preference for all repository automation.

- Engine: Copilot, matching the active maintenance sources
  `.github/workflows/refactoring-scanner.md`,
  `.github/workflows/duplicate-code-detector.md` and
  `.github/workflows/export-audit.md`.
- Inference: GitHub Copilot with the repository's existing `model: router`
  convention and `copilot-requests: write` organization-billed authentication.
- Compatibility: no plugins, extra skills, browser, or external provider is
  required. Compilation validates configuration; live inference access is not
  verified by authoring these workflows.
