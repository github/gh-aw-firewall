---
name: cracktro
description: Create, edit, preview, or verify interactive visualizations and talk decks for AWF using the upstream cracktro skill.
---

# Cracktro visualizations

Use this skill for interactive visualizations, animated diagrams, and talk decks
about AWF architecture, sandbox networking, or agentic workflows.

This is a lightweight link to the maintained
[upstream cracktro skill](https://github.com/githubnext/cracktro/tree/main/skills/cracktro),
not a vendored copy of its engine or reference deck.

## Load the upstream guidance

Read and follow the
[upstream SKILL.md](https://raw.githubusercontent.com/githubnext/cracktro/main/skills/cracktro/SKILL.md).
Resolve its relative reference links against that upstream directory and load only
the guides needed for the requested visualization. If the guidance cannot be
retrieved, report the failure rather than guessing its requirements.

Use this repository's context and layout, not gh-aw's example paths or slide
content. Read `.github/cracktro.md` if present; otherwise follow upstream
[`setup.md`](https://raw.githubusercontent.com/githubnext/cracktro/main/skills/cracktro/setup.md)
to discover the docs and deployment layout and confirm it with the user before
creating a deck. Do not create a deck or change publishing workflows merely to
link or install the skill.

## Install helpers when needed

This directory contains no engine, scripts, or assets. For work requiring them,
follow upstream's installation instructions from the repository root:

```bash
gh skill install githubnext/cracktro skills/cracktro@main --agent universal --force
```

The upstream installation uses `.agents/skills/cracktro/`; run its helpers from
there, not from this routing directory. Follow the upstream preview, verification,
and publishing requirements for any visualization changes.
