# Migrating a GSD project from git to Fossil

> **When:** you are upgrading to GSD 2.0 and your project is a git repository. From 2.0 on, GSD manages **Fossil projects only**. Git support is gone, and there is no dual backend. The design record is [ADR-XXXX](../adr/XXXX-fossil-vcs-port.md).

This guide moves one existing project across: its history, its planning docs, and its config. It also lists what behaves differently afterwards.

## Before you start

- Install **Fossil 2.29 or later** and put it on `PATH` (`fossil version`). The GSD installer refuses to install without it, because GSD relies on `fossil merge-base`, which arrived in 2.29.
- Finish or abandon any in-flight work. Merge or discard executor worktrees and phase branches, and make sure `git status` is clean. Work in progress is not carried across.
- Keep the git repository. The import reads it and never changes it, so you can retry as often as you like.

## 1. Import the history

From the root of the git repository:

```bash
git fast-export --all | fossil import --git ../myproject.fossil
```

This writes a new Fossil repository file next to the project, with every branch, tag and commit. Then open a checkout of it. You can open it in a fresh directory:

```bash
mkdir ../myproject-fossil && cd ../myproject-fossil
fossil open ../myproject.fossil
```

Or you can open it in place, over the existing files:

```bash
fossil open --keep ../myproject.fossil
```

`/gsd-new-project` gives the same hint when it finds a git repository and no Fossil checkout (`gsd-tools vcs init-project` reports `action: git_project` with that command line, and creates nothing).

