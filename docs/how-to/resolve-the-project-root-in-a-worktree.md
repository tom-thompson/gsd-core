# How to resolve the project root in an executor checkout

**Goal:** Find out which checkout GSD acts in from an executor checkout (a second `fossil open` of the same repository), read how it decided, and fix a `commit` that is refused with `outside_worktree` or `not_checkout`.

**Prerequisites:** `gsd-tools` is installed and you are in the directory you ran the command from.

---

## See which checkout GSD acts in

Print the resolved context:

```bash
gsd-tools query project-context
```

Read these fields first:

- `worktreeRoot` is the checkout your shell is in.
- `projectRoot` is the directory that owns `.planning/`.
- `repoRoot` is the main checkout; `isLinkedWorktree` is `true` when it differs from `worktreeRoot`.

Fossil records no "main" checkout among the checkouts of one repository file, so GSD records it: each executor checkout that `gsd-tools checkout create` makes holds a `.gsd-checkout.json` marker at its root whose `main` field names the main checkout. `repoRoot` is that `main` while it is still a live checkout. A plain second `fossil open` with no marker is its own main checkout, so there `repoRoot` equals `worktreeRoot`. GSD reads the checkout database (`.fslckout`, or `_FOSSIL_` on Windows) and the marker from the filesystem, and asks `fossil info` only when the filesystem cannot answer.

For the checkout root alone, add `--raw`.

## Read the provenance

`provenance.source` says which rule found `projectRoot`:

| `source` | Meaning |
|----------|---------|
| `explicit` | You passed `--project-dir` |
| `ancestor` | A `.planning` was found in the start directory or a parent |
| `workspace` | The enclosing `planning.sub_repos` workspace owns it |
| `main-checkout` | The executor checkout has no `.planning`, so the main checkout's is used |
| `none` | No `.planning` found; `projectRoot` is the start directory |

`provenance.reason` says what the checkout lookup found. `ok` is normal. `fossil_timed_out`, `fossil_unavailable` and `fossil_error` set `degraded: true` and add a `warnings` entry; GSD falls back to the start directory and does not refuse commits on a degraded context. `not_checkout` means no Fossil checkout encloses the directory.

## Fix an `outside_worktree` refusal

`gsd-tools commit` (and `uat complete-session`, which commits through the same code) writes only inside the checkout it runs in. It exits non-zero with `committed: false` and `reason: "outside_worktree"` when the working directory, a `--files` path, or the planning project it would write to is outside that checkout. The message names the offending path.

This happens when the executor checkout has no `.planning/` of its own and `source` is `main-checkout`, or when the checkout lives inside a `planning.sub_repos` workspace whose `.planning/` is outside the checkout.

1. Run `gsd-tools query project-context` and note `projectRoot`.
2. Re-run the commit against the checkout that owns the path:

```bash
gsd-tools commit "docs: update state" --files .planning/STATE.md --project-dir <main checkout>
```

Pass the main checkout (or the workspace's own repository) to `--project-dir` so the commit lands in that checkout, not the executor checkout.

## Fix a `not_checkout` refusal

The refusal (`commit refused: <dir> is not inside a Fossil checkout`) means no `.fslckout` / `_FOSSIL_` checkout database encloses the directory. Run the commit from inside a checkout, or pass `--project-dir` pointing at one. A git repository does not count; migrate it first (see [Migrating from git to Fossil](../migration/git-to-fossil.md)). Confirm with `gsd-tools query project-context`: `provenance.reason` stays `not_checkout` until the directory is inside a checkout.

## Fix a `no-raw-root-resolution` lint error

The rule `local/no-raw-root-resolution` reports a call to a retired root resolver, or an argv array holding the retired git spelling (`rev-parse` with `--show-toplevel` or `--git-common-dir`), anywhere in `src/`, `bin/`, `gsd-core/bin/` and `hooks/` except `src/project-context.cts`. Replace it with the seam:

1. For the root of the process itself, take it from the context: `ctx.worktreeRoot` for the checkout, `ctx.repoRoot` for the main checkout, `ctx.projectRoot` for the directory holding `.planning`. A verb receives `ctx` from the dispatcher; other code calls `resolveProjectContext(startDir)`.
2. For the checkout that owns a different path, call `checkoutLayout(dir)` (checkout root and main checkout) or `findCheckoutRoot(dir)` (root only) from `src/vcs.cts`. Both read the checkout database and the `.gsd-checkout.json` marker without starting a process.
3. In a hook, require the compiled module (`gsd-core/bin/lib/vcs.cjs`) after `ensureRuntimeBuild()`, as `hooks/gsd-worktree-path-guard.js` does, and keep the hook failing open when the require is unavailable.
4. In a workflow, ask the seam: `gsd_run query project-context --raw` or `gsd_run vcs root --raw` for the checkout root. Do not parse `fossil info`'s `local-root:` line yourself, and do not bring back `git rev-parse`. The check `node scripts/lint-workflow-root-resolution.cjs` reports each remaining line; the runtime-launcher assignments are exempt because they run before `gsd_run` exists.

Run `npx eslint <file>` to confirm. Do not build the argv at run time to avoid the rule: `tests/worktree-subdir-controls.test.cjs` runs every verb from a linked-checkout subdirectory and fails when one reaches the main checkout.

## See also

- [`gsd-tools query project-context` reference](../COMMANDS.md#gsd-tools-query-project-context)
- [ADR-4908](../adr/4908-project-context.md)
- [Multi-Repo Workspace Support](../FEATURES.md#47-multi-repo-workspace-support)
