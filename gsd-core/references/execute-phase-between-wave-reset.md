7b. **Pre-wave dependency check (waves 2+ only):**
    Before wave N+1, run `gsd_run query verify.key-links {phase_dir}/{plan}-PLAN.md` for each upcoming plan.
    If any PRIOR-wave artifact link fails, present:
    - `## Cross-Plan Wiring Gap` with plan/link/from/pattern rows
    - Options: investigate+fix before continue, or continue with cascade risk
    Skip key-links that reference files in the CURRENT (upcoming) wave.
    Exit status (#5170): `0` all verified; `1` a link failed (read the JSON); `66` the plan declares no
    key_links (nothing to check); `69` the plan is missing/unreadable (could not look — surface it, never
    treat the plan as wired).

7c. **Between-wave manifest reset and checkout base re-check (waves 2+ only — #1369):**

   **REQUIRED before each wave transition when `USE_WORKTREES != "false"` and
   `ISOLATION != "none"`** (either checkout mode; #2652 — keyed on the negotiated isolation model, not the
   runtime name).

   Wave N's `WAVE_CHECKOUT_MANIFEST` was consumed by `checkout cleanup-wave` in step 5.5. It must be
   unset so wave N+1's step 3 creates a fresh manifest for the new wave's checkouts. Without this,
   the wave N+1 manifest guard (step 5.5, #3384) blocks on the stale/empty consumed file.

   After wave N merges and tracking commits, the main checkout has advanced. `checkout create` forks
   each new executor checkout from the main checkout's current check-in, so wave N+1 cannot start
   from a stale base; the base re-check below still degrades the remaining waves when the main
   checkout is no longer at the tip it should fork from (#1369), avoiding the base-mismatch FATAL in
   executor agents (symptom: `check-in is <old>, expected <new>`).

   ```bash
   # Unset per-wave manifest so wave N+1 creates a fresh one (#3384, #1369).
   unset WAVE_CHECKOUT_MANIFEST

   # Between-wave base re-check (#1369, #3659, #4588), against the phase's merge target.
   if [ "$ISOLATION" != "none" ] && [ "$USE_WORKTREES" != "false" ]; then
     _BETWEEN_DEGRADE=$(gsd_run checkout base-check --mode "$ISOLATION" --phase "$PHASE_NUMBER" --pick shouldDegrade 2>/dev/null || echo "false")
     if [ "$_BETWEEN_DEGRADE" = "true" ]; then
       _DEGRADE_MSG=$(gsd_run checkout base-check --mode "$ISOLATION" --phase "$PHASE_NUMBER" --pick message 2>/dev/null || true)
       [ -n "$_DEGRADE_MSG" ] && printf '%s\n' "$_DEGRADE_MSG" >&2
       printf 'Degrading to sequential mode for remaining waves: the main checkout moved past the checkout fork base after wave %s merge (#1369).\n' "${N}" >&2
       # Both must move together (#2652): dispatch keys on ISOLATION.
       USE_WORKTREES=false
       ISOLATION=none
     fi
   fi
   ```