Check the branch names afterwards with `fossil branch list`. GSD integrates into the repository's default branch: Fossil's `main-branch` setting, or `trunk` when that setting is unset. If your integration branch arrived under another name, either set `fossil settings main-branch <name>` or set `vcs.base_branch` (see [step 3](#3-config-git-becomes-vcs)).

### Ignore rules

Fossil does not read `.gitignore`. Carry the patterns you need into Fossil's `ignore-glob`. Use the versioned file `.fossil-settings/ignore-glob` if you want the rules to travel with the repository, or `fossil settings ignore-glob '<glob>,<glob>'` to keep them per repository and unversioned. GSD adds its own entries (`.planning` for the wiki mirror, and the `.gsd-checkout.json` marker) to the unversioned setting. When a versioned `.fossil-settings/ignore-glob` exists, it overrides that setting, and GSD then asks you to add its globs to the file instead.

## 2. Move the planning docs into the wiki

In GSD 2.0 the Fossil wiki is where planning docs live. `.planning/<path>.md` becomes the wiki page `GSD/<path>`, and `GSD/Index` is a generated table of contents. `.planning/` stays on disk only as a local mirror, which Fossil ignores. Upload the existing tree once, from the new checkout:

```bash
gsd-tools planning import
```

This writes every markdown planning file to its page, records each page's version in `.planning/.wiki-index.json`, sets `planning.store: "wiki"` in `.planning/config.json`, adds `.planning` to the repository's `ignore-glob`, and regenerates `GSD/Index`. A page that already exists with different content is reported under `conflicts` and left alone. Re-run with `--force` only when you mean to overwrite it.

The history import in step 1 carried `.planning/` across as versioned files, and `ignore-glob` does not untrack files that are already versioned. Stop tracking them and commit (the files stay on disk):

```bash
fossil forget .planning
fossil commit -m "Planning docs now live in the wiki" --no-warnings
```

Run `gsd-tools planning status` to confirm that the mirror and the wiki agree. Some files always stay local and are never uploaded: `config.json`, machine-local state (locks, sessions, claims, the active-workstream pointer), dot-files, and the caches under `graphs/`, `intel/`, `sessions/`, `locks/`, `cache/`, `tmp/`, `autopause/`, `checkouts/`, `worktrees/` and `metrics/`.

From here on:
- `gsd-tools planning pull` refreshes the mirror at session start and at the start of each workflow.
- The `gsd-planning-wiki-sync` hook pushes every Write or Edit under `.planning/` to its page.
- Gates run `gsd-tools planning push --check`.
- A push is refused (`stale_page`) when someone changed the page after your last pull. Pull, reconcile and push again.

**Prefer to keep planning docs as files?** Set `planning.store: "files"` and skip `planning import`. `.planning/` then stays an ordinary directory, versioned or not as you choose. See [Keep planning docs out of a shared repo](../how-to/keep-planning-docs-private.md).

## 3. Config: `git.*` becomes `vcs.*`

Nothing to do by hand. The first time GSD loads `.planning/config.json` (and any workstream config), it moves each `git.<key>` to `vcs.<key>`. A key already set under `vcs` wins. The affected keys are `branching_strategy`, `base_branch`, `protected_branches`, `allow_default_branch_commits`, `create_tag`, `commit_timeout_ms`, `repo_tagging`, `phase_branch_template`, `milestone_branch_template` and `quick_branch_template`. Update any scripts of your own that call `gsd-tools config-set git.<key>` or `config-get git.<key>`.

New keys:
- `planning.store` (`"wiki"` | `"files"`)
- `tickets.agent_assignee`, `tickets.extra_assignees`, `tickets.external_categories` and `tickets.auto_create`
- `tickets.schema_version`, which `tickets apply` and `tickets migrate` write

See the [Configuration reference](../CONFIGURATION.md).

## 4. Install the ticket schema

GSD tracks status and assignment in Fossil tickets under one versioned schema, so GSD work and work outside GSD are reported in one place. Run:

```text
/gsd-tickets apply
```

The skill runs `gsd-tools tickets check`, explains any drift, and applies the schema only after you confirm. Applying it:
- adds the `gsd_*` ticket columns and the standard status set;
- installs the `GSD:` reports, keeping your own reports whose titles do not start with `GSD:`;
- creates the `clanker` Fossil user, the agent's assignee. A ticket assigned to `clanker` is in the agent's work queue, which `/gsd-next` and `/gsd-progress` read.

The guidelines are in `gsd-core/references/ticketing.md`. GitHub issues are not imported. To carry open issues across, create them with `gsd-tools tickets new --title "…" --scope external --category bug` (or `/gsd-inbox` once they exist).

## 5. Re-install GSD

Re-run the installer for your runtime after upgrading. It checks the Fossil version and registers the new `gsd-planning-wiki-sync` hook. The hooks that used to probe git (path guard, workflow guard, statusline, resume) now read Fossil.

## What changed for you

| Area | Git (1.x) | Fossil (2.0) |
|---|---|---|
| Project detection | `.git` | a Fossil checkout (`.fslckout`, or `_FOSSIL_` on Windows) |
| Default branch | `main` / `master` / `origin/HEAD` | `main-branch` setting, else `trunk` |
| Per-task commits | stage, then `git commit` | `fossil commit -m … <files>` with an explicit file list. Fossil has no staging index. Agent commits are made as `clanker` |
| Parallel executors | git worktrees (the harness's `isolation="worktree"` on Claude Code and Cursor) | separate `fossil open` checkouts that GSD creates itself (`gsd-tools checkout create`), one `gsd/<phase>-<plan>` branch each, under `<parent>/.gsd-checkouts/<project>/`. Merges to trunk are serialized. `workflow.use_worktrees: false` still means sequential |
| VCS calls in prompts | raw `git …` | `gsd-tools vcs <op>` (for example `vcs status`, `vcs commit`, `vcs merge-base`) |
| Planning docs | files in `.planning/`, usually committed | Fossil wiki pages `GSD/…`, with `.planning/` as an ignored mirror |
| Untracking files | `git rm --cached` + `.gitignore` | `fossil forget` + `ignore-glob` |
| Milestone tags | `git tag -a` | `fossil tag add` (`vcs.create_tag`) |
| `/gsd-ship` | push a branch and open a GitHub PR | verify → commit the remaining files → optional review → merge the work branch into trunk → `fossil sync` → note on the phase ticket |
| `/gsd-inbox` | triage GitHub issues and PRs | triage Fossil tickets: unassigned, external and untriaged |
| pr-branch command | build a PR branch without `.planning/` commits | **retired**. Fossil has no pull requests, and with the wiki store planning docs never enter the checkout. `planning.pr_strict` has no effect |
| `/gsd-cleanup` | archive phase directories | also **closes** merged `gsd/*` executor branches. Fossil closes branches rather than deleting them, so their check-ins stay |
| `/gsd-undo` | `git revert` | `fossil merge --backout` of the phase or plan check-ins, into one new check-in |
| Status tracking | `STATE.md` / roadmap only | Fossil tickets own status and assignment (`plan-phase` → `Planned`, `execute-phase` → `In Progress` / `Review`, `verify-work` → `Verified` / `Closed`) |

Some JSON output fields keep their old names for compatibility, for example `has_git` and `git_dirty`. They now report on the Fossil checkout.

## Troubleshooting

- **`fossil: command not found`, or the installer refuses with a version error:** install Fossil 2.29 or later and make sure the shell that runs your agent sees it on `PATH`.
- **`planning push` reports `stale_page`:** someone edited the page after your last pull. Run `gsd-tools planning pull`, reconcile, and push again.
- **GSD says `.fossil-settings/ignore-glob is versioned…`:** add `.planning` and `.gsd-checkout.json` to that file and commit it.
- **Leftover git worktrees or `.claude/worktrees/` directories:** remove them with git before you retire the git repository. GSD 2.0 no longer looks at them.
- **A stale executor checkout after a crash:** `gsd-tools checkout list` shows it, and `/gsd-health` reports it. `gsd-tools checkout remove` never discards uncommitted work.
