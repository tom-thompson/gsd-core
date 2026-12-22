# How to fix the checkout base-drift warning and the base-mismatch (exit 42) halt

**Goal:** Understand why `/gsd-execute-phase` or `/gsd-quick` runs sequentially with a `⚠ Checkout base drift` warning, or halts an executor with `FATAL: executor checkout base mismatch` / exit 42, and choose the right fix to restore parallel execution.

**Prerequisites:** GSD Core is installed and you have an active project in a Fossil checkout. You have run `/gsd-execute-phase` or `/gsd-quick` and either seen the one-line `⚠ Checkout base drift` warning or an exit-42 halt.

> This page used to describe git worktrees, `origin/HEAD` and `worktree.baseRef`. GSD now isolates parallel executors in separate Fossil checkouts that it creates itself, so those causes and fixes are gone. See [Migrating from git to Fossil](../migration/git-to-fossil.md).

---

## What you will see

Every executor checkout is forked from the main checkout's current check-in (`gsd-tools checkout create` records it as the entry's base) and is merged back into the phase's merge target: the default branch (`trunk`), or the phase or milestone branch that `vcs.branching_strategy` names. Before a wave is dispatched, `gsd-tools checkout base-check` compares the two. When the main checkout is not at the merge target's tip (for example, it is behind `trunk`, or it sits on an unrelated branch), you may see one of two messages:

**Automatic-degrade warning (phase or quick task still completes):**

```
⚠ Checkout base drift: the main checkout (abc1234567) is 3 check-in(s) behind trunk (def6789012).
Executor checkouts would fork from a stale base. Running this phase sequentially on the main
checkout. Run `fossil update trunk` to restore parallel checkouts.
```

or, when the main checkout is on another branch:

```
⚠ Checkout base drift: the main checkout (abc1234567) has diverged from trunk (def6789012).
Executor branches are merged back into trunk, so forking them here would carry unrelated
check-ins into it. Running this phase sequentially on the main checkout. Merge this work into
trunk and `fossil update trunk` to restore parallel checkouts.
```

