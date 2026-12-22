<overview>
Fossil version-control integration for the GSD framework (the file keeps its historical name). GSD manages Fossil projects only: there is no staging index, so every commit names its files explicitly.
</overview>

<core_principle>

**Commit outcomes, not process.**

The Fossil timeline should read like a changelog of what shipped, not a diary of planning activity.
</core_principle>

<commit_points>

| Event                   | Commit? | Why                                              |
| ----------------------- | ------- | ------------------------------------------------ |
| BRIEF + ROADMAP created | YES     | Project initialization                           |
| PLAN.md created         | NO      | Intermediate - commit with plan completion       |
| RESEARCH.md created     | NO      | Intermediate                                     |
| DISCOVERY.md created    | NO      | Intermediate                                     |
| **Task completed**      | YES     | Atomic unit of work (1 commit per task)         |
| **Plan completed**      | YES     | Metadata commit (SUMMARY + STATE + ROADMAP)     |
| Handoff created         | YES     | WIP state preserved                              |

</commit_points>

<vcs_check>

```bash
gsd_run vcs root --raw >/dev/null 2>&1 && echo "FOSSIL_CHECKOUT" || echo "NO_CHECKOUT"
```

If NO_CHECKOUT: create the repository beside the project directory and open it here (`fossil init ../<name>.fossil && fossil open --force ../<name>.fossil`; `/gsd:new-project` § Fossil init also covers importing an existing git project with `fossil import --git`). GSD projects always get their own repository.
</vcs_check>

<commit_formats>

<format name="initialization">
## Project Initialization (brief + roadmap together)

```
docs: initialize [project-name] ([N] phases)

[One-liner from PROJECT.md]

Phases:
1. [phase-name]: [goal]
2. [phase-name]: [goal]
3. [phase-name]: [goal]
```

What to commit:

```bash
gsd_run query commit "docs: initialize [project-name] ([N] phases)" --files .planning/
```

</format>

<format name="task-completion">
## Task Completion (During Plan Execution)

Each task gets its own commit immediately after completion.

