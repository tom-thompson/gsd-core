**Step 6: Checkout create + executor dispatch**

This is the batch's MUTATING wave — checkout create/executor dispatch/merge
are the operations `isolation == "none"` caps to concurrency 1 (row 6),
unlike planning/research above.

**No fork-base auto-degrade (row 38, #1941):** GSD creates every item's checkout
itself from `$EXPECTED_BASE` (`checkout create --base`), so no checkout can start
from a stale base. Re-persist the final isolation mode for the guard hooks:
```bash
_GSD_SHIM_NAME="gsd-tools.cjs"; _GSD_RUNTIME_ROOT="${RUNTIME_DIR:-$(_r="$(fossil info 2>/dev/null | LC_ALL=C sed -n 's/^local-root: *//p')"; if [ -n "$_r" ]; then printf '%s' "${_r%/}"; else pwd; fi)}"; GSD_TOOLS="${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}"; _gsd_at() { for _p; do if [ -f "$_p" ]; then GSD_TOOLS="$_p"; return 0; fi; done; return 1; }; _gsd_main() { _G="$(LC_ALL=C sed -n 's/^ *"main": *"\(.*\)",\{0,1\}$/\1/p' "$_GSD_RUNTIME_ROOT/.gsd-checkout.json" 2>/dev/null | LC_ALL=C sed 's:\\\\:/:g')"; [ -n "$_G" ] || return 1; for _h in "" /.claude /.codex; do _gsd_at "$_G$_h/gsd-core/bin/$_GSD_SHIM_NAME" && return 0; done; return 1; }; _gsd_id_ok() { case "$("$1" runtime-identity --raw 2>/dev/null || true)" in '{"packageName":"@opengsd/gsd-core"'*'}') return 0;; *) return 1;; esac; }; _gsd_homes() { set -- "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" "${ANTIGRAVITY_CONFIG_DIR:-$HOME/.gemini/antigravity}" "$HOME/.gemini/antigravity-ide" "$HOME/.gemini/antigravity-cli" "${AUGMENT_CONFIG_DIR:-$HOME/.augment}" "${CLINE_CONFIG_DIR:-$HOME/.cline}" "${CODEBUDDY_CONFIG_DIR:-$HOME/.codebuddy}" "${CODEX_HOME:-$HOME/.codex}" "${COPILOT_CONFIG_DIR:-${COPILOT_HOME:-$HOME/.copilot}}" "${CURSOR_CONFIG_DIR:-$HOME/.cursor}" "${HERMES_HOME:-$HOME/.hermes}" "${KILO_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/kilo}" "${KIMI_CONFIG_DIR:-$HOME/.config/agents}" "$HOME/.agents" "${KIMI_CODE_HOME:-$HOME/.kimi-code}" "${OPENCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/opencode}" "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}" "${QWEN_CONFIG_DIR:-$HOME/.qwen}" "${TRAE_CONFIG_DIR:-$HOME/.trae}" "${WINDSURF_CONFIG_DIR:-$HOME/.codeium/windsurf}" "${ZCODE_CONFIG_DIR:-$HOME/.zcode}" "${GROK_AGENTS_HOME:-$HOME/.agents}"; for _h; do _gsd_at "$_h/gsd-core/bin/${_GSD_SHIM_NAME}" && return 0; done; return 1; }; if _gsd_at "${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.claude/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.codex/gsd-core/bin/${_GSD_SHIM_NAME}" || _gsd_main; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif _gsd_homes; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif unset -f gsd_run; _G="$(command -v gsd_run)"; [ -n "$_G" ] && _gsd_id_ok "$_G"; then GSD_TOOLS="$_G"; gsd_run() { "$GSD_TOOLS" "$@"; }; else echo "ERROR: gsd-tools.cjs not found at $GSD_TOOLS and no identity-proving gsd_run is on PATH. Run: npx -y @opengsd/gsd-core@latest --claude --local" >&2; exit 1; fi; GSD_IDENTITY_STATUS=unverified; _gsd_id_ok gsd_run && GSD_IDENTITY_STATUS=ok; export GSD_IDENTITY_STATUS; [ "$GSD_IDENTITY_STATUS" = ok ] || echo "WARNING: \"$GSD_TOOLS\" did not prove it is @opengsd/gsd-core - it is either a different package or an @opengsd/gsd-core older than the runtime-identity verb. See docs/how-to/diagnose-a-foreign-gsd-tools.md" >&2; if [ -n "${CLAUDE_ENV_FILE:-}" ] && [ -n "${GSD_TOOLS:-}" ]; then printf "export PATH='%s':\"\$PATH\"\n" "${GSD_TOOLS%/*}" >> "$CLAUDE_ENV_FILE" 2>/dev/null || true; fi
EXPECTED_BASE=$(gsd_run vcs head --raw)
if [ "$ISOLATION" != "none" ] && [ -z "${QUICK_BATCH_CHECKOUT_MANIFEST:-}" ]; then
  M=$(mktemp "${TMPDIR:-/tmp}/gsd-quick-batch-checkout-XXXXXX") && mv "$M" "$M.json" && QUICK_BATCH_CHECKOUT_MANIFEST="$M.json" || exit 1  # XXXXXX must be path-final on BSD/macOS (#1520)
  ORCH_ROOT=$(gsd_run query project-context --raw)
  ORCH_ROOT="$ORCH_ROOT" MANIFEST="$QUICK_BATCH_CHECKOUT_MANIFEST" node -e 'const fs=require("fs");fs.writeFileSync(process.env.MANIFEST,JSON.stringify({orchestrator_root:process.env.ORCH_ROOT||null,checkouts:[]})+"\n")'
  export QUICK_BATCH_CHECKOUT_MANIFEST
fi
gsd_run query dispatch-isolation --raw --force-isolation "$ISOLATION" ${_RENEW_HELD:+--renew-held} ${_RENEW_HELD:+"$_RENEW_HELD"} >/dev/null 2>&1 || true
```

**Effective concurrency for this MUTATING wave** (`mutating` forces
`isolation == none` to 1 regardless of `--jobs`/capacity — row 6):
```bash
QB_EXEC_CONC_JSON=$(gsd_run quick-batch effective-concurrency --jobs "$JOBS" --task-count "$ITEM_COUNT" --capacity "$CAPACITY" --isolation "$ISOLATION" --mutating --raw)
EXEC_CONCURRENCY=$(printf '%s' "$QB_EXEC_CONC_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write(String(j.concurrency))}catch{process.stdout.write("1")}})')
```

**Dispatch rounds.** Repeat until no item is eligible-and-not-yet-dispatched
(bounded by `$ITEM_COUNT` rounds):

1. Re-derive eligibility (also reconciles crash-window/blocked-propagation —
   safe to call repeatedly, idempotent when nothing changed):
   ```bash
   QB_ELIG_JSON=$(gsd_run quick-batch resume --batch "$BATCH_ID" --raw)
   ```
   Parse `eligible` (quick ids ready to execute — every dependency already
   `complete`) and refresh `$BATCH_MANIFEST_JSON` from its `manifest`.

   **Crash-window guard (mirrors `planner-wave.md`'s PLAN.md-existence
   check one layer earlier — #3677):** `quick-batch resume`'s `eligible` is
   purely status/dependency-derived; it does NOT know an item already
   finished executing. A coordinator crash between this step returning
   (executor committed, `SUMMARY.md` written) and Step 7's merge leaves
   `BATCH.json` at `pending` with no STATE.md row yet (that row is written
   only in Step 9) — so on `--resume`, such an item still comes back
   `eligible` here. Before computing `spawn-plan`, determine which eligible
   items already have `${item_dir}/${quick_id}-SUMMARY.md` on disk (same
   `item_dir` derivation via `generate-slug` every other step uses), then
   let the PURE `quick-batch filter-executed` verb
   (`filterAlreadyExecuted`, `src/quick-batch-dispatch.cts`) decide which
   ids are actually safe to spawn — never re-derive that split inline:
   ```bash
   EXECUTED_IDS_JSON="[]" # JSON array of quick_ids whose SUMMARY.md already exists on disk this round
   QB_FILTER_JSON=$(gsd_run quick-batch filter-executed --eligible "$ELIGIBLE_IDS_JSON" --executed "$EXECUTED_IDS_JSON" --raw)
   ```
   Parse `spawnEligible` (safe to spawn this round) and `alreadyExecuted`
   (diagnostic only — report these as "already executed, routing to merge"
   rather than dispatching them). Replace `$ELIGIBLE_IDS_JSON` with
   `spawnEligible` before continuing to backpressure below.

   NEVER re-dispatch it into a second checkout for any id `filter-executed`
   returns in `alreadyExecuted`. It is not lost: Step 7's own mergeable-wave
   criterion
   (`gsd-core/workflows/quick-batch/steps/merge-wave.md` Step 1) already
   picks up any `pending` item with an on-disk `SUMMARY.md` that isn't yet
   merged, independent of this eligible/spawn list — dropping it here only
   prevents the duplicate dispatch, it does not remove it from the batch.

2. **Backpressure.** Not every eligible item necessarily spawns this round —
   cap fan-out at `$EXEC_CONCURRENCY` minus current in-flight count (row
   27/39):
   ```bash
   QB_SPAWN_JSON=$(gsd_run quick-batch spawn-plan --eligible "$ELIGIBLE_IDS_JSON" --capacity "$EXEC_CONCURRENCY" --in-flight "$IN_FLIGHT_COUNT" --raw)
   ```
   Parse `spawn` (dispatch these now) and `pending` (leave `pending` in
   `BATCH.json` — already the case, no write needed; NEVER mark these
   `failed`, NEVER increase fan-out to compensate).

3. **Create checkouts + dispatch executors, ONE AT A TIME per `spawn` item**
   (each `checkout create` makes a branch and a `fossil open`; serializing them
   keeps the repository's SQLite lock uncontended — `execute-phase.md`'s own
   discipline):

   For each item in `spawn`, in order:

   ```bash
   SLUG=$(gsd_run query generate-slug "$description" --raw)
   ITEM_DIR="${quick_dir}/${quick_id}-${SLUG}"
   ```

   **Both isolated modes — create the item's checkout first** (the entry lands
   in `$QUICK_BATCH_CHECKOUT_MANIFEST` via `--manifest`; never also call
   `checkout record-agent`):
   ```bash
   CHECKOUT_BRANCH="gsd/qb-${quick_id}"
   CHECKOUT_PATH=$(gsd_run checkout create --plan "qb-${quick_id}" --branch "$CHECKOUT_BRANCH" --base "$EXPECTED_BASE" \
     --manifest "$QUICK_BATCH_CHECKOUT_MANIFEST" --agent-id "agent-${quick_id}" --pick checkout_path) \
     || { echo "FATAL: checkout create failed for ${quick_id}" >&2; exit 1; }
   [ -n "$CHECKOUT_PATH" ] || { echo "FATAL: checkout create for ${quick_id} returned no checkout_path" >&2; exit 1; }
   echo "CHECKOUT_PATH=$CHECKOUT_PATH CHECKOUT_BRANCH=$CHECKOUT_BRANCH"
   ```

   **`isolation == "harness-worktree"`:** one `Agent()` per message,
   `run_in_background: true`, **no `isolation=` parameter**. Same prompt shape
   as `/gsd:quick`'s own executor dispatch (Step 6 of `quick.md`) — the
   `<checkout>` block pinning the executor to `$CHECKOUT_PATH`, required_reading,
   agent skills, `<submodule_commit_guard>` using this project's `$SUBMODULE_PATHS`
   (identical block, verbatim) — with these differences:
   ```
   Agent(
     prompt="
   Execute quick-batch item ${quick_id}.
   <workstream>GSD_WS="{GSD_WS}"</workstream>

   <checkout path="${CHECKOUT_PATH}" branch="${CHECKOUT_BRANCH}">
   (same block as /gsd:quick Step 6: begin EVERY Bash call with `cd "${CHECKOUT_PATH}" && `, absolute
   Read/Edit/Write paths under ${CHECKOUT_PATH}, never edit or commit in the main checkout)
   </checkout>

   <required_reading>
   - ${ITEM_DIR}/${quick_id}-PLAN.md (Plan)
   - ./CLAUDE.md or ./.claude/CLAUDE.md (if exists)
   </required_reading>

   ${AGENT_SKILLS_EXECUTOR}

   <submodule_commit_guard>
   (same SUBMODULE_PATHS fail-loud guard as /gsd:quick — see gsd-core/workflows/quick.md Step 6)
   </submodule_commit_guard>

   <constraints>
   - Execute all tasks in the plan; commit each task atomically
   - Create summary at: ${ITEM_DIR}/${quick_id}-SUMMARY.md with `status: complete` in frontmatter
   - NEVER invoke /gsd:quick or any other GSD command — you are a leaf, not a coordinator
   - NEVER write .planning/quick-batches/${BATCH_ID}/BATCH.json
   - Do NOT update STATE.md or ROADMAP.md — the orchestrator owns those writes after every item in this dispatch round completes (ADR-1239 single-writer invariant)
   - Do NOT commit docs artifacts (SUMMARY.md, STATE.md, PLAN.md) — the orchestrator commits them at completion
   </constraints>
   ",
     subagent_type="gsd-executor",
     model="{executor_model}",
     description="Execute ${quick_id}: ${description}"
   )
   ```
   **`isolation == "orchestrator-worktree"`:** with the checkout created above,
   process-spawn the executor (cwd = `$CHECKOUT_PATH`) via `inspect-dispatch-isolation --json
   --cwd-target --prompt` (a read that records nothing, after the forced `none`
   above), following `gsd-core/workflows/execute-phase/steps/executor-isolation-dispatch.md`'s
   "orchestrator-worktree" section
   — reuse that mechanism verbatim, substituting this item's values
   for the placeholders that fragment's compose step lists (#5934). A quick
   item has no phase and no phase-plan-index `id`, so each one has a value below
   or is not applicable, and no literal `{...}` placeholder may reach the
   executor prompt or the worker-record summary path:
   - `{plan_number}` = `${quick_id}`; `{phase_dir}` = `${ITEM_DIR}`;
     `{plan_file}` = `${quick_id}-PLAN.md`.
   - `{plan_padded}` = `${quick_id}`, so the worker-record summary path is
     `${ITEM_DIR}/${quick_id}-SUMMARY.md`.
   - `{GSD_WS}` = this run's `GSD_WS` (`--ws <name>`, or empty).
   - `{project_rel}` = `${SCOPE_REL}/PROJECT.md`;
     `{config_rel}` = `${SCOPE_REL}/config.json`. `SCOPE_REL="${PLANNING_ROOT#"${PROJECT_ROOT}"/}"`, with
     `PLANNING_ROOT` from `gsd_run query planning.inspect ${GSD_WS:+--ws=${GSD_WS##* }} --pick generated_from.planning_root`.
   - `{phase_number}`, `{phase_name}` and `{plan_id}` are not applicable. The
     prompt header line reads `Execute quick item ${quick_id}.` in place of
     `Execute plan {plan_number} of phase {phase_number}-{phase_name}.` Omit the `[gsd:dispatch phase="…" plan="…"]`
     marker line: its phase token is numeric (`hooks/lib/dispatch-identity.js`) and a quick item has none, and
     the guard that reads it gates harness-worktree Agent dispatches, not this
     process spawn.

   **`isolation == "none"`:** no checkout. Dispatch the executor inline in the
   main checkout (same prompt, minus the checkout-only framing), one item
   at a time — `EXEC_CONCURRENCY` is already forced to 1 in this mode.
   **Sequential-dispatch check (#6594):** before each inline executor, read and execute the
   "Sequential-dispatch check" section of `gsd-core/workflows/execute-phase/steps/sequential-root-pin.md`
   (this includes `ISOLATION=none` from the dispatch-isolation gate). On
   `PROTECTED_SEQUENTIAL_DISPATCH`, ask its one question and do not dispatch until it passes.
   **Record the check-in the executor left behind (#6203):** the executor's
   check-ins move the main checkout's current check-in, which is the batch's own
   movement, not a divergence. After each inline executor returns, run
   `gsd_run quick-batch update --batch "$BATCH_ID" --head-revision "$(gsd_run vcs head --raw)"`
   so `/gsd:quick-batch --resume` expects that check-in.

   **Durable checkout-recovery persistence (#3677 — `harness-worktree`/
   `orchestrator-worktree` only, skip for `none`):** immediately after
   `checkout create` recorded `{agent_id, checkout_path, branch, expected_base}`
   into the EPHEMERAL `$QUICK_BATCH_CHECKOUT_MANIFEST` above, ALSO persist the
   same triple durably onto this item in `BATCH.json` (the field names keep
   their historical `dispatchedWorktree` spelling; the value is the checkout path).
   Build the JSON with node, never by quote-splicing — a Windows checkout path
   carries backslashes:
   ```bash
   QB_UPDATES=$(QID="$quick_id" P="$CHECKOUT_PATH" B="$CHECKOUT_BRANCH" E="$EXPECTED_BASE" node -e 'process.stdout.write(JSON.stringify([{quickId:process.env.QID,dispatchedWorktree:process.env.P,dispatchedBranch:process.env.B,dispatchedBase:process.env.E}]))')
   gsd_run quick-batch update --batch "$BATCH_ID" --updates "$QB_UPDATES"
   ```
   The ephemeral manifest is a per-process `mktemp` file (same shape
   `/gsd:quick`'s own `QUICK_CHECKOUT_MANIFEST` uses) — it does NOT survive
   a coordinator crash/restart. A RESUMED coordinator's Step 7
   (`merge-wave.md`) reads this durable BATCH.json triple as its fallback
   for any item the crash-window guard above correctly did NOT re-dispatch
   in the current process.

   > **ORCHESTRATOR RULE — CODEX RUNTIME**: after each `Agent()` call above, wait for it to return before starting the next checkout create.

4. **After every item dispatched this round returns:** verify
   `${ITEM_DIR}/${quick_id}-SUMMARY.md` exists. If missing, the item stays
   `pending`/its checkout preserved for diagnosis rather than guessing
   completion — do not proceed to merge for it this round.

Continue to Step 7 once every eligible item has been dispatched (across
however many rounds backpressure required) and returned.
