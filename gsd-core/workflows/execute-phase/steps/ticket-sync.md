# Ticket sync for execute-phase (Fossil tickets)

Keeps the phase's and plans' Fossil tickets in step with execution. The ticket calls are
**advisory**: a failed ticket write prints a warning and execution continues — tickets never
block a wave. Every write passes `--as-agent`. Run each block in the main checkout (the
orchestrator's), never inside an executor checkout. The ticket conventions live in
`gsd-core/references/ticketing.md`.

## Guard (run once, in `initialize`)

```bash
_GSD_SHIM_NAME="gsd-tools.cjs"; _GSD_RUNTIME_ROOT="${RUNTIME_DIR:-$(_r="$(fossil info 2>/dev/null | LC_ALL=C sed -n 's/^local-root: *//p')"; if [ -n "$_r" ]; then printf '%s' "${_r%/}"; else pwd; fi)}"; GSD_TOOLS="${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}"; _gsd_at() { for _p; do if [ -f "$_p" ]; then GSD_TOOLS="$_p"; return 0; fi; done; return 1; }; _gsd_main() { _G="$(LC_ALL=C sed -n 's/^ *"main": *"\(.*\)",\{0,1\}$/\1/p' "$_GSD_RUNTIME_ROOT/.gsd-checkout.json" 2>/dev/null | LC_ALL=C sed 's:\\\\:/:g')"; [ -n "$_G" ] || return 1; for _h in "" /.claude /.codex; do _gsd_at "$_G$_h/gsd-core/bin/$_GSD_SHIM_NAME" && return 0; done; return 1; }; _gsd_id_ok() { case "$("$1" runtime-identity --raw 2>/dev/null || true)" in '{"packageName":"@opengsd/gsd-core"'*'}') return 0;; *) return 1;; esac; }; _gsd_homes() { set -- "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" "${ANTIGRAVITY_CONFIG_DIR:-$HOME/.gemini/antigravity}" "$HOME/.gemini/antigravity-ide" "$HOME/.gemini/antigravity-cli" "${AUGMENT_CONFIG_DIR:-$HOME/.augment}" "${CLINE_CONFIG_DIR:-$HOME/.cline}" "${CODEBUDDY_CONFIG_DIR:-$HOME/.codebuddy}" "${CODEX_HOME:-$HOME/.codex}" "${COPILOT_CONFIG_DIR:-${COPILOT_HOME:-$HOME/.copilot}}" "${CURSOR_CONFIG_DIR:-$HOME/.cursor}" "${HERMES_HOME:-$HOME/.hermes}" "${KILO_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/kilo}" "${KIMI_CONFIG_DIR:-$HOME/.config/agents}" "$HOME/.agents" "${KIMI_CODE_HOME:-$HOME/.kimi-code}" "${OPENCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/opencode}" "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}" "${QWEN_CONFIG_DIR:-$HOME/.qwen}" "${TRAE_CONFIG_DIR:-$HOME/.trae}" "${WINDSURF_CONFIG_DIR:-$HOME/.codeium/windsurf}" "${ZCODE_CONFIG_DIR:-$HOME/.zcode}" "${GROK_AGENTS_HOME:-$HOME/.agents}"; for _h; do _gsd_at "$_h/gsd-core/bin/${_GSD_SHIM_NAME}" && return 0; done; return 1; }; if _gsd_at "${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.claude/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.codex/gsd-core/bin/${_GSD_SHIM_NAME}" || _gsd_main; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif _gsd_homes; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif unset -f gsd_run; _G="$(command -v gsd_run)"; [ -n "$_G" ] && _gsd_id_ok "$_G"; then GSD_TOOLS="$_G"; gsd_run() { "$GSD_TOOLS" "$@"; }; else echo "ERROR: gsd-tools.cjs not found at $GSD_TOOLS and no identity-proving gsd_run is on PATH. Run: npx -y @opengsd/gsd-core@latest --claude --local" >&2; exit 1; fi; GSD_IDENTITY_STATUS=unverified; _gsd_id_ok gsd_run && GSD_IDENTITY_STATUS=ok; export GSD_IDENTITY_STATUS; [ "$GSD_IDENTITY_STATUS" = ok ] || echo "WARNING: \"$GSD_TOOLS\" did not prove it is @opengsd/gsd-core - it is either a different package or an @opengsd/gsd-core older than the runtime-identity verb. See docs/how-to/diagnose-a-foreign-gsd-tools.md" >&2; if [ -n "${CLAUDE_ENV_FILE:-}" ] && [ -n "${GSD_TOOLS:-}" ]; then printf "export PATH='%s':\"\$PATH\"\n" "${GSD_TOOLS%/*}" >> "$CLAUDE_ENV_FILE" 2>/dev/null || true; fi
TICKETS_ON=false
TICKET_CHECK=$(gsd_run tickets check 2>/dev/null) || true
if [ -n "$TICKET_CHECK" ] && [ "$(printf '%s' "$TICKET_CHECK" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write(j&&j.schema&&j.schema.installed!==null&&j.schema.installed!==undefined?"yes":"")}catch{}})')" = yes ]; then
  TICKETS_ON=true
fi
echo "TICKETS_ON=$TICKETS_ON"
```

Shell state does not survive between tool calls: start each later block with the literal
`TICKETS_ON=<value printed here>` and the `gsd_ticket_uuid` definition below.

When `TICKETS_ON` is `false` (no schema installed, or `tickets check` did not answer), skip every
block below **quietly** — at most one line at the end of the phase suggesting `/gsd:tickets`.

Lookup helper — the uuid of the first ticket a `tickets list` query returns (empty when none):

```bash
gsd_ticket_uuid() { gsd_run tickets list "$@" --limit 1 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const t=JSON.parse(s).tickets||[];process.stdout.write(t[0]&&t[0].uuid||"")}catch{}})'; }
```

Never create plan or phase tickets here: plan-phase creates them. A plan without a ticket is
skipped.

## Plan starts (step 3, right after the plan's checkout is created, before its dispatch)

```bash
if [ "$TICKETS_ON" = true ]; then
  PLAN_TICKET=$(gsd_ticket_uuid --plan "{plan_id}")
  [ -n "$PLAN_TICKET" ] && { gsd_run tickets set "$PLAN_TICKET" --status "In Progress" ${CHECKOUT_BRANCH:+--branch "$CHECKOUT_BRANCH"} --as-agent >/dev/null || echo "⚠ ticket update failed for plan {plan_id} (continuing)" >&2; }
  # First plan of the phase: the phase ticket goes In Progress too.
  if [ -z "${PHASE_TICKET_STARTED:-}" ]; then
    PHASE_TICKET=$(gsd_ticket_uuid --kind phase --phase "${PHASE_NUMBER}")
    [ -n "$PHASE_TICKET" ] && gsd_run tickets set "$PHASE_TICKET" --status "In Progress" --as-agent >/dev/null 2>&1 || true
    PHASE_TICKET_STARTED=1
  fi
fi
```

A sequential plan has no executor branch: `CHECKOUT_BRANCH` is empty and `--branch` is left out.

## Plan is blocked (step 4/5 failure handling, a FATAL / exit 42, a checkpoint the user must clear, or a merge conflict)

```bash
if [ "$TICKETS_ON" = true ]; then
  PLAN_TICKET=$(gsd_ticket_uuid --plan "{plan_id}")
  [ -n "$PLAN_TICKET" ] && { gsd_run tickets set "$PLAN_TICKET" --status Blocked --comment "{one-line reason}" --as-agent >/dev/null || echo "⚠ ticket update failed for plan {plan_id} (continuing)" >&2; }
fi
```

## After the merge (step 5.5, once `gsd_run checkout cleanup-wave` succeeded; sequential plans after their SUMMARY commit)

For every plan the wave completed, record the check-in that carries its work (the merge
check-in in the main checkout; for a sequential plan, its last commit):

```bash
if [ "$TICKETS_ON" = true ]; then
  MERGE_CHECKIN=$(gsd_run vcs head --raw 2>/dev/null)
  for plan_id in {completed_plan_ids}; do
    PLAN_TICKET=$(gsd_ticket_uuid --plan "$plan_id")
    [ -n "$PLAN_TICKET" ] || continue
    gsd_run tickets set "$PLAN_TICKET" --status Review ${MERGE_CHECKIN:+--checkin "$MERGE_CHECKIN"} \
      --comment "Summary: GSD/phases/{phase_dir_name}/${plan_id}-SUMMARY" --as-agent >/dev/null \
      || echo "⚠ ticket update failed for plan $plan_id (continuing)" >&2
  done
fi
```

## All plans merged (aggregate_results, when every plan of the phase has a SUMMARY)

```bash
if [ "$TICKETS_ON" = true ]; then
  PHASE_TICKET=$(gsd_ticket_uuid --kind phase --phase "${PHASE_NUMBER}")
  [ -n "$PHASE_TICKET" ] && { gsd_run tickets set "$PHASE_TICKET" --status Review --as-agent >/dev/null || echo "⚠ phase ticket update failed (continuing)" >&2; }
fi
```
