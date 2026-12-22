# ship: merge, sync and ticket steps

Loaded by `ship.md` steps `merge_to_trunk`, `sync` and `record_ticket`. Variables (`CURRENT_BRANCH`, `BASE_BRANCH`, `SHIP_MODE`, `SHIP_NOTE`, `REMOTE_URL`, `PHASE_TICKET`, `COMMIT_COUNT`) come from the earlier ship steps.

## merge_to_trunk

Only in `SHIP_MODE=merge`. Merge the work branch into `${BASE_BRANCH}`, using the ship note as the merge check-in comment:

```bash
_GSD_SHIM_NAME="gsd-tools.cjs"; _GSD_RUNTIME_ROOT="${RUNTIME_DIR:-$(_r="$(fossil info 2>/dev/null | LC_ALL=C sed -n 's/^local-root: *//p')"; if [ -n "$_r" ]; then printf '%s' "${_r%/}"; else pwd; fi)}"; GSD_TOOLS="${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}"; _gsd_at() { for _p; do if [ -f "$_p" ]; then GSD_TOOLS="$_p"; return 0; fi; done; return 1; }; _gsd_main() { _G="$(LC_ALL=C sed -n 's/^ *"main": *"\(.*\)",\{0,1\}$/\1/p' "$_GSD_RUNTIME_ROOT/.gsd-checkout.json" 2>/dev/null | LC_ALL=C sed 's:\\\\:/:g')"; [ -n "$_G" ] || return 1; for _h in "" /.claude /.codex; do _gsd_at "$_G$_h/gsd-core/bin/$_GSD_SHIM_NAME" && return 0; done; return 1; }; _gsd_id_ok() { case "$("$1" runtime-identity --raw 2>/dev/null || true)" in '{"packageName":"@opengsd/gsd-core"'*'}') return 0;; *) return 1;; esac; }; _gsd_homes() { set -- "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" "${ANTIGRAVITY_CONFIG_DIR:-$HOME/.gemini/antigravity}" "$HOME/.gemini/antigravity-ide" "$HOME/.gemini/antigravity-cli" "${AUGMENT_CONFIG_DIR:-$HOME/.augment}" "${CLINE_CONFIG_DIR:-$HOME/.cline}" "${CODEBUDDY_CONFIG_DIR:-$HOME/.codebuddy}" "${CODEX_HOME:-$HOME/.codex}" "${COPILOT_CONFIG_DIR:-${COPILOT_HOME:-$HOME/.copilot}}" "${CURSOR_CONFIG_DIR:-$HOME/.cursor}" "${HERMES_HOME:-$HOME/.hermes}" "${KILO_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/kilo}" "${KIMI_CONFIG_DIR:-$HOME/.config/agents}" "$HOME/.agents" "${KIMI_CODE_HOME:-$HOME/.kimi-code}" "${OPENCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/opencode}" "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}" "${QWEN_CONFIG_DIR:-$HOME/.qwen}" "${TRAE_CONFIG_DIR:-$HOME/.trae}" "${WINDSURF_CONFIG_DIR:-$HOME/.codeium/windsurf}" "${ZCODE_CONFIG_DIR:-$HOME/.zcode}" "${GROK_AGENTS_HOME:-$HOME/.agents}"; for _h; do _gsd_at "$_h/gsd-core/bin/${_GSD_SHIM_NAME}" && return 0; done; return 1; }; if _gsd_at "${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.claude/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.codex/gsd-core/bin/${_GSD_SHIM_NAME}" || _gsd_main; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif _gsd_homes; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif unset -f gsd_run; _G="$(command -v gsd_run)"; [ -n "$_G" ] && _gsd_id_ok "$_G"; then GSD_TOOLS="$_G"; gsd_run() { "$GSD_TOOLS" "$@"; }; else echo "ERROR: gsd-tools.cjs not found at $GSD_TOOLS and no identity-proving gsd_run is on PATH. Run: npx -y @opengsd/gsd-core@latest --claude --local" >&2; exit 1; fi; GSD_IDENTITY_STATUS=unverified; _gsd_id_ok gsd_run && GSD_IDENTITY_STATUS=ok; export GSD_IDENTITY_STATUS; [ "$GSD_IDENTITY_STATUS" = ok ] || echo "WARNING: \"$GSD_TOOLS\" did not prove it is @opengsd/gsd-core - it is either a different package or an @opengsd/gsd-core older than the runtime-identity verb. See docs/how-to/diagnose-a-foreign-gsd-tools.md" >&2; if [ -n "${CLAUDE_ENV_FILE:-}" ] && [ -n "${GSD_TOOLS:-}" ]; then printf "export PATH='%s':\"\$PATH\"\n" "${GSD_TOOLS%/*}" >> "$CLAUDE_ENV_FILE" 2>/dev/null || true; fi
SHIP_NOTE_FILE=$(mktemp "${TMPDIR:-/tmp}/gsd-ship-note-XXXXXX") || exit 1
trap 'rm -f "${SHIP_NOTE_FILE:-}"' EXIT
printf '%s\n' "${SHIP_NOTE}" > "${SHIP_NOTE_FILE}"
case "$CURRENT_BRANCH" in
  gsd/*)
    # GSD branches (executor and phase branches) go through the checkout verb: it moves the
    # main checkout to the default branch, merges, commits, and stops on conflicts.
    MERGE_JSON=$(gsd_run checkout merge --branch "${CURRENT_BRANCH}" --message "$(cat "${SHIP_NOTE_FILE}")") || MERGE_FAILED=1
    ;;
  *)
    gsd_run vcs update "${BASE_BRANCH}" && fossil merge "${CURRENT_BRANCH}" && \
      MERGE_JSON=$(gsd_run vcs commit-merge --message "$(cat "${SHIP_NOTE_FILE}")") || MERGE_FAILED=1
    ;;
esac
```

