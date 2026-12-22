Apply response_language to all user-facing prose — narration between tool calls, status updates, progress notes, and findings included; preserve code, paths, and identifiers.

<step name="worktree_base_check">
`USE_WORKTREES` and `ISOLATION` are also reset for the run when
`gsd_run checkout base-check --mode "$ISOLATION" --phase "$PHASE_NUMBER"` detects that the main
checkout's current check-in is not the tip of the phase's merge target (#683 — the default branch, or
the phase or milestone branch the branching strategy names; e.g. a main checkout on an unrelated
branch, or behind the target). Every executor checkout forks from the main checkout's current
check-in (`gsd_run checkout create` records it as the entry's base) and is merged back into that
target, so forking from anywhere else would carry unrelated check-ins into it. This runs for **any**
isolated run, on every host, in both isolation models (there is no `worktree.baseRef` setting any
more). The auto-degrade prints a
one-line warning to stderr and falls through to the sequential path, so executors never start on a
stale base. To restore parallel execution, update the main checkout to the merge target's tip
(`gsd_run vcs update <branch>`, e.g. `gsd_run vcs update trunk`), then re-run. A check
that cannot get an answer from fossil (timeout, busy repository lock) also degrades — a guard that
cannot verify must not answer "safe" (#3050). The executor's own `<worktree_branch_check>` (exit 42
on a base or branch mismatch) remains in place as the backstop; step 0.5 of
`gsd-core/references/execute-phase-wave-guard.md` carries the detail.
</step>
