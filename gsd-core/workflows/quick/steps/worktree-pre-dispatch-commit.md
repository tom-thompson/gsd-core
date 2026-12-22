**Step 5.6: Pre-dispatch artifact commit (worktree mode only)**

When `USE_WORKTREES !== "false"`, commit PLAN.md — plus CONTEXT.md and/or RESEARCH.md
when the discussion/research phases produced them — to the current branch **before**
spawning the executor. GSD creates the executor's Fossil checkout from the resulting
check-in, so the checkout already holds these artifacts and the executor can read them via
a checkout-rooted path — avoiding the main-checkout path priming that triggers CC #36182
path-resolution drift, and avoiding the locked decisions (CONTEXT.md) and research findings
(RESEARCH.md) being stranded outside the checkout while only PLAN.md reaches it (#4996).

Skip this step entirely if `USE_WORKTREES === "false"` (no checkout isolation: these artifacts
are committed in Step 8 as usual).

```bash
_GSD_SHIM_NAME="gsd-tools.cjs"; _GSD_RUNTIME_ROOT="${RUNTIME_DIR:-$(_r="$(fossil info 2>/dev/null | LC_ALL=C sed -n 's/^local-root: *//p')"; if [ -n "$_r" ]; then printf '%s' "${_r%/}"; else pwd; fi)}"; GSD_TOOLS="${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}"; _gsd_at() { for _p; do if [ -f "$_p" ]; then GSD_TOOLS="$_p"; return 0; fi; done; return 1; }; _gsd_main() { _G="$(LC_ALL=C sed -n 's/^ *"main": *"\(.*\)",\{0,1\}$/\1/p' "$_GSD_RUNTIME_ROOT/.gsd-checkout.json" 2>/dev/null | LC_ALL=C sed 's:\\\\:/:g')"; [ -n "$_G" ] || return 1; for _h in "" /.claude /.codex; do _gsd_at "$_G$_h/gsd-core/bin/$_GSD_SHIM_NAME" && return 0; done; return 1; }; _gsd_id_ok() { case "$("$1" runtime-identity --raw 2>/dev/null || true)" in '{"packageName":"@opengsd/gsd-core"'*'}') return 0;; *) return 1;; esac; }; _gsd_homes() { set -- "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" "${ANTIGRAVITY_CONFIG_DIR:-$HOME/.gemini/antigravity}" "$HOME/.gemini/antigravity-ide" "$HOME/.gemini/antigravity-cli" "${AUGMENT_CONFIG_DIR:-$HOME/.augment}" "${CLINE_CONFIG_DIR:-$HOME/.cline}" "${CODEBUDDY_CONFIG_DIR:-$HOME/.codebuddy}" "${CODEX_HOME:-$HOME/.codex}" "${COPILOT_CONFIG_DIR:-${COPILOT_HOME:-$HOME/.copilot}}" "${CURSOR_CONFIG_DIR:-$HOME/.cursor}" "${HERMES_HOME:-$HOME/.hermes}" "${KILO_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/kilo}" "${KIMI_CONFIG_DIR:-$HOME/.config/agents}" "$HOME/.agents" "${KIMI_CODE_HOME:-$HOME/.kimi-code}" "${OPENCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/opencode}" "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}" "${QWEN_CONFIG_DIR:-$HOME/.qwen}" "${TRAE_CONFIG_DIR:-$HOME/.trae}" "${WINDSURF_CONFIG_DIR:-$HOME/.codeium/windsurf}" "${ZCODE_CONFIG_DIR:-$HOME/.zcode}" "${GROK_AGENTS_HOME:-$HOME/.agents}"; for _h; do _gsd_at "$_h/gsd-core/bin/${_GSD_SHIM_NAME}" && return 0; done; return 1; }; if _gsd_at "${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.claude/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.codex/gsd-core/bin/${_GSD_SHIM_NAME}" || _gsd_main; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif _gsd_homes; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif unset -f gsd_run; _G="$(command -v gsd_run)"; [ -n "$_G" ] && _gsd_id_ok "$_G"; then GSD_TOOLS="$_G"; gsd_run() { "$GSD_TOOLS" "$@"; }; else echo "ERROR: gsd-tools.cjs not found at $GSD_TOOLS and no identity-proving gsd_run is on PATH. Run: npx -y @opengsd/gsd-core@latest --claude --local" >&2; exit 1; fi; GSD_IDENTITY_STATUS=unverified; _gsd_id_ok gsd_run && GSD_IDENTITY_STATUS=ok; export GSD_IDENTITY_STATUS; [ "$GSD_IDENTITY_STATUS" = ok ] || echo "WARNING: \"$GSD_TOOLS\" did not prove it is @opengsd/gsd-core - it is either a different package or an @opengsd/gsd-core older than the runtime-identity verb. See docs/how-to/diagnose-a-foreign-gsd-tools.md" >&2; if [ -n "${CLAUDE_ENV_FILE:-}" ] && [ -n "${GSD_TOOLS:-}" ]; then printf "export PATH='%s':\"\$PATH\"\n" "${GSD_TOOLS%/*}" >> "$CLAUDE_ENV_FILE" 2>/dev/null || true; fi
QUICK_PLAN_PARENT=""
QUICK_PLAN_COMMIT=""
if [ "${USE_WORKTREES}" != "false" ]; then
  COMMIT_DOCS=$(gsd_run query config-get commit_docs --raw 2>/dev/null || echo "true")
  if [ "$COMMIT_DOCS" != "false" ]; then
    # pre-dispatch plan commit — PLAN.md is always in scope. CONTEXT.md/RESEARCH.md
    # join it only when their phase actually ran AND actually produced a file — a
    # mode flag alone is not proof the file exists (#4996). An array (not a
    # space-joined string) keeps each path a single argument under `set -u`
    # word-splitting rules (ShellCheck SC2086).
    QUICK_PREDISPATCH_PATHS=("${QUICK_DIR}/${quick_id}-PLAN.md")
    if [ "${DISCUSS_MODE}" = "true" ] && [ -f "${QUICK_DIR}/${quick_id}-CONTEXT.md" ]; then
      QUICK_PREDISPATCH_PATHS+=("${QUICK_DIR}/${quick_id}-CONTEXT.md")
    fi
    if [ "${RESEARCH_MODE}" = "true" ] && [ -f "${QUICK_DIR}/${quick_id}-RESEARCH.md" ]; then
      QUICK_PREDISPATCH_PATHS+=("${QUICK_DIR}/${quick_id}-RESEARCH.md")
    fi
    # No-op skip if none of the paths is new or edited (idempotent re-runs).
    _QPENDING=""
    for _qp in "${QUICK_PREDISPATCH_PATHS[@]}"; do
      if ! gsd_run vcs tracked --raw 2>/dev/null | grep -qxF "$_qp" \
         || gsd_run vcs changed --raw 2>/dev/null | grep -qxF "$_qp"; then
        _QPENDING=1
      fi
    done
    if [ -z "$_QPENDING" ]; then
      echo "ℹ Pre-dispatch artifact commit skipped (nothing new or edited)"
    else
      # Fossil commit hooks run on every check-in (#2924); there is no bypass.
      gsd_run vcs commit --files "${QUICK_PREDISPATCH_PATHS[@]}" --add-new \
        --message "docs(${quick_id}): pre-dispatch artifacts for ${DESCRIPTION}" >/dev/null \
        || { echo "ERROR: pre-dispatch artifact commit failed — likely a commit hook failure. Fix the hook output above and re-run." >&2; exit 1; }
      QUICK_PLAN_COMMIT=$(gsd_run vcs head --raw)
    fi
  fi
  if [ -z "$QUICK_PLAN_COMMIT" ]; then
    QUICK_PLAN_COMMIT=$(gsd_run vcs head --raw)
  fi
  # #5209: the alternate base is the PLAN commit's immediate parent, read AFTER the
  # commit attempt so it holds whether the planner already committed the plan or this
  # step just did. Empty when docs commits are off and for a root commit.
  if [ "$COMMIT_DOCS" != "false" ]; then
    # Newest check-in that touched the PLAN (fossil finfo lists it newest first).
    _GSD_PLAN_AT=$(fossil finfo --limit 1 -W 0 "${QUICK_DIR}/${quick_id}-PLAN.md" 2>/dev/null | sed -n 's/^[^[]*\[\([0-9a-f]*\)\].*/\1/p' | head -1)
    _GSD_PLAN_AT=$(gsd_run vcs resolve "${_GSD_PLAN_AT:-$QUICK_PLAN_COMMIT}" --raw 2>/dev/null || printf '%s' "$QUICK_PLAN_COMMIT")
    QUICK_PLAN_PARENT=$(fossil info "$_GSD_PLAN_AT" 2>/dev/null | sed -n 's/^parent: *\([0-9a-f]*\).*/\1/p' | head -1)
    # fossil info abbreviates the hash; resolve it to the full check-in id.
    [ -z "$QUICK_PLAN_PARENT" ] || QUICK_PLAN_PARENT=$(gsd_run vcs resolve "$QUICK_PLAN_PARENT" --raw 2>/dev/null || true)
  fi
fi
```
