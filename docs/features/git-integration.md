---
id: 34
title: Fossil Integration
group: Infrastructure Features
---

**Purpose:** Atomic check-ins, branching strategies, and clean history management in the project's Fossil repository. GSD manages Fossil projects only (`fossil` 2.29 or later on `PATH`); a git project is migrated once with `fossil import --git` and `gsd-tools planning import` — see [Migrating a GSD project from git to Fossil](migration/git-to-fossil.md).

**Requirements:**
- REQ-GIT-01: Each task MUST get its own atomic check-in: `fossil commit` with an explicit file list (Fossil has no staging index; new files are `fossil add`ed first, agent check-ins carry `--user-override clanker`)
- REQ-GIT-02: Commit messages MUST follow structured format: `type(scope): description`
- REQ-GIT-03: System MUST support 3 branching strategies (`vcs.branching_strategy`): `none`, `phase`, `milestone`
- REQ-GIT-04: Phase strategy MUST create one branch per phase
- REQ-GIT-05: Milestone strategy MUST create one branch per milestone
- REQ-GIT-06: Complete-milestone MUST offer to merge and close the branches (recommended), merge and keep them open, close without merging, or keep them. Fossil has no squash merge and never deletes a branch: every merge is a merge check-in, and a branch is closed
- REQ-GIT-07: System MUST respect `commit_docs` setting for `.planning/` files
- REQ-GIT-08: System MUST auto-detect `.planning` in the Fossil `ignore-glob` setting and skip commits

**VCS surface:** prompts reach Fossil through `gsd-tools vcs <op>` (add, commit, diff, log, status, sync, tag, …) and parallel executors run in separate Fossil checkouts managed by `gsd-tools checkout …` — see [CLI Tools](CLI-TOOLS.md). The default branch is `trunk`. Configuration lives under `vcs.*` (a legacy `git.*` section is moved there automatically the first time the config loads).

**Planning docs in the Fossil wiki:** with `planning.store: "wiki"` (the default for new Fossil projects) the wiki is the source of truth for planning documents: `.planning/<path>.md` maps to the page `GSD/<path>`, and `.planning/` is a local mirror excluded through `ignore-glob`, so planning docs are never committed. `gsd-tools planning pull` fills the mirror, the `gsd-planning-wiki-sync` hook pushes each edit, and `planning import` moves an existing `.planning/` tree into the wiki. Existing projects stay on `"files"` until they import.

**Fossil tickets:** phase and plan work is tracked as Fossil tickets on a versioned GSD schema, installed and checked with `/gsd-tickets`. Tickets assigned to `clanker` are the agent's work queue; `/gsd-inbox` triages unassigned and external tickets.

**Commit Format:**
```
type(phase-plan): description

# Examples:
docs(08-02): complete user registration plan
feat(08-02): add email confirmation flow
fix(03-01): correct auth token expiry
```
