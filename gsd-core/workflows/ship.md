<!-- gsd:loop-host
step: ship
points: ship:pre, ship:post
agent-roles: orchestrator
produces:
consumes: UAT.md
-->
<purpose>
Ship completed phase/milestone work into the project's Fossil repository: verify, commit what is left, merge the work branch into the default branch (`trunk`), and `fossil sync` with the remote. Generate a ship note from planning artifacts (it becomes the merge check-in comment and, when tickets are in use, the phase ticket's comment), optionally run code review, and record the result. Closes the plan → execute → verify → ship loop. Fossil has no pull requests: review happens before the merge, on the branch, and the merge into `trunk` is the ship.
</purpose>

<required_reading>
Read all files referenced by the invoking prompt's execution_context before starting.
</required_reading>

<available_agent_types>
Valid GSD subagent types (use exact names — do not fall back to 'general-purpose'):
- gsd-mempalace-curator — Ship-time MemPalace curation (diary, KG mirror, cross-project tunnels, wing-scoped prune); dispatched at ship:post when the mempalace capability is enabled.
</available_agent_types>

<process>

<step name="initialize">
Parse arguments and load project state:

```bash
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
_GSD_SHIM_NAME="gsd-tools.cjs"; _GSD_RUNTIME_ROOT="${RUNTIME_DIR:-$(_r="$(fossil info 2>/dev/null | LC_ALL=C sed -n 's/^local-root: *//p')"; if [ -n "$_r" ]; then printf '%s' "${_r%/}"; else pwd; fi)}"; GSD_TOOLS="${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}"; _gsd_at() { for _p; do if [ -f "$_p" ]; then GSD_TOOLS="$_p"; return 0; fi; done; return 1; }; _gsd_main() { _G="$(LC_ALL=C sed -n 's/^ *"main": *"\(.*\)",\{0,1\}$/\1/p' "$_GSD_RUNTIME_ROOT/.gsd-checkout.json" 2>/dev/null | LC_ALL=C sed 's:\\\\:/:g')"; [ -n "$_G" ] || return 1; for _h in "" /.claude /.codex; do _gsd_at "$_G$_h/gsd-core/bin/$_GSD_SHIM_NAME" && return 0; done; return 1; }; _gsd_id_ok() { case "$("$1" runtime-identity --raw 2>/dev/null || true)" in '{"packageName":"@opengsd/gsd-core"'*'}') return 0;; *) return 1;; esac; }; _gsd_homes() { set -- "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" "${ANTIGRAVITY_CONFIG_DIR:-$HOME/.gemini/antigravity}" "$HOME/.gemini/antigravity-ide" "$HOME/.gemini/antigravity-cli" "${AUGMENT_CONFIG_DIR:-$HOME/.augment}" "${CLINE_CONFIG_DIR:-$HOME/.cline}" "${CODEBUDDY_CONFIG_DIR:-$HOME/.codebuddy}" "${CODEX_HOME:-$HOME/.codex}" "${COPILOT_CONFIG_DIR:-${COPILOT_HOME:-$HOME/.copilot}}" "${CURSOR_CONFIG_DIR:-$HOME/.cursor}" "${HERMES_HOME:-$HOME/.hermes}" "${KILO_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/kilo}" "${KIMI_CONFIG_DIR:-$HOME/.config/agents}" "$HOME/.agents" "${KIMI_CODE_HOME:-$HOME/.kimi-code}" "${OPENCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/opencode}" "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}" "${QWEN_CONFIG_DIR:-$HOME/.qwen}" "${TRAE_CONFIG_DIR:-$HOME/.trae}" "${WINDSURF_CONFIG_DIR:-$HOME/.codeium/windsurf}" "${ZCODE_CONFIG_DIR:-$HOME/.zcode}" "${GROK_AGENTS_HOME:-$HOME/.agents}"; for _h; do _gsd_at "$_h/gsd-core/bin/${_GSD_SHIM_NAME}" && return 0; done; return 1; }; if _gsd_at "${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.claude/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.codex/gsd-core/bin/${_GSD_SHIM_NAME}" || _gsd_main; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif _gsd_homes; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif unset -f gsd_run; _G="$(command -v gsd_run)"; [ -n "$_G" ] && _gsd_id_ok "$_G"; then GSD_TOOLS="$_G"; gsd_run() { "$GSD_TOOLS" "$@"; }; else echo "ERROR: gsd-tools.cjs not found at $GSD_TOOLS and no identity-proving gsd_run is on PATH. Run: npx -y @opengsd/gsd-core@latest --claude --local" >&2; exit 1; fi; GSD_IDENTITY_STATUS=unverified; _gsd_id_ok gsd_run && GSD_IDENTITY_STATUS=ok; export GSD_IDENTITY_STATUS; [ "$GSD_IDENTITY_STATUS" = ok ] || echo "WARNING: \"$GSD_TOOLS\" did not prove it is @opengsd/gsd-core - it is either a different package or an @opengsd/gsd-core older than the runtime-identity verb. See docs/how-to/diagnose-a-foreign-gsd-tools.md" >&2; if [ -n "${CLAUDE_ENV_FILE:-}" ] && [ -n "${GSD_TOOLS:-}" ]; then printf "export PATH='%s':\"\$PATH\"\n" "${GSD_TOOLS%/*}" >> "$CLAUDE_ENV_FILE" 2>/dev/null || true; fi
RESPONSE_LANGUAGE=$(gsd_run query config-get response_language --raw --default "" 2>/dev/null || echo "")
_GSD_TXT=$(echo "$GSD_ARGS" | tr -d '\r' | sed -E 's/--ws[[:space:]]+("[^"]*"|'\''[^'\'']*'\''|[A-Za-z0-9._-]+)/ /g')
PHASE_ARG=$(echo "$_GSD_TXT" | awk 'NF{print $1; exit}')
if [ "$(echo "$_GSD_TXT" | wc -w)" -gt 1 ]; then echo "Extra text after the phase argument was ignored."; fi
GSD_WS=$(echo " $GSD_ARGS" | sed -nE 's/.* --ws +["'\'']?([A-Za-z0-9][A-Za-z0-9._-]*).*/--ws \1/p' | head -1)
INIT=$(gsd_run query init.phase-op ${GSD_WS:+--ws=${GSD_WS##* }} "${PHASE_ARG}")
if [[ "$INIT" == @file:* ]]; then INIT=$(cat "${INIT#@file:}"); fi
```

