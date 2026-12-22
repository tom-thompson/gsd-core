0.5. **Inter-wave checkout base re-check (wave N+1 guard — #1369):**

   Every executor checkout forks from the main checkout's current check-in (`gsd_run checkout create
   --base "$EXPECTED_BASE"`, with `EXPECTED_BASE` re-captured before each wave's dispatch), and
   `gsd_run checkout cleanup-wave --phase` merges each wave back into the phase's merge target (the
   default branch, or the phase or milestone branch the branching strategy names) in the main
   checkout. Wave N+1 therefore forks from the merged result of wave N — unless the main checkout is
   not on the merge target's tip (it sits on another branch, or behind it), in which case
   executor branches would carry unrelated check-ins into the merge target, or the
   `worktree_branch_check` guard inside each executor would halt with a base-mismatch fatal.

   **Run this check at the start of every wave when `USE_WORKTREES != "false"` and
   `ISOLATION` is not `none`** (#2652 — a property of the isolation model, not of the runtime
   name), including Wave 1 (where it mirrors the initialize-step check). `--phase` makes the
   check compare against the phase's merge target (the phase or milestone branch when the
   branching strategy sets one):

   ```bash
   if [ "$ISOLATION" != "none" ] && [ "${USE_WORKTREES:-true}" != "false" ]; then
     _WAVE_DEGRADE=$(gsd_run checkout base-check --mode "$ISOLATION" --phase "$PHASE_NUMBER" --pick shouldDegrade 2>/dev/null || true)
     if [ "$_WAVE_DEGRADE" != "false" ]; then
       _WAVE_DEGRADE_MSG=$(gsd_run checkout base-check --mode "$ISOLATION" --phase "$PHASE_NUMBER" --pick message 2>/dev/null || true)
       [ -n "$_WAVE_DEGRADE_MSG" ] && printf '%s\n' "$_WAVE_DEGRADE_MSG" >&2
       echo "⚠ [#1369] Main checkout is not on the default-branch tip (or fossil could not tell). Degrading to sequential mode for remaining waves to avoid base-mismatch halts." >&2
       # Both must move together (#2652): dispatch keys on ISOLATION.
       USE_WORKTREES=false
       ISOLATION=none
     fi
   fi
   ```

   If `shouldDegrade` is anything but `false` (an unanswered check degrades too, #3050), override
   `USE_WORKTREES=false` and `ISOLATION=none` for the **remaining waves of this run** — all plans in
   this wave and every later wave execute sequentially on the main checkout. The degrade is not
   reversed within the run: the guard condition above is false once the override is set, so later
   waves skip this check and do not re-enable checkout isolation, even if the main checkout later
   returns to the default-branch tip. This is the same scope step 7c states ("sequential mode for
   remaining waves").

   To restore parallel checkouts in a later run, merge the work into the default branch and run
   `gsd_run vcs update trunk` in the main checkout. No setting changes the fork point (the old
   `worktree.baseRef` is gone): GSD always forks from the main checkout's current check-in. The
   exit-42 guard in each executor remains the backstop. See #683.