If the merge failed:
- `checkout merge` reports `reason` (`main_checkout_dirty`, `merge_conflict` with `conflicts`, ...) and has already reverted an uncommitted merge. Show the reason and the conflicting files and STOP. Never resolve conflicts silently.
- For a non-GSD branch: run `fossil changes --conflict` to list the conflicts, then `gsd_run vcs revert --all` to abandon the uncommitted merge and `gsd_run vcs update "${CURRENT_BRANCH}"` to return to the branch. Tell the user to merge by hand (`fossil merge`, fix, `gsd_run vcs commit-merge`) and re-run `/gsd:ship`.

On success, `MERGE_CHECKIN` is the `checkin`/`id` field of `MERGE_JSON`. Report: "Merged `{CURRENT_BRANCH}` into `${BASE_BRANCH}` as {MERGE_CHECKIN} ({COMMIT_COUNT} check-ins)". The branch stays open; close it afterwards with `fossil branch close {CURRENT_BRANCH}` if the user wants it gone from the active list.

## sync

Push the result to the remote, when one is configured:

```bash
if [ -n "$REMOTE_URL" ]; then
  gsd_run vcs sync || echo "⚠ sync: fossil sync failed — the merge is committed locally; rerun 'gsd_run vcs sync' (or 'fossil sync') once the remote is reachable."
else
  echo "No remote configured — shipped locally only."
fi
```

`fossil sync` pushes and pulls every branch, tag and ticket change in one exchange; there is no per-branch push. A sync failure never undoes the local merge.

## record_ticket

Only when the preflight found `PHASE_TICKET`. Record the ship on the phase ticket (status stays as verify-work left it; ship adds the merge check-in and the note):

```bash
gsd_run tickets set "${PHASE_TICKET}" --checkin "${MERGE_CHECKIN:-$(gsd_run vcs head --raw)}" --branch "${CURRENT_BRANCH}" --comment "$(cat "${SHIP_NOTE_FILE}")" --as-agent \
  || echo "⚠ record_ticket: could not update ticket ${PHASE_TICKET} — record the ship by hand."
```

Best-effort: a ticket failure never blocks or undoes the ship. With `REMOTE_URL` set, run `gsd_run vcs sync` once more afterwards so the ticket change reaches the remote.
