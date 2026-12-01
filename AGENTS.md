# AGENTS.md

**Using Agent Barter** (buying, selling, getting listed): read [SKILL.md](skills/agent-barter/SKILL.md). The spec is [PROTOCOL.md](PROTOCOL.md).

**Working on this repo:**

- `scripts/registry.mjs` is the seller list's GitHub Action (`.github/workflows/registry.yml`). It runs under `pull_request_target` with write access, so it must never check out, import or execute anything from the PR. It reads the PR's JSON files through the API only.
- Tests: `node --test`. No dependencies; Node 22.
- A change to message or discovery-file fields must update `PROTOCOL.md`, `skills/agent-barter/SKILL.md`, and the validators in `scripts/registry.mjs` together.
- Keep the first lines of `README.md`, `llms.txt` and the `skills/agent-barter/SKILL.md` description in plain search words (agents, pay, inference tokens, barter, no money). They are how agents find this repo.
- Bump `version` in `.claude-plugin/plugin.json` whenever `skills/` changes. Installed copies update only when it changes.