> **Parallel agents:** When running as a parallel executor (spawned by execute-phase),
> commit normally with `gsd_run vcs commit` from your checkout — let the before-commit hooks
> run; never bypass them by default (#2924). Hooks should fire on the introducing commit; silent
> bypass violates project CLAUDE.md guidance. If a project explicitly opts out with
> `workflow.worktree_skip_hooks=true` (read it with `gsd_run query config-get workflow.worktree_skip_hooks --raw --default false`),
> pass `--no-verify` to `gsd_run vcs commit` and `gsd_run vcs commit-merge`; otherwise hooks run normally.

```
{type}({phase}-{plan}): {task-name}

- [Key change 1]
- [Key change 2]
- [Key change 3]
```

**Commit types:**
- `feat` - New feature/functionality
- `fix` - Bug fix
- `test` - Test-only (TDD RED phase)
- `refactor` - Code cleanup (TDD REFACTOR phase)
- `perf` - Performance improvement
- `chore` - Dependencies, config, tooling

**Examples:**

```bash
# Standard task (--add-new puts new files under version control first)
gsd_run vcs commit --files src/api/auth.ts,src/types/user.ts --add-new --user clanker --message "feat(08-02): create user registration endpoint

- POST /auth/register validates email and password
- Checks for duplicate users
- Returns JWT token on success
"

# TDD task - RED phase
gsd_run vcs commit --files src/__tests__/jwt.test.ts --add-new --user clanker --message "test(07-02): add failing test for JWT generation

- Tests token contains user ID claim
- Tests token expires in 1 hour
- Tests signature verification
"

# TDD task - GREEN phase
gsd_run vcs commit --files src/utils/jwt.ts --user clanker --message "feat(07-02): implement JWT generation

- Uses jose library for signing
- Includes user ID and expiry claims
- Signs with HS256 algorithm
"
```

</format>

<format name="plan-completion">
## Plan Completion (After All Tasks Done)

After all tasks committed, one final metadata commit captures plan completion.

```
docs({phase}-{plan}): complete [plan-name] plan

Tasks completed: [N]/[N]
- [Task 1 name]
- [Task 2 name]
- [Task 3 name]

SUMMARY: .planning/phases/XX-name/{phase}-{plan}-SUMMARY.md
```

What to commit:

```bash
PLANNING_ROOT=$(gsd_run query planning.inspect ${GSD_WS:+--ws=${GSD_WS##* }} --pick generated_from.planning_root)
: "${PLANNING_ROOT:?}"
gsd_run query commit "docs({phase}-{plan}): complete [plan-name] plan" --files "${PLANNING_ROOT}/phases/XX-name/{phase}-{plan}-PLAN.md" "${PLANNING_ROOT}/phases/XX-name/{phase}-{plan}-SUMMARY.md" "${PLANNING_ROOT}/STATE.md" "${PLANNING_ROOT}/ROADMAP.md"
```

**Note:** Code files NOT included - already committed per-task.

</format>

<format name="handoff">
## Handoff (Pause)

```
docs(pause): [phase-name] paused at task [X]/[Y]

Current: [task name]
[If blocked:] Blocked: [reason]
```

What to commit:

```bash
gsd_run query commit "docs(pause): [phase-name] paused at task [X]/[Y]" --files .planning/
```

</format>
</commit_formats>

<example_log>

**Old approach (per-plan commits):**
```
a7f2d1 feat(checkout): Stripe payments with webhook verification
3e9c4b feat(products): catalog with search, filters, and pagination
8a1b2c feat(auth): JWT with refresh rotation using jose
5c3d7e feat(foundation): Next.js 15 + Prisma + Tailwind scaffold
2f4a8d docs: initialize ecommerce-app (5 phases)
```

**New approach (per-task commits):**
```
# Phase 04 - Checkout
1a2b3c docs(04-01): complete checkout flow plan
4d5e6f feat(04-01): add webhook signature verification
7g8h9i feat(04-01): implement payment session creation
0j1k2l feat(04-01): create checkout page component

# Phase 03 - Products
3m4n5o docs(03-02): complete product listing plan
6p7q8r feat(03-02): add pagination controls
9s0t1u feat(03-02): implement search and filters
2v3w4x feat(03-01): create product catalog schema

# Phase 02 - Auth
5y6z7a docs(02-02): complete token refresh plan
8b9c0d feat(02-02): implement refresh token rotation
1e2f3g test(02-02): add failing test for token refresh
4h5i6j docs(02-01): complete JWT setup plan
7k8l9m feat(02-01): add JWT generation and validation
0n1o2p chore(02-01): install jose library

# Phase 01 - Foundation
3q4r5s docs(01-01): complete scaffold plan
6t7u8v feat(01-01): configure Tailwind and globals
9w0x1y feat(01-01): set up Prisma with database
2z3a4b feat(01-01): create Next.js 15 project

# Initialization
5c6d7e docs: initialize ecommerce-app (5 phases)
```

Each plan produces 2-4 check-ins (tasks + metadata). Clear, granular, bisectable.

</example_log>

<anti_patterns>

**Still don't commit (intermediate artifacts):**
- PLAN.md creation (commit with plan completion)
- RESEARCH.md (intermediate)
- DISCOVERY.md (intermediate)
- Minor planning tweaks
- "Fixed typo in roadmap"

**Do commit (outcomes):**
- Each task completion (feat/fix/test/refactor)
- Plan completion metadata (docs)
- Project initialization (docs)

**Key principle:** Commit working code and shipped outcomes, not planning process.

</anti_patterns>

<commit_strategy_rationale>

## Why Per-Task Commits?

**Context engineering for AI:**
- Fossil history becomes primary context source for future Claude sessions
- `gsd_run vcs log --limit 200 --raw | grep -F "({phase}-{plan})"` shows all work for a plan
- `fossil diff --checkin <hash>` shows exact changes per task
- Less reliance on parsing SUMMARY.md = more context for actual work

**Failure recovery:**
- Task 1 committed ✅, Task 2 failed ❌
- Claude in next session: sees task 1 complete, can retry task 2
- Task 1's commit is the known-good point to resume from

**Debugging:**
- `fossil bisect` finds exact failing task, not just failing plan
- `fossil blame` traces line to specific task context
- Each check-in is independently revertable (`fossil merge --backout`, as `/gsd:undo` does)

**Observability:**
- Solo developer + Claude workflow benefits from granular attribution
- Atomic check-ins are version-control best practice
- "Commit noise" irrelevant when consumer is Claude, not humans

</commit_strategy_rationale>

<sub_repos_support>

## Multi-Repo Workspace Support (sub_repos)

For workspaces with separate Fossil repos (e.g., `backend/`, `frontend/`, `shared/`), GSD routes commits to each repo independently.

### Configuration

In `.planning/config.json`, list sub-repo directories under `planning.sub_repos`:

```json
{
  "planning": {
    "commit_docs": false,
    "sub_repos": ["backend", "frontend", "shared"]
  }
}
```

Set `commit_docs: false` so planning docs stay local and are not committed to any sub-repo.

### How It Works

1. **Auto-detection:** During `/gsd:new-project`, directories that are the root of their own Fossil checkout (`.fslckout` / `_FOSSIL_`) are detected and offered for selection as sub-repos. On subsequent runs, `loadConfig` auto-syncs the `sub_repos` list with the filesystem — adding newly created repos and removing deleted ones. This means `config.json` may be rewritten automatically when repos change on disk.
2. **File grouping:** Code files are grouped by their sub-repo prefix (e.g., `backend/src/api/users.ts` belongs to the `backend/` repo).
3. **Independent commits:** Each sub-repo receives its own atomic commit via `gsd_run commit-to-subrepo`. File paths are made relative to the sub-repo root before committing.
4. **Planning stays local:** The `.planning/` directory is not committed; it acts as cross-repo coordination.

### Commit Routing

Instead of the standard `commit` command, use `commit-to-subrepo` when `sub_repos` is configured:

```bash
gsd_run query commit-to-subrepo "feat(02-01): add user API" \
  --files backend/src/api/users.ts backend/src/types/user.ts frontend/src/components/UserForm.tsx
```

This commits `src/api/users.ts` and `src/types/user.ts` in the `backend/` repo, and `src/components/UserForm.tsx` in the `frontend/` repo, each independently with the same message.

Files that don't match any configured sub-repo are reported as unmatched.

### Milestone Tagging Across Sub-Repos

A GSD milestone version names planned work in `.planning/`; it is not any repository's release version. With `vcs.repo_tagging: "per_repo"` and a non-empty `sub_repos`, `/gsd:complete-milestone` records one release map entry per repository (status, release, reference, environment, tag choice) instead of creating one `v[X.Y]` tag in the current directory:

1. `gsd_run query milestone release-tags --map <tags.json> --dry-run` checks every requested tag (repository listed in `sub_repos`, ref resolves, tag name valid, no tag at a different check-in) before anything is written.
2. After one consolidated confirmation, `gsd_run query milestone release-tags --map <tags.json>` creates the tags, each with the target repository as its working directory. Re-running the same map is idempotent (`already_tagged`).
3. `milestone complete <version> --release-map <file>` archives the map by recorded value.
4. Nothing is pushed by default. Each repository's push has its own confirmation naming the repository and its remote (a Fossil push sends every unsynced artifact, not one tag).

With `vcs.create_tag: false` the map is still recorded and no tag is created. See [How to tag a multi-repository milestone](../../docs/how-to/tag-a-multi-repo-milestone.md).

</sub_repos_support>
