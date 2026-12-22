# ADR-XXXX: GSD manages Fossil projects. Git is replaced, the wiki holds planning docs, and tickets follow one schema

> **Number pending:** no GitHub issue has been opened for this epic, so the `XXXX` prefix stays until one is; `scripts/gen-adr-index.cjs` rejects the name, and the ADR index is regenerated once the file is renamed.

- **Status:** Proposed. This is the design lock for the Fossil port epic. It is ratified to `Accepted` when the epic's *Done when* list holds.
- **Date:** 2026-12-21
- **Issue:** _to be opened. The filename prefix is a placeholder until the issue number is assigned (see [Naming Convention](README.md#naming-convention))._
- **Supersedes:** nothing. Once delivered, this retires the git-only parts of [ADR-0004](0004-worktree-workstream-seam-module.md) (the worktree seam) and of [ADR-5812](5812-worktree-residue-removal-guards.md). Their safety policies carry over to Fossil checkouts.
- **Owner rulings (2026-12-21):**
  - GSD drops git and manages only Fossil projects. There is no dual backend.
  - Parallel executors are isolated in separate `fossil open` checkouts of the one repository file. These replace git worktrees.
  - The Fossil wiki is the source of truth for planning docs. Pages use a named hierarchy, and generated pages are also attached to branches and tags.
  - Fossil tickets follow one GSD schema, which is versioned and migratable and enforced by a skill. The assignee `clanker` is the agent's work queue. Other assignees are the repo's users plus a configurable list. Tickets carry milestone, phase and plan numbers. A scope field marks work outside GSD, so all reporting happens in one place.
  - The gsd-core repository itself stays on git and GitHub. This ADR covers GSD's runtime only.

Symbol names are the durable anchors. Line references are as of `next` @ `83604648b` and will drift.

## Context

GSD assumes git everywhere:
- 137 `execGit()` calls across 18 `src/*.cts` modules, through `execGit` in `src/shell-command-projection.cts`.
- A 3.7k-line worktree safety module, `src/worktree-safety.cts`.
- Five hooks.
- About 46 prompt files (workflows, agents, skills and commands) that tell agents to run raw `git`.
- Executor isolation through the harness's `isolation="worktree"`, which Claude Code supports only for git.

## Spike findings (Fossil 2.29, Windows 11, 2026-12-21)

Each row below was run against a scratch repository. **Verified** means it was observed working. Rows that are not marked verified are mapped but untested.

| Git operation used by GSD | Fossil equivalent | Notes |
|---|---|---|
| `rev-parse --show-toplevel` | `fossil info` → `local-root:` | Verified. A trailing `/` is included, and paths use forward slashes even on Windows. |
| `rev-parse HEAD` | `fossil info` → `checkout:` (first token) | Verified. Hashes are mixed SHA1 (40 chars) and SHA3-256 (64 chars) under the default hash policy. **Never assume a hash length.** |
| `status --porcelain` | `fossil changes --differ` | Verified. Output is `EDITED a.txt` / `EXTRA new.txt`, i.e. `STATUS<spaces>path`. Plain `changes` omits extras. |
| untracked files | `fossil extras` | Verified. |
| `ls-files` | `fossil ls` | Verified. |
| change detection | always pass `--hash` to `changes` and `commit` | **Found while building Phase 1.** By default Fossil compares mtime and size, so a rewrite of the same length within one second goes unseen: `changes` reports nothing, and `commit` then fails its own checkout checksum. Agents rewrite files that fast all the time. |
| `add` + `commit` (atomic, per task) | `fossil add F…` then `fossil commit -m MSG F… --no-warnings` | Verified. Only the named files are committed, and other edits stay pending. There is no staging index. |
| commit as the agent | `fossil commit --user-override clanker` | Verified. The timeline shows `clanker`. |
| `branch` / `checkout -b` | `fossil branch new B trunk` + `fossil update B`, or `commit --branch B` | Verified. |
| default branch | `trunk`, from the `main-branch` setting | Verified. `fossil settings main-branch` prints the setting name when it is unset, so default to `trunk`. |
| `merge-base A B` | `fossil merge-base A B` → `pivot=<hash>` | Verified. Fossil 2.29 ships this command. (`test-find-pivot` is not in release builds.) |
| `merge-base --is-ancestor A B` | `merge-base A B` equals `A` | Derived. |
| `diff A..B` | `fossil diff --from A --to B` (`--brief` for names only) | Verified. |
| `log` | `fossil timeline -n N -F "%h %b %a %c"` | Verified. |
| `worktree add DIR` | `mkdir DIR && cd DIR && fossil open REPO` (+ `fossil update BRANCH`) | Verified. On Windows the checkout DB is `_FOSSIL_`; elsewhere it is `.fslckout`. Detection must accept both. |
| `worktree list` | `fossil all ls -c` (only checkouts that exist) or `SELECT name FROM config WHERE name LIKE 'ckout:%'` | Verified. **A deleted directory leaves a stale `ckout:` row.** The prune policy must handle it. |
| `worktree remove` | `fossil close` + delete the directory | Verified. `close` keeps the files and removes the `ckout:` row. |
| merge executor branch back | in the main checkout: `fossil merge B` + `fossil commit` | Verified. Two branches were merged one after the other with no conflict. |
| concurrent commits from parallel checkouts | (same) | Verified. Two checkouts made 8 parallel commit pairs and all 16 succeeded. Busy-retry is still required as a policy. |
| `stash` / `reset --hard` / `checkout -- F` | `fossil stash` / `fossil revert` (+ `fossil update`) / `fossil revert F` | Mapped, not exercised. |
| `tag -a` | `fossil tag add NAME CHECKIN` | Mapped. |
| `info/exclude` | `fossil settings ignore-glob` (the unversioned, per-repo value) | Mapped. |
| `index.lock` race (#5048) | n/a. Fossil uses SQLite locking, so the risk is `SQLITE_BUSY` instead | `read-only-git-env.cts` is deleted, not ported. |

### Wiki

| Need | Fossil | Notes |
|---|---|---|
| create or update a page | `fossil wiki create\|commit NAME FILE --mimetype text/x-markdown` | Verified. Names may contain `/`. |
| read | `fossil wiki export NAME` | Verified. Exit code 1 with `not found` when the page is missing. |
| list | `fossil wiki ls` (`-a` adds pages attached to branches, check-ins and tags) | Verified. |
| current version id (stale-write check) | `SELECT b.uuid FROM tagxref x JOIN tag t USING(tagid) JOIN blob b ON b.rid=x.rid WHERE t.tagname='wiki-'\|\|NAME ORDER BY x.mtime DESC LIMIT 1` | Verified. The id changes on every commit. `wiki commit` does **no** parent check of its own, so GSD must compare ids. |
| attach to a branch or tag | page named `branch/<name>` / `tag/<name>` | Verified (`branch/gsd/p01`). |
| visible across checkouts | the wiki lives in the repo file | Verified. An edit from one checkout is read straight away from another. |

### Tickets

| Need | Fossil | Notes |
|---|---|---|
| install the schema | generate a config file of `config /config <len>` cards and run `fossil configuration import FILE` | Verified. A card is `config /config N`, then a newline, then `<mtime> '<name>' value '<sql-quoted>'`, where N is the byte length of the payload line without its newline. The `ticket-table` value must hold `ticket`, `ticketchng` **and** `ticketchng_idx1`. |
| reports | `config /reportfmt N` cards: `<mtime> '<title>' cols '' sqlcode '<sql>' jx '{}'` | Verified. **Importing `/reportfmt` replaces the whole report table.** The stock "All Tickets" report disappeared, so GSD ships the complete report set. |
| add, set and query | `fossil ticket add F V…`, `fossil ticket set UUID F V… [--quote]`, `fossil ticket show "<report>"` (tab-separated) | Verified. **Unknown field names are rejected**, so add the columns before writing the fields. |
| schema migration (add a column) | re-import `ticket-table` with the extra column | Verified. Existing tickets and their values survive, and the new column is NULL. No rebuild is required. |
| `clanker` user | `fossil user new clanker "GSD agent" <pw>` + `fossil user capabilities clanker ivwtk` | Verified. |
| assignee list built from users in TH1 | `query {SELECT login FROM user}` | **Fails: `access to table "user" is restricted`.** GSD generates the `assigned_choices` list itself from `fossil user list` plus config, and `tickets check` flags drift when users change. |

## Decision

### 1. One VCS owner
`execFossil` in `src/shell-command-projection.cts` (the existing subprocess seam, [ADR-0009](0009-shell-command-projection-module.md)) is the only place that spawns `fossil`. `src/vcs.cts` is the only module that knows Fossil's argv and output formats. It exposes typed operations: `repoRoot`, `headId`, `currentBranch`, `defaultBranch`, `changedFiles`, `untrackedFiles`, `trackedFiles`, `commitFiles`, `diffRange`, `mergeBase`, `isAncestor`, `merge`, `commitMerge`, `createCheckout`, `removeCheckout`, `listCheckouts`, `tag`, `ignoreLocal`, `revertFiles` and `stash`. Every other module and hook calls `vcs.cts`.

A lint rule bans `spawnSync('git'`, `execGit` and raw `'fossil'` spawns anywhere outside these two modules.

### 2. Checkout isolation
GSD creates executor checkouts itself with `gsd-tools checkout create|merge|remove|list`. Each gets its own branch, `gsd/<phase>-<plan>`. Merges back to trunk are serialized under the planning lock. The prune policy from `worktree-safety.cts` carries over to `checkout-safety.cts`: never discard uncommitted work, and handle stale `ckout:` rows.

Fossil records no "main" checkout among the checkouts of one repository file, so GSD records it. Each executor checkout holds `.gsd-checkout.json` at its root (`{"main": <abs root>, "branch", "plan"}`), and the name goes into the repository's ignore-glob. `status` also never reports it, in case a versioned ignore-glob omits it. `resolveProjectContext` reads the checkout database (`.fslckout` / `_FOSSIL_`) and this marker with no process started. It asks `fossil info` only when the filesystem cannot answer. `worktreeRoot` is the checkout the process is in, and `repoRoot` is the marker's `main` when that is still a live checkout. A plain second `fossil open` with no marker is its own main checkout. `ProjectContext.gitCommonDir` is gone, and `provenance.reason` uses `not_checkout` / `fossil_timed_out` / `fossil_unavailable` / `fossil_error`.

### 3. Planning docs in the wiki
A `PlanningStore` sits behind `planningPaths`. Its wiki backend maps `.planning/<path>.md` to the page `GSD/<path>`. `.planning/` becomes a local mirror that Fossil ignores. A PostToolUse hook writes through to the wiki, `planning pull` refreshes the mirror, and gates run `planning push --check`. A write is refused when the page's current version id differs from the one recorded at pull time.

Machine-local state, `config.json` and generated caches stay as local files.

### 4. Ticket schema
Versioned templates live in `gsd-core/templates/fossil-tickets/v<N>/`, with ordered steps in `migrations/`. `gsd-tools tickets check|apply|migrate|new|set|list|queue` lives in `src/fossil-tickets.cts`. The skill `skills/gsd-tickets` keeps a project in line with the schema. The guidelines are in `gsd-core/references/ticketing.md`.

Tickets own status and assignment. Wiki pages own content. The v1 columns, statuses and reports are listed in the epic plan.

## Consequences

- Breaking change and a major version. Existing git-managed GSD projects migrate with `fossil import --git` followed by `gsd-tools planning import`.
- `fossil` must be on PATH. The installer checks for it (Fossil 2.29 or later, because of `merge-base`). CI installs it on Linux, macOS and Windows.
- The pr-branch command is retired. `/gsd-ship` becomes verify → commit → merge to trunk → `fossil sync`. `/gsd-inbox` triages tickets.
- `git.*` config keys become `vcs.*`, migrated once. New keys: `tickets.agent_assignee`, `tickets.extra_assignees`, `tickets.external_categories` and `tickets.auto_create`.

## Delivery

The phases follow the epic plan:
- 0: this ADR.
- 1: the VCS seam.
- 2: `src` call sites.
- 3: checkout isolation.
- 4: hooks.
- 5: prompts.
- 6: GitHub-bound commands.
- 7: installer and new-project.
- 7b: the wiki store.
- 7c: tickets.
- 8: docs and release.

Each phase lands green on its own.

### What shipped (2026-12-21)

- **0, spike and ADR.** The mapping tables above. Findings that changed the plan: `fossil merge-base` exists, TH1 cannot read `user`, importing `/reportfmt` replaces every report, `ticket set` rejects unknown fields, a deleted checkout leaves a stale `ckout:` row, the Windows checkout DB is `_FOSSIL_`, and hashes mix SHA1 and SHA3.
- **1, the VCS seam.** `execFossil` went into the existing subprocess seam (`src/shell-command-projection.cts`) instead of a new `fossil-exec.cts`, because that seam already owns every spawn. `src/vcs.cts` holds the typed operations, plus `merge`, `commitMerge`, `update`, `createBranch`, `resolveCheckin`, `timeline`, `findCheckoutRoot` and `sync`. Test helper: `tests/helpers/fossil-repo.cjs`, which isolates `FOSSIL_HOME`.
- **2, `src` call sites.** Every `execGit` caller moved to `vcs.cts`. `execGit` and `read-only-git-env.cts` are deleted. `git-commit-timeout.cts` became `vcs-commit-timeout.cts`, and the default-branch lookup resolves `trunk` through `main-branch`. `git.*` config keys became `vcs.*`, with a one-time migration in `src/configuration.cts` (`migrateGitSection`; a key already under `vcs` wins). A lint rule bans git spawns.
- **3, checkout isolation.** `src/checkout-safety.cts` and `src/checkout-base-ref.cts` replace the worktree modules. `gsd-tools checkout create|merge|remove|list|cleanup-wave|record-agent|reap-orphans|worker-*|base-check`. Checkouts go to `<main-parent>/.gsd-checkouts/<main-basename>/<plan>` and carry `.gsd-checkout.json`. For hosts whose harness isolates (`harness-worktree`), GSD now creates the checkout itself and dispatches with no `isolation=` parameter. The `dispatch.isolation` vocabulary keeps its names.
- **4, hooks.** `hooks/lib/vcs-probe.js` replaces `git-probe.js`. The path guard enforces the executor's checkout, and the statusline, resume, workflow-guard and windsurf hooks read Fossil.
- **5, prompts.** Raw `git` in workflows, agents, skills and commands became `gsd-tools vcs …` / `gsd-tools checkout …`. The 28 `vcs` verbs are registered in `docs/CLI-SURFACE-MANIFEST.json`. `complete-milestone` tags with `fossil tag add`.
- **6, GitHub-bound commands.** The pr-branch command (`gsd-pr-branch`) and `pr-branch-patterns.cts` are retired. `planning.pr_strict` is still accepted in config, but nothing reads it any more. `/gsd-ship` is verify → commit → merge to trunk → `fossil sync` → ticket note. `/gsd-inbox` triages Fossil tickets. `/gsd-cleanup` closes merged `gsd/*` branches.
- **7, installer and new-project.** The installer requires Fossil 2.29 or later on PATH. `gsd-tools vcs init-project` runs `fossil init` + `fossil open` in `/gsd-new-project`. A git project gets a `fossil import --git` hint.
- **7b, wiki store.** `src/planning-store.cts` and `src/planning-store-wiki.cts`, `gsd-tools planning pull|push|import|status|attach`, and the `gsd-planning-wiki-sync` PostToolUse hook. Config key `planning.store` (`wiki` | `files`). New Fossil projects use `wiki`.
- **7c, tickets.** `gsd-core/templates/fossil-tickets/v1/` with migrations, `src/fossil-tickets.cts` (`gsd-tools tickets check|apply|migrate|new|set|list|queue`), the `/gsd:tickets` skill, `gsd-core/references/ticketing.md`, and the `tickets.*` config keys (`tickets.schema_version` is written by `apply` and `migrate`).
- **8, docs and release.** User docs, the localized READMEs, the migration guide [`docs/migration/git-to-fossil.md`](../migration/git-to-fossil.md), the glossary in `CONTEXT.md`, a breaking changeset, and the major version bump to 2.0.0.

### Known follow-ups

These are open after Phase 8. Each needs either an environment the port could not use (a Linux or macOS runner, or permission to run the installer) or a later refactor:
- The hook-registration golden must be regenerated on Linux.
- The install-tree fixtures were edited by hand. They need `npm run gen:install-tree` once installs are allowed.
- `pi/` package skills were not regenerated, because `gen-pi-package-skills` runs the installer.
- The bash-hook suites only skip on Windows. They need a Linux or macOS CI run.
- Most `src` modules still read `.planning/` through the mirror rather than through `PlanningStore`. The mirror keeps them correct, but moving them onto the store is still to do.
- JSON output keys such as `has_git` and `git_dirty` are kept for compatibility with existing consumers. Renaming them is a separate breaking change.
- `planning.pr_strict` is still in the config schema and defaults, with no reader. Remove it in a later cleanup.
- This ADR needs an issue number (see the note at the top). Then rename the file and regenerate the ADR index.

**Done when:**
- no `git` invocation remains in `src`, `hooks` or the prompts, apart from the documented import guidance;
- the end-to-end run (new-project → plan → execute with two parallel plans → complete-milestone) passes on a Fossil repo;
- `tickets check` reports no drift on a freshly applied repo.

## Alternatives considered

- **Dual git and Fossil backends.** Rejected by owner ruling. It doubles the test matrix, and nobody asked for it.
- **Sequential execution only (no isolation).** Rejected. Parallel checkouts were verified to work, including concurrent commits.
- **Assignee list built in TH1 from the user table.** Not possible, because TH1 `query` cannot read `user`.
- **Wiki as a mirror of `.planning/` files.** Rejected by owner ruling: the wiki is the source of truth.