The phase or quick task runs to completion sequentially; nothing is blocked. This is the runtime mitigation (`/gsd-execute-phase`: #683/#1369; `/gsd-quick`: #1941; `execute-plan`: #2649).

**Exit-42 halt (the executor's own backstop):**

```
FATAL: executor checkout base mismatch — current check-in is … (parent …), expected ….
```

The executor that hit the check halts before it commits anything. The orchestrator marks that plan blocked, keeps its checkout for inspection and merges nothing from it.

---

## Why this happens

Executor branches (`gsd/<phase>-<plan>`) are merged back into the merge target under the planning lock. If the checkouts forked from anywhere other than that target's tip, the merge would carry unrelated check-ins into it, or the executors would work without check-ins the target already has. The base check refuses to dispatch in parallel in that case. A check that cannot get an answer from `fossil` (a timeout or a busy repository lock) also degrades: a guard that cannot verify must not answer "safe" (#3050).

The exit-42 halt is a separate, later check. Each executor runs the `<worktree_branch_check>` block from `gsd-core/references/worktree-branch-check.md` as its first action. It asserts that it is inside its `.gsd-checkout.json`-marked checkout, on its `gsd/<plan>` branch, forked from the expected base. On any mismatch it prints `FATAL:` and exits 42 rather than moving the checkout itself. This is the guard working as designed: it prevents silent data loss or edits in the wrong tree.

---

## Option 1 — Do nothing (you are already unblocked)

If you saw the `⚠ Checkout base drift` warning rather than an exit-42 halt, GSD has already degraded to sequential execution on the main checkout for this run. The phase will complete. No action is required.

Use this option when:

- You are off the merge target temporarily
- You do not care about parallel execution for this phase
- You will merge back into the default branch soon

---

## Option 2 — Update the main checkout to the merge target's tip (restores parallel execution)

Put the main checkout on the tip of the branch the wave merges into, then re-run the command:

```bash
gsd-tools vcs update trunk     # or the phase/milestone branch your branching strategy uses
```

If the main checkout holds work on another branch, merge that work into the target first (or name the target explicitly; see below). `fossil update <branch>` does the same as `gsd-tools vcs update <branch>`.

To see the verdict GSD will reach, run the check yourself from the project root:

```bash
gsd-tools checkout base-check --mode orchestrator-worktree --phase <N>
```

The output is JSON. Both `--mode harness-worktree` and `--mode orchestrator-worktree` are checked alike, because GSD creates every Fossil checkout itself. Expect `shouldDegrade: false` with `reason: "head-matches-trunk"` once the main checkout is at the target's tip. The other reasons are:

| `reason` | Meaning |
|---|---|
| `head-behind-trunk` | The main checkout is an ancestor of the target's tip; `behind` counts the missing check-ins. |
| `head-off-trunk` | The main checkout is ahead of, and not on, the target. |
| `head-diverged-from-trunk` | The main checkout and the target have diverged. |
| `head-unresolvable` / `trunk-unresolvable` | `fossil` did not answer; retry, and check for a busy repository lock. |
| `target-unresolvable` | GSD cannot tell which branch the wave merges into. Check `vcs.branching_strategy` and the branch templates. |
| `no-head` | The directory is not inside a Fossil checkout. |

`trunkRef` in the output names the branch the check compared against, and `targetSource` says where that name came from (`default-branch`, `phase-branch`, `milestone-branch`, `current-branch` or `override`). Pass `--into <branch>` to name the merge target explicitly. Pass `--checkout <dir>` instead to get a drift report for an existing executor checkout: how many check-ins the target gained since it forked.

`worktree.baseRef` no longer steers anything. The installer may still write `worktree.baseRef: "head"` into `.claude/settings.local.json` for a local Claude Code install; the base check ignores it, and setting or removing it changes nothing.

Use this option when:

- You want parallel phase execution (faster, lower context-window pressure)
- The main checkout drifted behind the target, or was left on another branch

---

## Option 3 — Fallback: disable executor checkouts entirely

If parallel checkouts are causing persistent problems beyond the base drift, disable them permanently for this project:

Add or edit `.planning/config.json`:

```json
{
  "workflow": {
    "use_worktrees": false
  }
}
```

All executor agents will then run sequentially on the main checkout for every phase, and GSD creates no executor checkouts. This is equivalent to what the automatic degrade does, but permanent.

Use this option when:

- Parallel checkouts are consistently problematic in your environment
- You prefer sequential execution for auditability or tooling reasons

See also: [`workflow.use_worktrees`](../CONFIGURATION.md#workflow-toggles) in the configuration reference.

---

## The exit-42 backstop

The `worktree_branch_check` guard (exit 42) remains active in every isolated dispatch as a safety backstop, whether or not the base check degraded. It fires only when an executor is not inside its marked checkout, is on the wrong branch (or a protected one such as `trunk`), or its checkout did not fork from the expected base — a condition that should not arise, because GSD creates each checkout from that base itself. When it fires, the halted executor's plan is blocked, its checkout is kept, and nothing from it is merged. The orchestrator owns recovery (for example, `gsd-tools checkout remove` then `gsd-tools checkout create --base <id>`); the executor never moves its own checkout. If you keep seeing exit 42, run `/gsd-forensics` to investigate, and run `gsd-tools checkout list` to see the checkouts GSD recorded.

---

## Summary

| Situation | Recommended action |
|-----------|-------------------|
| Saw the warning, phase completed | Nothing — degrade handled it automatically |
| Want parallel execution back | `gsd-tools vcs update <target>` in the main checkout (Option 2) |
| Parallel checkouts consistently problematic | Set `workflow.use_worktrees: false` (Option 3) |
| Still seeing exit 42 | Run `/gsd-forensics "exit 42"` |

---

## Related

- [Recover and troubleshoot](recover-and-troubleshoot.md)
- [Debug a failed execution](debug-a-failed-execution.md)
- [Configuration reference — workflow toggles](../CONFIGURATION.md#workflow-toggles)
- [CLI Tools reference — checkout commands](../CLI-TOOLS.md)
- [Migrating from git to Fossil](../migration/git-to-fossil.md)
- [docs index](../README.md)