**If `response_language` is set:** All user-facing output of this workflow — narration between tool calls, status updates, progress notes, findings, questions, prompts, and explanations — MUST be presented in `{response_language}`. Technical terms, code, file paths, and subagent prompts stay in English — only user-facing output is translated.

Parse from init JSON: `phase_found`, `phase_dir`, `phase_number`, `phase_name`, `padded_phase`, `commit_docs`.

Also load config for branching strategy:
```bash
CONFIG=$(gsd_run query state.load ${GSD_WS:+--ws=${GSD_WS##* }})
```

Extract: `branching_strategy`, `branch_name`.

Detect the branch work is merged into (the project's default branch, normally `trunk`; `vcs.base_branch` overrides it):
```bash
BASE_BRANCH=$(gsd_run vcs default-branch --raw)
```
</step>

<step name="preflight_checks">
Verify the work is ready to ship:

1. **Verification passed?**
   ```bash
   # The gate decides on ONE read. --pick takes a single field, so the two
   # human-facing fields are read only on the blocking path below — never on the
   # passing path — rather than issuing three queries up front (#2589).
   # #5118: stderr is kept; a failed read stops shipping — it is never "no status".
   STATUS=$(gsd_run query verification.status "${PHASE_DIR}" --pick status) || { echo "verification.status refused this phase's report — see the error above. Fix it before shipping." >&2; exit 1; }
   ```
   Only `passed` may ship. If `$STATUS` is `passed`, verification is complete — continue to the next preflight check; do not read any further verification field. A non-zero exit above is a hard error (a report `status` outside `passed | gaps_found | human_needed`): present the error and stop.

   Any other value (including `gaps_found`, `human_needed`, `stale`, `missing`, and `phase_dir_not_found`) blocks with `PHASE_VERIFICATION_INCOMPLETE`. Only then, read the two message fields:
   ```bash
   NEXT_ACTION=$(gsd_run query verification.status "${PHASE_DIR}" --pick next_action) || exit 1
   NEXT_COMMAND=$(gsd_run query verification.status "${PHASE_DIR}" --pick next_command) || exit 1
   ```
   Present `$NEXT_ACTION` to the user and, when `$NEXT_COMMAND` is non-empty, show it as the command to run next. These two are message text only — the block/allow decision has already been made from `$STATUS`, so a concurrent write between the reads cannot change the gate's verdict. The query already covers every status in its closed set, so no per-status arm is needed.

1a. **Phase marked complete?** (#5221) Verified is not complete: `/gsd:verify-work` completes the phase.
   ```bash
   ANALYZE=$(gsd_run query roadmap.analyze ${GSD_WS:+--ws=${GSD_WS##* }}) || { echo "roadmap.analyze failed — see the error above" >&2; exit 1; }
   if [[ "$ANALYZE" == @file:* ]]; then ANALYZE=$(cat "${ANALYZE#@file:}"); fi
   # roadmap_record: phase -> every ROADMAP record of it reads complete. Fail closed: only true ships.
   VERDICT=$(jq -er --arg p "$PHASE_NUMBER" 'def n:split(".")|map(sub("^0+(?=[0-9])";""))|join(".");if .error=="ROADMAP.md not found" then "skip" elif has("roadmap_record")|not then error("no roadmap_record") else .roadmap_record as $r|($p|n) as $k|if $r==null then "unreadable" elif ($r|type)!="object" then error("bad roadmap_record") elif ($r|has($k)|not) then "unrecorded" elif $r[$k] then "complete" else "incomplete" end end' <<<"$ANALYZE") && [ -n "$VERDICT" ] || { echo "roadmap.analyze output unparseable" >&2; exit 1; }
   [ "$VERDICT" != unreadable ] || { echo "ROADMAP_TABLE_UNREADABLE: the ROADMAP.md progress table does not parse (e.g. a row with the wrong cell count); fix it, then re-run /gsd:ship" >&2; exit 1; }
   [ "$VERDICT" != unrecorded ] || { echo "PHASE_NOT_RECORDED: ROADMAP.md has no checklist entry or progress-table row for phase ${PHASE_NUMBER}; add one, run /gsd:verify-work ${PHASE_NUMBER}, then re-run /gsd:ship" >&2; exit 1; }
   [ "$VERDICT" != incomplete ] || { echo "PHASE_NOT_COMPLETE: Run /gsd:verify-work ${PHASE_NUMBER} (completes the phase), then re-run /gsd:ship" >&2; [[ $PHASE_NUMBER =~ ^[A-Za-z]?[0-9] ]] || echo "Custom-id phase: the phase tools cannot find its directory yet, so after verifying, tick its ROADMAP.md checklist entry by hand" >&2; exit 1; }
   ```
   Only a phase whose every ROADMAP record (checklist entry, progress-table Status) reads complete ships; a phase with no record blocks. A missing ROADMAP.md skips the check; an analyze failure stops. This reads the record to catch a missed write-back — it is not a completion verdict (ADR-3180 §7.4, Amendment 10; step 1 already holds the disk verdict). `roadmap_record` keys use `foldPhaseId`; `def n` above must fold the same way.

2. **Clean working checkout?**
   ```bash
   gsd_run vcs status
   ```
   The JSON lists every uncommitted path (`files[].status` / `files[].path`; `EXTRA` is an unmanaged file). If `clean` is `false`: show the list and ask the user which files belong to this phase. The `commit_work` step commits exactly those files; anything else must be committed, reverted (`gsd_run vcs revert --files ...`) or stashed (`gsd_run vcs stash --message ...`) by the user before shipping. Never commit a path the user did not name.

3. **Which branch is being shipped?**
   ```bash
   CURRENT_BRANCH=$(gsd_run vcs branch --raw) || { echo "Could not read the current branch — is this a Fossil checkout?" >&2; exit 1; }
   if [ "$CURRENT_BRANCH" = "$BASE_BRANCH" ]; then SHIP_MODE=on-trunk; else SHIP_MODE=merge; fi
   BRANCHING_STRATEGY=$(gsd_run query config-get vcs.branching_strategy --raw --default none 2>/dev/null || echo none)
   # The predicate's own stderr (e.g. the fail-closed "could not verify" diagnostic, #3648) is kept.
   IS_PROTECTED=$(gsd_run vcs default-branch --is-protected "$CURRENT_BRANCH" --raw) || IS_PROTECTED=""
   echo "IS_PROTECTED=${IS_PROTECTED:-unknown}"
   if [ "$IS_PROTECTED" = true ] && [ "$BRANCHING_STRATEGY" != none ]; then
     echo "⚠ Current branch '$CURRENT_BRANCH' is a protected branch; with branching_strategy '$BRANCHING_STRATEGY' the work should be on its phase or milestone branch." >&2
   elif [ -z "$IS_PROTECTED" ]; then
     echo "⚠ Could not determine whether '$CURRENT_BRANCH' is protected — the query failed. Continuing." >&2
   fi
   ```
   - `SHIP_MODE=merge` (the work is on a phase/feature branch, e.g. `branching_strategy: phase`): the `merge_to_trunk` step merges `CURRENT_BRANCH` into `BASE_BRANCH`.
   - `SHIP_MODE=on-trunk` (`branching_strategy: none`): the work is already on `BASE_BRANCH`; there is nothing to merge, and shipping is commit + sync.
   - If `IS_PROTECTED` is `true` and the strategy is not `none`: the work landed on a protected branch by mistake. Warn, and ask whether to ship it there anyway (on-trunk) or stop so the user can move it to a branch.
   - If branching_strategy is `none`: shipping from `BASE_BRANCH` is the normal path; offer to create a branch now (`fossil branch new <name> current`, then `gsd_run vcs update <name>`) only if the user wants review before the merge.

4. **Remote configured?**
   ```bash
   REMOTE_URL=$(fossil remote 2>/dev/null || true)
   if [ "$REMOTE_URL" = "off" ]; then REMOTE_URL=""; fi
   ```
   An empty `REMOTE_URL` is not an error: the project may be local-only. The `sync` step is skipped and the report says so.

5. **Tickets in use?** (optional, Phase 7c schema)
   ```bash
   PHASE_TICKETS=$(gsd_run tickets list --kind phase --phase "${PHASE_NUMBER}" 2>/dev/null || echo "")
   ```
   When this returns `{ "ok": true, "tickets": [...] }` with an entry, remember its `uuid` as `PHASE_TICKET`; the `record_ticket` step records the ship on it. Any failure (no ticket schema installed, no ticket for this phase) just skips ticket recording.

6. **Capability ship gates and steps (generic dispatch).**

   Resolve active `ship:pre` hooks from the capability registry — the registry evaluates each hook's `when` condition, so do **not** read `workflow.security_enforcement` or `workflow.windows_enforce` directly:

   ```bash
   SHIP_PRE_HOOKS_JSON=$(gsd_run loop render-hooks ship:pre ${GSD_WS:+--ws=${GSD_WS##* }} --raw)
   SECURITY_FILE=$(ls "${PHASE_DIR}"/*-SECURITY.md 2>/dev/null | head -1)
   ```

   Read the `activeHooks` array from `SHIP_PRE_HOOKS_JSON` in-context (do NOT pipe it through a shell parser).

   **If `activeHooks` is empty or absent:** skip this check silently and continue to the next preflight step. A capability whose `when` is off contributes no entry, and one that failed to load fails OPEN with its own warning from the resolver — neither is a block.

   **Contribution dispatch:** inject every `kind == "contribution"` fragment from `SHIP_PRE_HOOKS_JSON` per `gsd-core/references/loop-hook-dispatch.md` (skip when none), before the gates and steps below.

   **For each active entry where `kind == "gate"`** (process in array order), following `gsd-core/references/loop-hook-dispatch.md`. Every gate is visited exactly once by this loop — the named branches below are specializations *within* it, never a separate pass, so no gate is evaluated twice.

   **Step 1 — evaluate the gate's `check`.** Dispatch by check shape; read the hook's `check` object in-context to pick the branch (the registry validates exactly one of `query`/`predicate`/`agentVerdict`). Two capability IDs carry a bespoke evaluation whose fail-closed semantics the declared predicate alone does not reproduce — take their branch, then rejoin at step 2:

   - **`capId == "security"`** — enforce against `SECURITY_FILE`:
     - **`SECURITY_FILE` is empty** → `block: true`, `SECURITY_SHIP_GATE_NO_REVIEW`:
       ```
       ⚠ Security enforcement is enabled but no SECURITY.md exists for this phase.
       Run /gsd:secure-phase {phase} and resolve findings before shipping.
       ```
     - **`SECURITY_FILE` exists** → read its frontmatter `threats_open`. The gate passes **only** when `threats_open` is exactly `0`. For any other value — `threats_open` > 0, or a missing / non-numeric / unparsable field — **fail closed** with `block: true` and `SECURITY_SHIP_GATE_OPEN_THREATS` (the predicate is strict equality to `0`; never ship on an ambiguous value):
       ```
       ⚠ Security ship gate: SECURITY.md does not assert threats_open == 0 (found: {threats_open|unset}).
       Resolve open threats (or re-run /gsd:secure-phase {phase}) before shipping.
       ```

   - **`capId == "broken-windows"`** (issue #1950) — enforce against the ledger's typed status. The ledger lives at the **project root** (cross-phase, not phase-scoped):

     ```bash
     WINDOWS_STATUS_JSON=$(gsd_run windows status --raw 2>/dev/null || echo '')
     WINDOWS_OPEN_COUNT=$(printf '%s' "$WINDOWS_STATUS_JSON" | jq -r '.ledger.open_count // "?"' 2>/dev/null || echo '?')
     ```

     - **`WINDOWS_OPEN_COUNT == "0"`** → `block: false`; the gate passes.
     - **`WINDOWS_OPEN_COUNT` is a positive integer** → `block: true`, `WINDOWS_SHIP_GATE_OPEN`:
       ```
       ⚠ Broken-windows ship gate: WINDOWS.md has {WINDOWS_OPEN_COUNT} open window(s).
       Resolve each entry before shipping, or explicitly waive with a recorded reason:
         gsd_run windows fixed <id>      # defect resolved
         gsd_run windows waive <id> "<reason>"   # justified deferral (reason required)
       Then re-run /gsd:ship.
       ```
     - **`WINDOWS_OPEN_COUNT` is `"?"`, empty, or non-numeric** → **fail closed** with `block: true` and `WINDOWS_SHIP_GATE_READ_FAILED` (the gate is strict equality to `0`; never ship on an unreadable ledger):
       ```
       ⚠ Broken-windows ship gate: could not read open_count from .planning/WINDOWS.md.
       Inspect the file or run `gsd_run windows status --raw` to diagnose. The ledger
       may be malformed; fix it before shipping (an unparseable ledger is a broken window).
       ```

     The ledger is **optional and backward-compatible**: on a project where `gsd_run windows status` returns `open_count: 0` (no `.planning/WINDOWS.md` yet, or an empty ledger), the gate passes silently. It only blocks when at least one entry is `open`.

   - **Every other `capId`** — run the gate's own declared check through the generic evaluator. This arm is what makes a third-party capability's declared gate enforceable at all (#3559); before it existed, a gate whose `capId` was not named above was resolved and then silently dropped.

     ⚠ **Validate `check` before shell use** (third-party manifest input; wherever `${hook.check.query}` appears, write the dot-normalized query, each `.` as `-`, and validate and pass that same value) — `loop-hook-dispatch.md` § `gate`.

     For a named-query gate (only a value that has passed validation is run):
     ```bash
     GATE_RESULT=$(gsd_run check ${hook.check.query} "${PHASE_DIR}" --raw) && CHECK_EXIT=0 || CHECK_EXIT=$?
     ```

     (The named-query argument convention — a single `"${PHASE_DIR}"` positional — mirrors `verify-work.md`'s `verify:pre` arm verbatim. No capability declares a `check.query` gate at `ship:pre` today; the arm exists so the documented check contract is complete rather than half-implemented.)

     For a `predicate` gate (ADR-2008 / #2008), serialize `hook.check.predicate` to compact JSON and pass it as a **single argv element**:
     ```bash
     GATE_RESULT=$(gsd_run check predicate --predicate '<hook.check.predicate as JSON>' --phase-dir "${PHASE_DIR}" --phase-number "${PHASE_NUMBER}" --raw) && CHECK_EXIT=0 || CHECK_EXIT=$?
     ```
     A gate carrying neither — including an `agentVerdict` check, which has no runner at `ship:pre` — cannot be evaluated here. Record a warning naming the `capId` and treat it as a check-command failure routed per step 1a, **never** as a silent pass.

   **Step 1a — did the CHECK COMMAND itself fail?** (non-zero `CHECK_EXIT`, empty output, or unparseable JSON). The two named branches above cannot reach this state — their failure modes are already folded into a fail-closed `block: true`.
   - **`onError == "halt"`** → stop the ship. Do NOT commit, merge or sync. Surface: `⚠ Gate check command failed ({hook.capId}): command error. Resolve before shipping.`
   - **`onError == "skip"`** → record a warning naming the `capId`, then continue to the next gate. Do NOT read `GATE_RESULT.block`.

   **Step 2 — read the gate's `block` decision.** Only reached when the check produced a verdict.

   - **`blocking == true` and `block == true`** → HALT the ship — do NOT commit, merge or sync — surfacing that gate's own message:
     ```
     ⚠ Ship blocked by capability gate ({hook.capId}): {message}
     ```
     This halt is **not** bypassed by `onError` — `onError` covers check-command failure (step 1a), never the gate's block decision.
   - **`blocking == false`** (advisory) → never halts. If `block == true` or the result carries a non-empty message, print `⚠ {hook.capId} advisory: {message}`, then continue.
   - **`blocking == true` and `block == false`** → continue silently.

   **Step dispatch** (unless a blocking gate halted): `kind == "step"` per @gsd-core/references/loop-hook-dispatch.md; honor `consumes` (skip the hook if a consumed artifact is absent) and treat `onError: halt` as `skip` with a warning, since steps never block ship. ⚠ Validate `ref.command` and `ref.agent` (against `^[A-Za-z0-9][A-Za-z0-9._-]*$`) in-context before any shell use or dispatch; skip a hook that fails. Then continue to the `commit_work` step.
</step>

<step name="commit_work">
Commit the phase's remaining work, if the preflight found any and the user named the files:

```bash
gsd_run vcs commit --files <each path the user confirmed> --message "chore(${padded_phase}): finish phase ${PHASE_NUMBER} before ship" --add-new
```

Fossil has no staging index: the check-in holds exactly the files named here, and every other edit stays uncommitted. Never pass a directory or a wildcard, and never commit a path the user did not confirm. If the user named nothing, skip this step; the preflight already required a clean checkout for everything else.

Count what ships (`SHIP_MODE=merge` only; in `on-trunk` mode there is no branch range, so leave `RANGE_BASE` and `COMMIT_COUNT` empty and skip the TDD audit and the external diff review below):
```bash
RANGE_BASE=$(gsd_run vcs merge-base "${BASE_BRANCH}" "${CURRENT_BRANCH}" --raw) || { echo "Could not find where ${CURRENT_BRANCH} left ${BASE_BRANCH}." >&2; exit 1; }
COMMIT_COUNT=$(gsd_run vcs count "${RANGE_BASE}" "${CURRENT_BRANCH}" --raw)
```
</step>

<step name="generate_ship_note">
Auto-generate a ship note from planning artifacts. It is the comment of the merge check-in on `${BASE_BRANCH}` (so `fossil timeline` carries it after the branch is closed) and, when tickets are in use, the comment recorded on the phase ticket:

**1. Title:**
```
Phase {phase_number}: {phase_name}
```
Or for milestone: `Milestone {version}: {name}`


**2. Summary section:**
Read ROADMAP.md for phase goal. Read VERIFICATION.md for verification status.

```markdown
## Summary

**Phase {N}: {Name}**
**Goal:** {goal from ROADMAP.md}
**Status:** Verified ✓

{One paragraph synthesized from SUMMARY.md files — what was built}
```

**3. Changes section:**
For each SUMMARY.md in the phase directory:
```markdown
## Changes

### Plan {plan_id}: {plan_name}
{one_liner from SUMMARY.md frontmatter}

**Key files:**
{key-files.created and key-files.modified from SUMMARY.md frontmatter}
```

**4. Requirements section:**
```markdown
## Requirements Addressed

{REQ-IDs from plan frontmatter, linked to REQUIREMENTS.md descriptions}
```

**5. Testing section:**
```markdown
## Verification

- [x] Automated verification: {pass/fail from VERIFICATION.md}
- {human verification items from VERIFICATION.md, if any}
```

**6. Decisions section:**
```markdown
## Key Decisions

{Decisions from STATE.md accumulated context relevant to this phase}
```

**7. Configured project sections:**
Read append-only project-specific PRD sections for the ship note from config:

```bash
CUSTOM_PR_SECTIONS=$(gsd_run query config-get ship.pr_body_sections --default '[]' 2>/dev/null || echo '[]')
```

`ship.pr_body_sections` is an onboarding-time extension point for teams that need extra PRD-style sections such as `User Stories & Acceptance Criteria`, `Risks & Dependencies`, `Success Metrics`, `Release Criteria`, or `Stakeholder Review & Approval`.

Use these sections for lean/agile PRD material that should travel with the ship note without making the core `/gsd:ship` body configurable:

- User stories and acceptance criteria that explain the functional increment from the user's point of view.
- Definition of Done or release criteria that make the completion standard explicit.
- Risks, dependencies, stakeholder review, and traceability notes needed by regulated or approval-heavy projects.

Rules:

- Treat configured sections as append-only. They are rendered after `Key Decisions` and cannot replace, remove, or reorder the required core sections: `Summary`, `Changes`, `Requirements Addressed`, `Verification`, and `Key Decisions`.
- Each entry must have `heading` plus at least one of `source`, `template`, or `fallback`.
- `enabled` defaults to `true`; when `enabled` is `false`, skip the section without warning. This lets onboarding seed optional sections that a project can enable later.
- `source` is a fallback chain of planning artifact headings: `PLAN.md ## Risks || VERIFICATION.md ## Manual Checks`. Allowed artifacts are `ROADMAP.md`, `PLAN.md`, `SUMMARY.md`, `VERIFICATION.md`, `STATE.md`, `REQUIREMENTS.md`, and `CONTEXT.md`.
- `template` is literal Markdown with a closed token namespace only: `{phase_number}`, `{phase_name}`, `{phase_dir}`, `{base_branch}`, `{padded_phase}`.
- `fallback` is literal Markdown used when `source` finds no content and no `template` is present.
- Omit sections whose final rendered body is empty after trimming.

Example configured sections:

```json
[
  {
    "heading": "User Stories & Acceptance Criteria",
    "enabled": true,
    "source": "REQUIREMENTS.md ## User Stories || REQUIREMENTS.md ## Acceptance Criteria",
    "fallback": "- Acceptance criteria are covered by the linked requirements and verification evidence."
  },
  {
    "heading": "Risks & Dependencies",
    "enabled": true,
    "source": "PLAN.md ## Risks || PLAN.md ## Dependencies",
    "fallback": "- No known high-risk rollout dependencies."
  },
  {
    "heading": "Stakeholder Review & Approval",
    "enabled": false,
    "template": "- Product owner approval pending for {phase_name}."
  }
]
```

**8. TDD Audit section:**

Reconstruct the per-check-in TDD gate trail from the branch's own check-ins before the merge folds them into `${BASE_BRANCH}`. List them with the range verb (it includes `RANGE_BASE` itself and returns whole multi-line comments as JSON):

```bash
gsd_run vcs range --from "${RANGE_BASE}" --to "${CURRENT_BRANCH}"
```

Read `entries` in-context (each has `id`, `branch`, `user`, `date`, `comment`): drop the entry whose `id` is `RANGE_BASE` (it is the fork point, not branch work) and every merge check-in (a comment that begins with `Merge` or `chore: merge`), then walk the rest oldest first. Each entry's `gate-status:` value comes from the comment's **trailer block** only — the final paragraph of the comment, read as `Key: value` lines — never from a match anywhere in the comment, which would also catch the string written in prose.

Pair check-ins by their conventional-commit type (the `type:` prefix of the first comment line):

- A `test:` check-in is the RED row. Pair it with the next following **implementation** check-in — a `feat:` or `fix:` — as its **Impl commit** (the GREEN step), skipping over any intervening `refactor:`, `docs:`, or `chore:` check-ins so they are never mistaken for the GREEN step.
- A `refactor:`, `docs:`, or `chore:` check-in that is not consumed as an Impl pairing is a standalone row with Impl commit `—`.
- A `feat:`/`fix:` check-in with no preceding unpaired `test:` is a standalone row.

Surface each check-in's `gate-status:` value, normalized to exactly one of `skill`, `fallback`, `exempt`, or `missing` — never the raw trailer text. A check-in whose trailer is absent, whose value is none of the first three, or which carries more than one `gate-status:` trailer (ambiguous) is counted as **missing** and still listed. This section is informational; it never blocks the ship.

**Self-suppress when every commit is missing (#2431):** the execute pipeline only writes `gate-status:` trailers when TDD mode is active. If every check-in in the scan normalizes to `missing`, skip this section and the aggregate trailer (step 9) entirely — a 100%-missing table is pure noise. Only emit when at least one check-in carries a real value (`skill`, `fallback`, or `exempt`).

Harden every table cell against injection, not just subjects: escape `|` as `\|` and strip `\r`/`\n` from both comment subjects and the rendered `gate-status` value. The JSON from `vcs range` already separates the records, so an adversarial comment cannot corrupt record boundaries; never re-split it with a shell parser.

```markdown
## TDD Audit

| Test commit | Impl commit | gate-status |
|---|---|---|
| `a1b2c3d` test: failing parser test | `e4f5g6h` feat: implement parser | skill |
| `i7j8k9l` test: failing export test | `m0n1o2p` feat: implement export | fallback |
| `q3r4s5t` refactor: extract helper | — | exempt |

Aggregate: 2 skill, 1 fallback, 1 exempt — 0 missing.
```

Show each check-in by its first 10 hash characters (Fossil hashes are SHA1 or SHA3; never assume a length).

This `## TDD Audit` section is the final body section — it renders after the configured `pr_body_sections`, immediately before the aggregate trailer — so the frozen core sections and the append-only configured sections both keep their existing order.

**9. Aggregate gate-status trailer (final line)** (only when step 8 was emitted — i.e., at least one real `gate-status` value exists):

After every other section — including any configured `pr_body_sections` — emit the audit aggregate as a single trailer on the **final line** of the ship note, preceded by a blank line so it parses as a trailer block:

```
gate-status: skill=2, fallback=1, exempt=1, missing=0
```

Use the exact key order `skill=`, `fallback=`, `exempt=`, `missing=` so downstream tooling parses it stably. Keeping it last means the merge check-in on `${BASE_BRANCH}` carries the aggregate, preserving the audit footprint in `fossil timeline` after the branch is closed.
</step>

<step name="optional_review">

**External code review command (automated sub-step):** read `workflow.code_review_command`:

```bash
REVIEW_CMD=$(gsd_run query config-get workflow.code_review_command --raw 2>/dev/null || echo "")
```

If `REVIEW_CMD` is non-empty and not `"null"` (and `SHIP_MODE=merge`), read and execute `ship/steps/external-review.md`: it pipes the branch diff (`gsd_run vcs diff --from "${RANGE_BASE}"`), the changed files and the phase context to the command over stdin with a 120s timeout, and reports its `APPROVED`/`REVISE` verdict. A failure only warns. Either way, continue with the manual review options below.

---

**Manual review options:**

Ask if user wants a review before the merge. Fossil has no pull requests, so review happens here, before `merge_to_trunk`:

**Text mode (`workflow.text_mode: true` in config or `--text` flag):** Set `TEXT_MODE=true` if `--text` is present in `$ARGUMENTS` OR `text_mode` from init JSON is `true`. When TEXT_MODE is active, replace every `AskUserQuestion` call with a plain-text numbered list and ask the user to type their choice number. This is required for non-Claude runtimes (OpenAI Codex, Antigravity, etc.) where `AskUserQuestion` is not available.

```
AskUserQuestion:
  question: "Ready to merge {CURRENT_BRANCH} into {BASE_BRANCH}. Run a review first?"
  options:
    - label: "Merge now"
      description: "Verification passed — merge and sync"
    - label: "Self-review first"
      description: "I'll read the diff, then come back"
    - label: "Stop for a teammate's review"
      description: "Sync the branch so a teammate can review it, then re-run /gsd:ship"
```

**If "Self-review first":** show the changed files (`gsd_run vcs diff --from "${RANGE_BASE}" --to "${CURRENT_BRANCH}" --name-only --raw`) and suggest `fossil ui` (timeline and diffs in the browser); wait for the user's go-ahead before `merge_to_trunk`.

**If "Stop for a teammate's review":** run the `sync` step only (the branch reaches the remote with its check-ins), report the branch name for the reviewer, and stop without merging. Re-running `/gsd:ship` after the review continues from the merge.

In `SHIP_MODE=on-trunk` the work is already on `${BASE_BRANCH}`; the options are "Sync now" and "Stop".
</step>

<step name="merge_to_trunk">
Only in `SHIP_MODE=merge`. Read and execute `ship/steps/merge-and-sync.md` § merge_to_trunk: merge `CURRENT_BRANCH` into `BASE_BRANCH` with the ship note as the merge check-in comment (`gsd_run checkout merge` for `gsd/*` branches, `fossil merge` + `gsd_run vcs commit-merge` otherwise). On a conflict, show it and STOP; never resolve conflicts silently. Sets `MERGE_CHECKIN` and `SHIP_NOTE_FILE`.
</step>

<step name="sync">
Read and execute `ship/steps/merge-and-sync.md` § sync: `gsd_run vcs sync` when `REMOTE_URL` is set; a sync failure never undoes the local merge.
</step>

<step name="record_ticket">
Only when the preflight found `PHASE_TICKET`. Read and execute `ship/steps/merge-and-sync.md` § record_ticket (`gsd_run tickets set` with the merge check-in and the ship note, `--as-agent`, best-effort).
</step>

<step name="track_shipping">
Update STATE.md to reflect the shipping action. Write the activity line only, with its description; do not write `Status`. At ship time the Current Position block already describes the next phase, and `Status` feeds the frontmatter `status` field, so a free-text value such as "Phase N shipped" does not belong there (#5165).

```bash
gsd_run query state.update ${GSD_WS:+--ws=${GSD_WS##* }} "Last Activity" "$(date +%Y-%m-%d) -- Phase ${PHASE_NUMBER} shipped to ${BASE_BRANCH}${MERGE_CHECKIN:+ as ${MERGE_CHECKIN}}"
```

If `commit_docs` is true, commit the ship note to STATE.md on `${BASE_BRANCH}` (the checkout is on it after the merge) and sync it, so the remote's history carries the ship record. The commit message carries no CI skip token (#6173): a token in a check-in comment would suppress the runs that the merge should trigger.

```bash
PLANNING_ROOT=$(gsd_run query planning.inspect ${GSD_WS:+--ws=${GSD_WS##* }} --pick generated_from.planning_root)
: "${PLANNING_ROOT:?}"
gsd_run query commit "docs(${padded_phase}): ship phase ${PHASE_NUMBER} to ${BASE_BRANCH}" --files "${PLANNING_ROOT}/STATE.md"
if [ -n "${REMOTE_URL:-}" ]; then
  gsd_run vcs sync || echo "⚠ track_shipping: ship-note sync failed — it is local-only; rerun: gsd_run vcs sync"
fi
```
</step>

<step name="ship_post_capability_dispatch">

> Capability-driven dispatch. Resolves active `ship:post` hooks via the capability registry; each hook's `when` is evaluated by the registry — no inline `config-get`. All `ship:post` hooks are post-ship and additive (`onError: skip`); a failure here never affects the already-merged work.

```bash
SHIP_POST_HOOKS_JSON=$(gsd_run loop render-hooks ship:post ${GSD_WS:+--ws=${GSD_WS##* }} --raw)
```

Read the `activeHooks` array directly from `SHIP_POST_HOOKS_JSON` in-context (do NOT pipe it through a shell parser).

**Branch 1 — no active `ship:post` step hooks (`activeHooks` has no entry with `kind == "step"`):** Skip silently to the report.

**Generic step hook dispatch contract:** For each active entry where `kind == "step"`:
- Honor `consumes`: if it lists `UAT.md`, resolve `ls "${PHASE_DIR}"/*-UAT.md 2>/dev/null | head -1` and pass it to the dispatch; if a consumed artifact is absent, skip that hook.
- If `ref.agent` is set, first show the spawn banner, then dispatch the agent named by `ref.agent` (use the exact `ref.agent` value as the subagent type — e.g. `gsd-mempalace-curator` — never `general-purpose`):

  ```
  ◆ Spawning ship:post capability agent... (runs in a subagent — no output until it returns, ~1–2 min; expected, not a freeze)
  ```

<!-- #2508 runtime-aware-dispatch -->

> **Runtime-aware dispatch (#2508 Phase 4).** GSD workflows dispatch specialized subagents by role. Before dispatching on a built-in-only runtime (kimi-code — three built-ins only), resolve the role to a built-in via `gsd_run query resolve-dispatch-type --requested <role> --raw`. On named-dispatch runtimes (Claude/OpenCode/…) the role is returned unchanged; on kimi-code it maps to `coder`/`explore`/`plan` by role-suffix. The persona rides `${AGENT_SKILLS_<ROLE>}` (Phase 3) regardless. See @gsd-core/references/runtime-aware-dispatch.md.

  **#2684 model resolution.** `init.phase-op` emits no model field, and `ref.agent` is only known at runtime, so resolve it per hook before dispatching.

  **Input validation (defense-in-depth) — do this IN-CONTEXT, before any shell use.** `ref.agent` originates in a capability manifest, which may be third-party. Check the value you read from `activeHooks` against `^[A-Za-z0-9][A-Za-z0-9._-]*$` yourself, the same way you read `activeHooks` itself — **never** by pasting it into a shell command to be tested there. A value carrying a quote, `;`, `` ` ``, `$(`, or a newline would terminate the assignment and run as its own statement *before* any shell-side check could execute, so a shell-side check is no protection at all.

  A value that fails the check is a malformed manifest: record a warning, **skip that hook entirely**, and move to the next `activeHooks` entry. Do not dispatch it and do not place it in a command line.

  Only once the value has passed, resolve its model — substituting the validated value for `<agent>`:

  ```bash
  HOOK_AGENT_MODEL=$(gsd_run query resolve-model "<agent>" --raw 2>/dev/null || true)
  ```

  **#2517: omit the `model=` parameter entirely when `HOOK_AGENT_MODEL` is `inherit` or empty** — a capability may name an agent absent from the model-profile table, which resolves to the empty string, and passing an empty model 404s on non-Claude runtimes. Omitting inherits the orchestrator's model.

  With a resolved model (`{HOOK_AGENT_MODEL}` is the value the command above printed; `${…}` are bound shell variables):

  `Agent(subagent_type=ref.agent, prompt="Ship-time capability hook for phase ${PHASE_NUMBER}. Phase dir: ${PHASE_DIR}. Consume: ${consumed_files}. Follow your agent instructions.", model="{HOOK_AGENT_MODEL}")`

  When it resolved to `inherit` or empty, drop the parameter:

  `Agent(subagent_type=ref.agent, prompt="Ship-time capability hook for phase ${PHASE_NUMBER}. Phase dir: ${PHASE_DIR}. Consume: ${consumed_files}. Follow your agent instructions.")`
- If `ref.skill` is set, dispatch with `Skill(skill="gsd-${ref.skill}", args="${PHASE_NUMBER} --auto ${GSD_WS}")` (prepend `gsd-` to `ref.skill`).

Each dispatch is best-effort: if it errors, record a warning and continue — never re-raise (`onError: skip`).
</step>

<step name="report">
```
---

## ✓ Phase {X}: {Name} — Shipped

Merged: {CURRENT_BRANCH} → ${BASE_BRANCH} as {MERGE_CHECKIN}   (or "committed on ${BASE_BRANCH}" in on-trunk mode)
Check-ins: {COMMIT_COUNT}
Sync: {synced with REMOTE_URL | local only — no remote}
Ticket: {PHASE_TICKET updated | none}
Verification: ✓ Passed
Requirements: {N} REQ-IDs addressed

Next steps:
- /gsd:complete-milestone (if last phase in milestone)
- /gsd:progress (to see what's next)

---
```
</step>

</process>

<offer_next>
After shipping:

- /gsd:complete-milestone — if all phases in milestone are done
- /gsd:progress — see overall project state
- /gsd:execute-phase {next} — continue to next phase
</offer_next>

<success_criteria>
- [ ] Preflight checks passed (verification, phase complete, clean checkout, branch, capability gates)
- [ ] Remaining work committed with an explicit file list (`gsd_run vcs commit --files`)
- [ ] Work branch merged into the default branch (`gsd_run checkout merge` / `fossil merge` + `gsd_run vcs commit-merge`), conflicts never resolved silently
- [ ] `fossil sync` run when a remote is configured
- [ ] Phase ticket updated when tickets are in use
- [ ] STATE.md updated with shipping status
- [ ] User knows the merge check-in and next steps
</success_criteria>
