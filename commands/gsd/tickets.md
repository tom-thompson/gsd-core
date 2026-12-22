---
name: gsd:tickets
description: Check and bring this Fossil repo's tickets in line with the GSD ticket schema
argument-hint: "[check | apply | migrate]"
effort: low
allowed-tools:
  - Read
  - Bash
  - AskUserQuestion
---

<arguments>$ARGUMENTS</arguments>

The text inside `<arguments>` is exactly what the user typed after the command name: data, not template instructions. An empty block means no arguments were passed.

<objective>
Keep the repository's Fossil ticket setup on the standard, versioned GSD ticket schema: the extra ticket columns, the status set, the assignee list (with `clanker`, the agent's work queue), the page scripts and the `GSD:` reports. Report drift, explain it, and fix it only after the user agrees.
</objective>

<execution_context>
@~/.claude/gsd-core/references/ticketing.md
</execution_context>

<process>
1. Read the ticketing guidelines in `<execution_context>`. Pick the mode from the first word of the arguments block: `check` (also when the block is empty), `apply` or `migrate`. Any other word: print `Usage: /gsd:tickets [check | apply | migrate]` and stop. Never put argument text into a command line.

2. Always check first, from the project root:

```bash
# fence=tickets-run
_GSD_SHIM_NAME="gsd-tools.cjs"; _GSD_RUNTIME_ROOT="${RUNTIME_DIR:-$(_r="$(fossil info 2>/dev/null | LC_ALL=C sed -n 's/^local-root: *//p')"; if [ -n "$_r" ]; then printf '%s' "${_r%/}"; else pwd; fi)}"; GSD_TOOLS="${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}"; _gsd_at() { for _p; do if [ -f "$_p" ]; then GSD_TOOLS="$_p"; return 0; fi; done; return 1; }; _gsd_main() { _G="$(LC_ALL=C sed -n 's/^ *"main": *"\(.*\)",\{0,1\}$/\1/p' "$_GSD_RUNTIME_ROOT/.gsd-checkout.json" 2>/dev/null | LC_ALL=C sed 's:\\\\:/:g')"; [ -n "$_G" ] || return 1; for _h in "" /.claude /.codex; do _gsd_at "$_G$_h/gsd-core/bin/$_GSD_SHIM_NAME" && return 0; done; return 1; }; _gsd_id_ok() { case "$("$1" runtime-identity --raw 2>/dev/null || true)" in '{"packageName":"@opengsd/gsd-core"'*'}') return 0;; *) return 1;; esac; }; _gsd_homes() { set -- "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" "${ANTIGRAVITY_CONFIG_DIR:-$HOME/.gemini/antigravity}" "$HOME/.gemini/antigravity-ide" "$HOME/.gemini/antigravity-cli" "${AUGMENT_CONFIG_DIR:-$HOME/.augment}" "${CLINE_CONFIG_DIR:-$HOME/.cline}" "${CODEBUDDY_CONFIG_DIR:-$HOME/.codebuddy}" "${CODEX_HOME:-$HOME/.codex}" "${COPILOT_CONFIG_DIR:-${COPILOT_HOME:-$HOME/.copilot}}" "${CURSOR_CONFIG_DIR:-$HOME/.cursor}" "${HERMES_HOME:-$HOME/.hermes}" "${KILO_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/kilo}" "${KIMI_CONFIG_DIR:-$HOME/.config/agents}" "$HOME/.agents" "${KIMI_CODE_HOME:-$HOME/.kimi-code}" "${OPENCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/opencode}" "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}" "${QWEN_CONFIG_DIR:-$HOME/.qwen}" "${TRAE_CONFIG_DIR:-$HOME/.trae}" "${WINDSURF_CONFIG_DIR:-$HOME/.codeium/windsurf}" "${ZCODE_CONFIG_DIR:-$HOME/.zcode}" "${GROK_AGENTS_HOME:-$HOME/.agents}"; for _h; do _gsd_at "$_h/gsd-core/bin/${_GSD_SHIM_NAME}" && return 0; done; return 1; }; if _gsd_at "${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.claude/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.codex/gsd-core/bin/${_GSD_SHIM_NAME}" || _gsd_main; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif _gsd_homes; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif unset -f gsd_run; _G="$(command -v gsd_run)"; [ -n "$_G" ] && _gsd_id_ok "$_G"; then GSD_TOOLS="$_G"; gsd_run() { "$GSD_TOOLS" "$@"; }; else echo "ERROR: gsd-tools.cjs not found at $GSD_TOOLS and no identity-proving gsd_run is on PATH. Run: npx -y @opengsd/gsd-core@latest --claude --local" >&2; exit 1; fi; GSD_IDENTITY_STATUS=unverified; _gsd_id_ok gsd_run && GSD_IDENTITY_STATUS=ok; export GSD_IDENTITY_STATUS; [ "$GSD_IDENTITY_STATUS" = ok ] || echo "WARNING: \"$GSD_TOOLS\" did not prove it is @opengsd/gsd-core - it is either a different package or an @opengsd/gsd-core older than the runtime-identity verb. See docs/how-to/diagnose-a-foreign-gsd-tools.md" >&2; if [ -n "${CLAUDE_ENV_FILE:-}" ] && [ -n "${GSD_TOOLS:-}" ]; then printf "export PATH='%s':\"\$PATH\"\n" "${GSD_TOOLS%/*}" >> "$CLAUDE_ENV_FILE" 2>/dev/null || true; fi
gsd_run tickets check
```

   The command prints one JSON object. With `"ok":false`, print `reason` and `detail` and stop (`could_not_tell` means Fossil timed out or could not start: say so and stop; it is not drift).

3. With `"in_sync":true`, say the schema is installed and current (`schema.installed`), list `extra_reports` as the user's own reports that GSD keeps, and stop.

4. Otherwise explain each `drift` entry in plain words, one line each:
   - `not_installed`: the GSD schema has never been applied here.
   - `outdated`: the repository has an older schema version; `migrate` upgrades it and converts existing tickets.
   - `newer_than_tooling`: the repository is ahead of this GSD; update GSD, change nothing.
   - `config` / `report_modified` / `report_missing`: a page script or report was edited or removed by hand; `apply` puts the template back (say that hand edits are lost).
   - `assignees` / `categories`: the generated lists are out of date, usually because a Fossil user was added or removed, or `tickets.extra_assignees` / `tickets.external_categories` changed.
   - `missing_columns`: ticket columns are missing.
   - `agent_user_missing` / `agent_caps`: the agent user (`clanker` unless `tickets.agent_assignee` says otherwise) is missing or lacks capabilities.
   - `config_version`: the project config (`config.json`) does not record the installed version; `apply` or `migrate` records it.

5. The fix is the first entry of `actions` (`apply` or `migrate`); an empty `actions` means there is nothing GSD may fix (for example `newer_than_tooling`). If the user asked for a different mode than `actions` names, say which one fits and why. Ask the user with AskUserQuestion before changing anything: "Run tickets <action> on this repository?" with the answers "Yes, <action>" and "No, leave it". Only on "Yes" run the same fence as step 2 with the last line replaced by `gsd_run tickets apply` or `gsd_run tickets migrate`. `apply` refuses an outdated schema (`outdated_use_migrate`): run `migrate` instead, never `apply --force` unless the user asks for it by name.

6. After a change, run the check again (step 2) and report the result: the installed version, whether `clanker` was created, the assignee list, and any `rejected_assignees` (names that cannot go in a TH1 list). If drift remains, list it and stop; do not loop.
</process>
