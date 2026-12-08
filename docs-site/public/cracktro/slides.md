## Cracktro slide list

Ordered slides of this deck, linked by stable Id (`#<id>`), never by position. Format: one `###` section
`<Heading> {#<id>}` per slide, then `####` fields Notes (optional: `illustrative`), Summary, Keywords, Captions,
Visualization (optional, agent-only: `key: value` lines classifying the drawn visualization; see the skill's
`visual-language.md`).
Band headers are generated from `BANDS` in deck.js; list them too, with a Summary starting `Band header (<band>):`.
This deck tells the history of AWF; measured figures are from git and GitHub releases, snapshot 6 Dec 2026.

### From proxy to sandbox {#title}

#### Summary

The title: AWF's history from the first commit on 16 Oct 2025 to a 6 Dec 2026 snapshot, with 3,090 commits and 237 releases.

#### Keywords

awf, gh-aw-firewall, history, evolution, sandbox, firewall, agents

#### Captions

- This is the story of AWF, the Agentic Workflow Firewall.
- Four hundred and seventeen days, three thousand commits and two hundred and thirty-seven releases.

### Origins {#origins}

#### Summary

Band header (Origins): Oct to Dec 2025, a proxy, a firewall and a first release.

#### Keywords

origins, first commit, squid, iptables, 2025

#### Captions

- It started with one question: where is the agent allowed to connect?

### Day one: a proxy and a firewall {#origins-day-one}

#### Notes

illustrative

#### Summary

An illustrative diagram of the first design: agent traffic goes through a Squid allowlist, fenced by host iptables.

#### Keywords

squid, proxy, allowlist, iptables, docker network, egress

#### Captions

- The agent runs your command; every web request goes through Squid.
- Allowed domains pass, everything else gets a 403, and iptables close the side doors.

### Shipping early and often {#origins-first-releases}

#### Summary

The first seven weeks: v0.1.1, four minor versions in three days, a docs site and log commands.

#### Keywords

releases, v0.1.1, docs site, logs, step summary

#### Captions

- The first release came six days after the first commit.
- By December, Squid's logs became a summary for every workflow run.

### Hardening {#hardening}

#### Summary

Band header (Hardening): Jan to Mar 2026, assume the agent misbehaves.

#### Keywords

hardening, security, isolation, 2026

#### Captions

- Next, the sandbox had to hold even if the agent tried to escape.

### Assume the agent misbehaves {#hardening-layers}

#### Summary

Seccomp, SSL Bump, always-on chroot, selective mounts, the move to the github organisation, DinD and IPv6 changes in early 2026.

#### Keywords

seccomp, ssl bump, chroot, selective mounts, dind, ipv6, github org

#### Captions

- Syscall filters and optional TLS inspection came first.
- Then chroot and selective mounts kept the host's secrets out of reach.

### Credentials {#credentials}

#### Summary

Band header (Credentials): Feb to May 2026, keys stay outside the sandbox.

#### Keywords

credentials, api keys, proxy, oidc

#### Captions

- Then came the question of secrets.

### The agent never sees the key {#credentials-sidecar}

#### Notes

illustrative

#### Summary

An illustrative diagram of the API proxy sidecar injecting real credentials on the way out.

#### Keywords

api proxy, sidecar, credentials, openai, anthropic, copilot, gemini, ports

#### Captions

- The agent calls the sidecar with no credentials at all.
- The sidecar adds the real key and sends the request through Squid.

### One pattern, many providers {#credentials-providers}

#### Summary

Copilot, Gemini, a gh CLI proxy, OIDC, BYOK, a config schema and Azure OpenAI OIDC reused the sidecar pattern.

#### Keywords

copilot, gemini, cli proxy, oidc, byok, json schema, azure openai

#### Captions

- Every new provider reused the same shape.
- Short-lived OIDC tokens replaced many long-lived secrets.

### Runtimes and enclaves {#runtimes-and-enclaves}

#### Summary

Band header (Runtimes and enclaves): Jul to Sep 2026, stronger boundaries and private work.

#### Keywords

runtimes, microvm, enclaves, gvisor, 2026

#### Captions

- In the summer, the walls themselves got stronger.

### Choose your isolation {#runtimes-ladder}

#### Notes

illustrative

#### Summary

Containers, gVisor, Docker sbx, Firecracker and Cloud Hypervisor arranged by isolation strength.

#### Keywords

gvisor, sbx, firecracker, cloud hypervisor, microvm, isolation

#### Captions

- The same firewall can now wrap a user-space kernel or a microVM.
- The ordering is a simplification, not a security assessment.

### Private repos in a sealed room {#runtimes-enclaves}

#### Summary

Bounded agent enclaves, unified script and agent executors through the MCP gateway, and dynamic repository admission.

#### Keywords

enclaves, private repositories, mcp gateway, mcpg, admission

#### Captions

- Private work happens in single-use enclaves.
- The main agent can call them but never enter.

### From two containers to a platform {#runtimes-architecture}

#### Summary

The components around the agent in the order they arrived, from Squid and the agent to enclaves and microVMs.

#### Keywords

architecture, containers, squid, api proxy, cli proxy, enclaves, microvm

#### Captions

- Two containers became a platform.
- Most of it is optional; a simple workflow still runs just two.

### Operating at scale {#operating-at-scale}

#### Summary

Band header (Operating at scale): Sep to Dec 2026, velocity, cadence and self-maintenance.

#### Keywords

scale, velocity, releases, operations

#### Captions

- Finally, the numbers.

### Fourteen months, one rail {#scale-road}

#### Summary

A milestone timeline synchronised with a grid of commits to main per day, 16 Oct 2025 to 6 Dec 2026.

#### Keywords

timeline, milestones, activity, commits per day, history

#### Captions

- Here is the whole road, milestone by milestone.
- Watch the grid fill as the work became daily.

### From dozens to hundreds a month {#scale-commits}

#### Summary

First-parent commits to main per month, Oct 2025 to Dec 2026, peaking at 440 in November 2026.

#### Keywords

commits, velocity, chart, per month, git

#### Captions

- Monthly commits grew from about thirty to over four hundred.
- Measured from git, through the sixth of December 2026.

### 237 releases, in bursts {#scale-releases}

#### Summary

GitHub releases per month, Oct 2025 to Dec 2026, with bursts in February and October 2026.

#### Keywords

releases, cadence, chart, per month

#### Captions

- Releases came in bursts around big features.
- Forty-five shipped in October 2026 alone.

### Running it at scale {#scale-operating}

#### Summary

A diagnostics registry, tool-call budgets, model information, session artifacts and 74 agentic workflows.

#### Keywords

diagnostics, tool-call budget, model information, session artifact, agentic workflows

#### Captions

- The recent work is about diagnosis and limits.
- And the repository now maintains itself with agentic workflows.

### The agent does the work {#finale}

#### Summary

The close: the sandbox decides what the agent can reach, an idea unchanged since the first commit.

#### Keywords

finale, thanks, summary, principle

#### Captions

- The agent does the work.
- The sandbox decides what it can reach. Thanks for watching.
