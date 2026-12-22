<purpose>
Safe Fossil revert workflow. Rolls back GSD phase or plan check-ins selected within the phase directory's own check-in window with dependency checks and a confirmation gate. Uses `fossil merge --backout` plus one new check-in (NEVER `fossil revert` of committed work, never history rewriting) to preserve history.
</purpose>

<required_reading>
@~/.claude/gsd-core/references/ui-brand.md
@~/.claude/gsd-core/references/gate-prompts.md
</required_reading>

<process>
```bash
_GSD_SHIM_NAME="gsd-tools.cjs"; _GSD_RUNTIME_ROOT="${RUNTIME_DIR:-$(_r="$(fossil info 2>/dev/null | LC_ALL=C sed -n 's/^local-root: *//p')"; if [ -n "$_r" ]; then printf '%s' "${_r%/}"; else pwd; fi)}"; GSD_TOOLS="${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}"; _gsd_at() { for _p; do if [ -f "$_p" ]; then GSD_TOOLS="$_p"; return 0; fi; done; return 1; }; _gsd_main() { _G="$(LC_ALL=C sed -n 's/^ *"main": *"\(.*\)",\{0,1\}$/\1/p' "$_GSD_RUNTIME_ROOT/.gsd-checkout.json" 2>/dev/null | LC_ALL=C sed 's:\\\\:/:g')"; [ -n "$_G" ] || return 1; for _h in "" /.claude /.codex; do _gsd_at "$_G$_h/gsd-core/bin/$_GSD_SHIM_NAME" && return 0; done; return 1; }; _gsd_id_ok() { case "$("$1" runtime-identity --raw 2>/dev/null || true)" in '{"packageName":"@opengsd/gsd-core"'*'}') return 0;; *) return 1;; esac; }; _gsd_homes() { set -- "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" "${ANTIGRAVITY_CONFIG_DIR:-$HOME/.gemini/antigravity}" "$HOME/.gemini/antigravity-ide" "$HOME/.gemini/antigravity-cli" "${AUGMENT_CONFIG_DIR:-$HOME/.augment}" "${CLINE_CONFIG_DIR:-$HOME/.cline}" "${CODEBUDDY_CONFIG_DIR:-$HOME/.codebuddy}" "${CODEX_HOME:-$HOME/.codex}" "${COPILOT_CONFIG_DIR:-${COPILOT_HOME:-$HOME/.copilot}}" "${CURSOR_CONFIG_DIR:-$HOME/.cursor}" "${HERMES_HOME:-$HOME/.hermes}" "${KILO_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/kilo}" "${KIMI_CONFIG_DIR:-$HOME/.config/agents}" "$HOME/.agents" "${KIMI_CODE_HOME:-$HOME/.kimi-code}" "${OPENCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/opencode}" "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}" "${QWEN_CONFIG_DIR:-$HOME/.qwen}" "${TRAE_CONFIG_DIR:-$HOME/.trae}" "${WINDSURF_CONFIG_DIR:-$HOME/.codeium/windsurf}" "${ZCODE_CONFIG_DIR:-$HOME/.zcode}" "${GROK_AGENTS_HOME:-$HOME/.agents}"; for _h; do _gsd_at "$_h/gsd-core/bin/${_GSD_SHIM_NAME}" && return 0; done; return 1; }; if _gsd_at "${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.claude/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.codex/gsd-core/bin/${_GSD_SHIM_NAME}" || _gsd_main; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif _gsd_homes; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif unset -f gsd_run; _G="$(command -v gsd_run)"; [ -n "$_G" ] && _gsd_id_ok "$_G"; then GSD_TOOLS="$_G"; gsd_run() { "$GSD_TOOLS" "$@"; }; else echo "ERROR: gsd-tools.cjs not found at $GSD_TOOLS and no identity-proving gsd_run is on PATH. Run: npx -y @opengsd/gsd-core@latest --claude --local" >&2; exit 1; fi; GSD_IDENTITY_STATUS=unverified; _gsd_id_ok gsd_run && GSD_IDENTITY_STATUS=ok; export GSD_IDENTITY_STATUS; [ "$GSD_IDENTITY_STATUS" = ok ] || echo "WARNING: \"$GSD_TOOLS\" did not prove it is @opengsd/gsd-core - it is either a different package or an @opengsd/gsd-core older than the runtime-identity verb. See docs/how-to/diagnose-a-foreign-gsd-tools.md" >&2; if [ -n "${CLAUDE_ENV_FILE:-}" ] && [ -n "${GSD_TOOLS:-}" ]; then printf "export PATH='%s':\"\$PATH\"\n" "${GSD_TOOLS%/*}" >> "$CLAUDE_ENV_FILE" 2>/dev/null || true; fi
RESPONSE_LANGUAGE=$(gsd_run query config-get response_language --raw --default "" 2>/dev/null || echo "")
```

**If `response_language` is set:** All user-facing output of this workflow — narration between tool calls, status updates, progress notes, findings, questions, prompts, and explanations — MUST be presented in `{response_language}`. Technical terms, code, file paths, and subagent prompts stay in English — only user-facing output is translated.

<step name="banner" priority="first">
Display the stage banner:

```
### GSD ► UNDO
```
</step>

<step name="parse_arguments">
Parse $ARGUMENTS for the undo mode:

- `--last N` → MODE=last, COUNT=N (integer, default 10 if N missing)
- `--phase NN` → MODE=phase, TARGET_PHASE=NN (two-digit phase number)
- `--plan NN-MM` → MODE=plan, TARGET_PLAN=NN-MM (phase-plan ID)

If no valid argument is provided, display usage and exit:

```
Usage: /gsd:undo --last N | --phase NN | --plan NN-MM

Modes:
  --last N      Show last N GSD commits for interactive selection
  --phase NN    Revert all commits for phase NN
  --plan NN-MM  Revert all commits for plan NN-MM

Examples:
  /gsd:undo --last 5
  /gsd:undo --phase 03
  /gsd:undo --plan 03-02
```
</step>

<step name="gather_commits">
Based on MODE, gather candidate commits.

**MODE=last:**

Run:
```bash
gsd_run vcs log --limit ${COUNT} --raw
```

Each line is `<check-in id> <date> <time> <user> [<branch>] <subject>`. Skip merge check-ins (a `checkout merge` subject such as `Merge gsd/...`). Filter for GSD conventional commits matching `type(scope): message` pattern (e.g., `feat(04-01):`, `docs(03):`, `fix(02-03):`).

Display a numbered list of matching commits:
```
Recent GSD commits:
  1. abc1234567 feat(04-01): implement auth endpoint
  2. def5678901 docs(03-02): complete plan summary
  3. 0129abcdef fix(02-03): correct validation logic
```

**Text mode (`workflow.text_mode: true` in config or `--text` flag):** Set `TEXT_MODE=true` if `--text` is present in `$ARGUMENTS` OR `text_mode` from init JSON is `true`. When TEXT_MODE is active, replace every `AskUserQuestion` call with a plain-text numbered list and ask the user to type their choice number. This is required for non-Claude runtimes (OpenAI Codex, Antigravity, etc.) where `AskUserQuestion` is not available.
Use AskUserQuestion to ask:
- question: "Which commits to revert? Enter numbers (e.g., 1,3) or 'all'"
- header: "Select"

Parse the user's selection into COMMITS list.

---

**MODE=phase:**

Resolve the phase's own directory, then anchor the selection window on it. `find-phase`
resolves through `planningDir`, so under an active workstream this is that workstream's
phase directory — not the root's same-numbered one.

```bash
PHASE_DIR=$(gsd_run query find-phase "${TARGET_PHASE}" --raw 2>/dev/null)
# find-phase answers relative to the PROJECT ROOT -- gsd-tools resolves it before dispatch --
# not to this shell's cwd. Fossil resolves the repository from the checkout it runs in, and the
# phase-directory queries below name check-in file paths relative to the checkout root, so they
# run FROM the root: take it from the same owner. Unresolved, `.` keeps the behaviour at the
# root. A root in a DIFFERENT repository from this shell's is refused below, never used.
PROJECT_ROOT=$(gsd_run query planning inspect --pick generated_from.cwd --raw 2>/dev/null)
```

If `PHASE_DIR` is empty, the phase does not exist in the active scope:
```
Phase ${TARGET_PHASE} not found in the active planning scope. Nothing to revert.
```
Exit cleanly — do NOT fall back to an unbounded search.

**Refuse an ARCHIVED resolution — it selects the wrong milestone, not merely too few
commits.** `find-phase` searches the live `phases/` directory first, then every
`milestones/v<X.Y>-phases/` directory in ascending version order, and its ambiguity check
is scoped to a *single* directory — it does not span them (`cmdFindPhase`, `src/phase.cts`:
the `matches.length > 1` test sits inside the per-`searchDir` loop). A phase number that is
not live therefore resolves **silently to the oldest archived milestone that has one**,
with no warning. Anchoring there is wrong in both directions at once: the oldest commit
adding that path is the archival **move**, so the phase's real work predates the window and
falls outside it, while the window runs forward from that archival through every later
milestone — where the subject grep matches *their* same-numbered phase. Driven on a
two-archived-milestone fixture, `--phase 03` selected v2.0's `feat(03-01): add search index`
and excluded v1.0's own `feat(03-01): implement auth endpoint`. Feeding that to
`fossil merge --backout` is the cross-milestone contamination this workflow exists to close, so it
fails closed.

**Two archive layouts exist, and `find-phase` searches only one of them.** The phase locator
(`listArchiveVersionDirs`, `src/phase-locator.cts`) enumerates both the flat
`milestones/v<X.Y>-phases/<phase>/` archive and the workstream archive
`milestones/ws-<name>-<date>/phases/<phase>/` that `workstream complete` writes. `cmdFindPhase`
builds its own search list and admits only the first (`/^v\d+.*-phases$/`), so a phase that lives
*only* in a `ws-*` archive resolves to nothing today and the not-found rule above fails closed.
The refusal below still names both layouts, so it keeps holding if `find-phase` is ever taught the
second one:

```bash
# Match the ARCHIVE LAYOUTS, never the bare token `milestones`. A bare `*/milestones/*`
# REFUSES A LIVE PHASE whenever a workstream or project is itself named `milestones`
# (driven: GSD_WORKSTREAM=milestones resolves `.planning/workstreams/milestones/phases/03-live`,
# which that pattern classifies as archived). The two shapes are the locator's two:
# `v<X.Y>-phases/<phase>` and `ws-<name>-<date>/phases/<phase>`. Blanking PHASE_DIR is
# deliberate: the fail-closed rule below then also holds, so no path reaches selection even if
# this refusal's prose is not honored.
PHASE_DIR_ARCHIVED=""
case "${PHASE_DIR}" in
  */milestones/v[0-9]*-phases/*|milestones/v[0-9]*-phases/*|*/milestones/ws-*/phases/*|milestones/ws-*/phases/*)
    PHASE_DIR_ARCHIVED="${PHASE_DIR}"; PHASE_DIR="" ;;
esac
# The phase directory must live in the SAME repository as the check-ins this workflow reverts. In a
# `sub_repos` project, .planning/ sits in a parent repository and the code in child ones; from a
# child, PROJECT_ROOT is the parent, and an anchor read there is a check-in the child has never seen.
# Compare the Fossil PROJECT CODES; a different one refuses. The project code identifies the
# repository, not the checkout: an executor checkout opened on the same repository file (and any
# clone of it) shares the main checkout's code, so its planning is not refused.
PHASE_DIR_FOREIGN=""
if [ -n "${PHASE_DIR}" ] && [ -n "${PROJECT_ROOT}" ]; then
  _pc_here=$(fossil info 2>/dev/null | LC_ALL=C sed -n 's/^project-code: *//p') || _pc_here=""
  _pc_root=$(cd "${PROJECT_ROOT}" 2>/dev/null && fossil info 2>/dev/null | LC_ALL=C sed -n 's/^project-code: *//p') || _pc_root=""
  if [ -z "$_pc_here" ] || [ "$_pc_here" != "$_pc_root" ]; then
    PHASE_DIR_FOREIGN="${PROJECT_ROOT}"; PHASE_DIR=""
  fi
fi
# The phase path is spliced into a Fossil SQL GLOB below: a path holding a quote or a glob
# character is refused (blanked) rather than escaped, so the fail-closed rule holds.
case "${PHASE_DIR}" in *"'"*|*'*'*|*'?'*|*'['*) PHASE_DIR="" ;; esac
# A LIVE path can still be a previous occupant's. The anchor counts only files ADDED at this
# path (a rename into it is not an add), so re-creating a literal directory that an earlier
# milestone or workstream used anchors on the EARLIER occupant's add. Nothing is under milestones/
# to refuse -- find-phase returned the live dir -- so ask the question the anchor depends on
# instead: did this exact path go EMPTY somewhere in the repository's history and come back?
# Fossil history owns that answer for every way a path can be vacated -- a flat milestone archive,
# `workstream complete` moving the workstream into milestones/ws-<name>-<date>/, a removed phase
# re-added under the same slug -- where a layout glob answers only for the layouts it spells. The
# candidates are check-ins that deleted a file under the path (`mlink.fid=0`) or renamed one out of
# it (`mlink.pfnid` under it, new name outside); `fossil ls -r` at that check-in is what separates
# "the directory went away" from an ordinary deleted plan file.
PHASE_DIR_REUSED=""; PHASE_DIR_LIVE=""
if [ -n "${PHASE_DIR}" ]; then
  for _c in $(cd "${PROJECT_ROOT:-.}" && fossil sql "SELECT DISTINCT b.uuid FROM mlink m JOIN blob b ON b.rid=m.mid WHERE (m.fid=0 AND m.fnid IN (SELECT fnid FROM filename WHERE name GLOB '${PHASE_DIR}/*')) OR (m.pfnid IN (SELECT fnid FROM filename WHERE name GLOB '${PHASE_DIR}/*') AND m.fnid NOT IN (SELECT fnid FROM filename WHERE name GLOB '${PHASE_DIR}/*'))" 2>/dev/null | tr -d '\r'); do
    if [ -z "$(cd "${PROJECT_ROOT:-.}" && fossil ls -r "$_c" "${PHASE_DIR}" 2>/dev/null)" ]; then
      PHASE_DIR_LIVE="${PHASE_DIR}"; PHASE_DIR_REUSED="$_c"; PHASE_DIR=""; break
    fi
  done
fi
```

If `PHASE_DIR_ARCHIVED` is non-empty, stop — this message, not the not-found one:
```
Phase ${TARGET_PHASE} resolves to an ARCHIVED milestone directory (${PHASE_DIR_ARCHIVED}).
Refusing: the anchor there is the archival commit, so the window would span later
milestones and select their same-numbered phase instead of this one.
Use /gsd:undo --last N and select commits explicitly.
```
If `PHASE_DIR_FOREIGN` is non-empty, stop with its own message:
```
Phase ${TARGET_PHASE} is planned in the repository at ${PHASE_DIR_FOREIGN}, not the one this
command is running in. Refusing: that repository's history cannot bound commits in this one.
Use /gsd:undo --last N here and select commits explicitly.
```
And if `PHASE_DIR_REUSED` is non-empty, stop with its own message:
```
Phase ${TARGET_PHASE} resolves to ${PHASE_DIR_LIVE}, but that path was emptied by commit
${PHASE_DIR_REUSED} and re-created later. Refusing: the first commit adding this path belongs
to the earlier occupant, so the window would open there and select its commits too.
Use /gsd:undo --last N and select commits explicitly.
```
Exit cleanly in every case.

Derive the selection window from `PHASE_DIR` (the `#3995` anchor, shared with
`code-review.md`): the window opens AT the first check-in that added anything under the
phase's own directory (included) and closes at the current check-in.

```bash
PHASE_START=$(cd "${PROJECT_ROOT:-.}" && [ -n "${PHASE_DIR}" ] && fossil sql "SELECT b.uuid FROM mlink m JOIN filename f ON f.fnid=m.fnid JOIN blob b ON b.rid=m.mid JOIN event e ON e.objid=m.mid WHERE m.pid=0 AND m.fid>0 AND f.name GLOB '${PHASE_DIR}/*' ORDER BY e.mtime ASC LIMIT 1" 2>/dev/null | tr -d '\r')
# Only a check-in in the current check-in's own history may anchor. One from another repository
# does not resolve here; one from another checkout's branch that this checkout does not contain
# bounds nothing on this branch.
if [ -n "$PHASE_START" ] && [ "$(gsd_run vcs is-ancestor "$PHASE_START" current --raw 2>/dev/null)" != "true" ]; then PHASE_START=""; fi
UNDO_RANGE=""
# The range's FROM end is INCLUDED (select-revert-commits / `vcs range` semantics), so PHASE_START
# itself stays selectable -- also when it is the repository's first check-in, which has no parent.
[ -n "$PHASE_START" ] && UNDO_RANGE="${PHASE_START}..current"
```

**Fail closed when no anchor resolves.** If `UNDO_RANGE` is empty, stop:
```
Cannot determine a reliable commit window for phase ${TARGET_PHASE} (no commit adds ${PHASE_DIR}).
Re-run with /gsd:undo --last N and select commits explicitly.
```
Exit cleanly. An unbounded repository-wide search is never the fallback — that is the
defect this anchor replaces.

Select within the window. **No widening:** only check-ins in the current check-in's own
history may be reverted, because backing out a check-in that is not in the current branch's
history applies a change the branch never received.

**Selection is a structural parse, not a substring grep (#4661).** The old
`grep -E "\(0*${TARGET_PHASE}(-[0-9]+)?\):"` interpolated the id straight into a live ERE
(`.`/`+` in the id became wildcard/quantifier metacharacters), was unanchored (a commit that
only MENTIONED a scope was wrongly selected as a DECLARATION of it), and disagreed with
plan mode's own grep on a breaking-change subject (`feat(03-01)!: ...`). `select-revert-commits`
closes all three: it validates `${TARGET_PHASE}` (refusing before any fossil command runs on an
invalid id), then parses each candidate commit's subject through the SAME anchored
`type(scope)!:` conventional-commit header the changelog/PR-title gate uses and compares the
DECLARED scope to `${TARGET_PHASE}` by exact string equality — plus a `${TARGET_PHASE}-` prefix,
so a plan-scoped commit within this phase still selects, matching the old grep's `-NN` tolerance.
It also zero-pads a plain unpadded `${TARGET_PHASE}` (e.g. `3` → `03`) before comparing, matching
the old grep's `0*` tolerance for a digit-first id — never for a letter-first custom id
(`PROJ-42`), where zero-padding would strip the meaningful prefix instead of matching it.

```bash
COMMITS=$(gsd_run query select-revert-commits --phase "${TARGET_PHASE}" --range "${UNDO_RANGE}" --raw || true)
```

Use matching commits as COMMITS.

**Report truncation, never truncate silently.** If the selection exceeds 50 commits, show
the count and stop rather than capping — a partial phase revert leaves a worse tree state
than either reverting the phase or not:
```
Phase ${TARGET_PHASE} selects ${N} commits (>50). Refusing to revert a partial phase.
Use /gsd:undo --plan NN-MM per plan, or /gsd:undo --last N.
```

---

**MODE=plan:**

Extract the phase number from `TARGET_PLAN` (the `NN` of `NN-MM`) and derive the same
window from that phase's own directory — a plan number is unique within its phase, and a
phase number only within its milestone and workstream.

```bash
PLAN_PHASE="${TARGET_PLAN%%-*}"
PHASE_DIR=$(gsd_run query find-phase "${PLAN_PHASE}" --raw 2>/dev/null)
# Project-root-relative, exactly as in MODE=phase: path-scoped fossil queries run from the root.
PROJECT_ROOT=$(gsd_run query planning inspect --pick generated_from.cwd --raw 2>/dev/null)
# Same archived-resolution refusal as MODE=phase, and for the same reason — an archived
# anchor selects a LATER milestone's same-numbered phase. Blanking PHASE_DIR keeps the
# fail-closed rule below load-bearing.
PHASE_DIR_ARCHIVED=""
case "${PHASE_DIR}" in
  */milestones/v[0-9]*-phases/*|milestones/v[0-9]*-phases/*|*/milestones/ws-*/phases/*|milestones/ws-*/phases/*)
    PHASE_DIR_ARCHIVED="${PHASE_DIR}"; PHASE_DIR="" ;;
esac
# Same-repository refusal as MODE=phase: a phase planned in another repository cannot anchor here.
PHASE_DIR_FOREIGN=""
if [ -n "${PHASE_DIR}" ] && [ -n "${PROJECT_ROOT}" ]; then
  _pc_here=$(fossil info 2>/dev/null | LC_ALL=C sed -n 's/^project-code: *//p') || _pc_here=""
  _pc_root=$(cd "${PROJECT_ROOT}" 2>/dev/null && fossil info 2>/dev/null | LC_ALL=C sed -n 's/^project-code: *//p') || _pc_root=""
  if [ -z "$_pc_here" ] || [ "$_pc_here" != "$_pc_root" ]; then
    PHASE_DIR_FOREIGN="${PROJECT_ROOT}"; PHASE_DIR=""
  fi
fi
# The phase path is spliced into a Fossil SQL GLOB below: a path holding a quote or a glob
# character is refused (blanked) rather than escaped, so the fail-closed rule holds.
case "${PHASE_DIR}" in *"'"*|*'*'*|*'?'*|*'['*) PHASE_DIR="" ;; esac
# A LIVE path can still be a previous occupant's -- same question, same answer as MODE=phase:
# a path that went EMPTY in the repository's history and came back anchors on the earlier
# occupant's add, whatever vacated it. Ask Fossil history, not a layout glob. Fail closed;
# `--last N` is the route.
PHASE_DIR_REUSED=""; PHASE_DIR_LIVE=""
if [ -n "${PHASE_DIR}" ]; then
  for _c in $(cd "${PROJECT_ROOT:-.}" && fossil sql "SELECT DISTINCT b.uuid FROM mlink m JOIN blob b ON b.rid=m.mid WHERE (m.fid=0 AND m.fnid IN (SELECT fnid FROM filename WHERE name GLOB '${PHASE_DIR}/*')) OR (m.pfnid IN (SELECT fnid FROM filename WHERE name GLOB '${PHASE_DIR}/*') AND m.fnid NOT IN (SELECT fnid FROM filename WHERE name GLOB '${PHASE_DIR}/*'))" 2>/dev/null | tr -d '\r'); do
    if [ -z "$(cd "${PROJECT_ROOT:-.}" && fossil ls -r "$_c" "${PHASE_DIR}" 2>/dev/null)" ]; then
      PHASE_DIR_LIVE="${PHASE_DIR}"; PHASE_DIR_REUSED="$_c"; PHASE_DIR=""; break
    fi
  done
fi
PHASE_START=$(cd "${PROJECT_ROOT:-.}" && [ -n "${PHASE_DIR}" ] && fossil sql "SELECT b.uuid FROM mlink m JOIN filename f ON f.fnid=m.fnid JOIN blob b ON b.rid=m.mid JOIN event e ON e.objid=m.mid WHERE m.pid=0 AND m.fid>0 AND f.name GLOB '${PHASE_DIR}/*' ORDER BY e.mtime ASC LIMIT 1" 2>/dev/null | tr -d '\r')
# As in MODE=phase: an anchor outside the current check-in's own history never opens a window.
if [ -n "$PHASE_START" ] && [ "$(gsd_run vcs is-ancestor "$PHASE_START" current --raw 2>/dev/null)" != "true" ]; then PHASE_START=""; fi
UNDO_RANGE=""
[ -n "$PHASE_START" ] && UNDO_RANGE="${PHASE_START}..current"
```

Apply the same fail-closed rule as MODE=phase when `PHASE_DIR` or `UNDO_RANGE` is empty —
and the same three refusals, each with its own message, when `PHASE_DIR_ARCHIVED`,
`PHASE_DIR_FOREIGN` or `PHASE_DIR_REUSED` is non-empty — then select within the window.

**Same structural parse as MODE=phase (#4661), in plan mode:** the DECLARED scope must
equal `${TARGET_PLAN}` EXACTLY — no phase-prefix tolerance. This is what makes
`feat(03-01)!: breaking change` select identically in both modes, closing the disagreement
the old phase-mode/plan-mode grep pair had on a breaking-change subject. `${TARGET_PLAN}`
is validated (as two phase-number-shaped segments joined by the first `-`) before any fossil
command runs, and each segment is zero-padded the same way as `${TARGET_PHASE}` above (e.g.
`3-1` → `03-01`) — the old plan-mode grep never had this tolerance, so this is a deliberate
widening, not a preserved behavior; it makes an unpadded `--plan` argument match a
canonically-padded commit scope instead of silently matching nothing.

```bash
COMMITS=$(gsd_run query select-revert-commits --plan "${TARGET_PLAN}" --range "${UNDO_RANGE}" --raw || true)
```

Use matching commits as COMMITS.

**Report truncation, never truncate silently** — the same rule as MODE=phase. If the
selection exceeds 50 commits, show the count and stop rather than capping:
```
Plan ${TARGET_PLAN} selects ${N} commits (>50). Refusing to revert a partial plan.
Use /gsd:undo --last N and select commits explicitly.
```

---

**Known residual — a check-in range is ancestry, not chronology.** `${PHASE_START}..current`
excludes everything that is an ancestor of `PHASE_START`'s parents, which is the right bound for the
ordinary linear case. It is not a *chronological* lower bound: a long-lived side branch
created before the phase, carrying matching scopes, and merged in **after** `PHASE_START`
is an ancestor of the current check-in without being an ancestor of `PHASE_START`, so it stays
selectable. This is strictly narrower than the unbounded search it replaces, not a new
exposure — but it is not zero.

**Known residual — a RENAMED phase directory under-selects.** The anchor is
the first file ADD at the phase directory's *current* path and does not follow renames, so
for a phase whose directory has since moved the oldest add at that path is the **move**
commit, and the phase's real work commits — which predate it — fall outside the window.
For a rename *within* the live `phases/` tree the failure is under-selection: the undo
reverts too little or refuses, never too much.

The **archival** case is not that case, and is no longer a residual — it is refused above.
It was previously documented here as under-selection only, which was wrong in the direction
that matters: the window runs forward from the archival commit, so while the target's own
work falls outside it, a *later* milestone's same-numbered phase falls inside and matches
the subject grep. Driven on a two-archived-milestone fixture it selected the wrong
milestone's commit and none of the right one's. Both modes now refuse an archived
`PHASE_DIR` outright; `/gsd:undo --last N` is the route for a phase that has been archived.

**Known residual — a phase directory introduced by a merge check-in may resolve no anchor.**
The anchor reads Fossil's `mlink` table, which records a merge check-in's file changes
against its primary parent. A phase directory added on a side branch is still found, because
the side-branch check-in that added it is itself in history; the uncovered case is a directory
that first appears *in the merge resolution itself* relative to a parent that already had it.
`PHASE_START` then resolves empty and both modes fail closed on a legitimate phase. Safe-direction only — it refuses
rather than mis-selects — and untested: constructing the evil-merge fixture costs more than
the branch is worth while the failure mode is a refusal. `/gsd:undo --last N` is the route
if it is ever hit.

**A re-created directory — same number AND same slug — is REFUSED, not a residual.** The
anchor is the *current path*, and a file add does not follow renames, so re-creating
a literal directory an earlier occupant used (`03-auth` again, not merely phase `03` again)
makes the oldest add at that path the **previous occupant's**. The archived refusal above
cannot reach it — `find-phase` returns the **live** directory, so nothing is under
`milestones/` to refuse. Driven before the guard: two milestones both using
`.planning/phases/03-auth` anchored on the v1 plan commit and selected all four v1+v2 phase-03
commits; a workstream completed into `milestones/ws-feat-<date>/` and then re-created as `feat`
with the same `03-auth` did the same across the two workstream generations. The collision check
closes both without a phase identity a directory name does not carry, and without restating any
archive layout: a path that went empty in the repository's history and came back has had a previous
occupant, so the anchor is untrustworthy and both modes refuse. `code-review.md` carries the
same weakness on the same anchor, where it is read-only and merely widens a review scope; here
it reverts, which is why this one is a refusal rather than a note.

**Known residual — the collision check reads history, so it sees only what history shows.**
Two edges, in opposite directions. It **misses** a single commit that both moves the directory
away *and* re-creates it at the same path: the path is never empty in any commit's tree, so the
history carries no vacancy to find, and the anchor opens on the earlier occupant. That takes a
hand-assembled commit — it is not the shape of an archive followed by later planning — and the
over-selection it allows still has to pass `confirm_revert`. It **over-refuses** when a side
branch emptied the directory and the merge kept it, or when a branch this checkout never
merged emptied it: the vacancy query reads the whole repository, so the path reads as reused. Refusing too often costs a `--last N`; refusing too
rarely reverts another occupant's work, which is why the check is keyed on the vacancy itself
rather than on any narrower proof of ownership.

**Known residual — concurrent workstreams.** The window above is scoped to the target
phase's own directory, which is workstream-correct, but the commit subjects it filters
are not: the executor's scope contract is `type({phase}-{plan})` with no workstream
token, so two workstreams running the same phase number concurrently emit
indistinguishable subjects and both fall inside each other's window. Narrowing the window plus the two
refusals above removes the unreachable-branch class entirely and every previous-milestone
route this workflow can detect — residual 2 is the one it cannot, since a merged side branch
is genuinely in the current check-in's history. This last class
needs a discriminator that does not exist in a commit subject today (`#3995`: *"Message
subjects demonstrably do not carry enough information to identify a phase"*). Until one
exists, `confirm_revert` is the backstop for it.

---

**Empty check:**

If COMMITS is empty after gathering:
```
No commits found for ${MODE} ${TARGET}. Nothing to revert.
```
Exit cleanly.
</step>

<step name="dependency_check">
**Applies when MODE=phase or MODE=plan.**

Skip this step entirely for MODE=last.

Resolve the active scope's planning root first — **both** modes below read from it. Under
an active workstream the roadmap and phase directories describing the target are that
workstream's, not the root's:

```bash
PLANNING_DIR=$(gsd_run query planning inspect --pick generated_from.planning_root --raw 2>/dev/null)
[ -n "$PLANNING_DIR" ] || PLANNING_DIR=".planning"
```

---

**MODE=phase:**

Read `${PLANNING_DIR}/ROADMAP.md` inline.

Search for phases that list a dependency on the target phase. Look for patterns like:
- "Depends on: Phase ${TARGET_PHASE}"
- "Depends on: ${TARGET_PHASE}"
- "depends_on: [${TARGET_PHASE}]"

For each dependent phase N found:
1. Check if `${PLANNING_DIR}/phases/${N}-*/` directory exists
2. If directory exists, check for any PLAN.md or SUMMARY.md files inside it

If any downstream phase has started work, collect warnings:
```
⚠  Downstream dependency detected:
   Phase ${N} depends on Phase ${TARGET_PHASE} and has started work.
```

---

**MODE=plan:**

Extract the phase number from TARGET_PLAN (the NN part of NN-MM). Extract the plan number (the MM part).

Look for later plans in the same phase directory (`${PLANNING_DIR}/phases/${NN}-*/`, the
same workstream-resolved root). For each later plan (plans with number > MM):
1. Read the later plan's PLAN.md
2. Check if its `<files>` sections or `consumes` fields reference outputs from the target plan

If any later plan references the target plan's outputs, collect warnings:
```
⚠  Intra-phase dependency detected:
   Plan ${LATER_PLAN} in phase ${NN} references outputs from plan ${TARGET_PLAN}.
```

---

If any warnings exist (from either mode):
- Display all warnings
- Use AskUserQuestion with approve-revise-abort pattern:
  - question: "Downstream work depends on the target being reverted. Proceed anyway?"
  - header: "Confirm"
  - options: Proceed | Abort

If user selects "Abort": exit with "Revert cancelled. No changes made."
</step>

<step name="confirm_revert">
Display the confirmation gate using approve-revise-abort pattern from gate-prompts.md.

Show:
```
The following commits will be reverted (in reverse chronological order):

  {hash} — {message}
  {hash} — {message}
  ...

Total: {N} commit(s) to revert
```

Use AskUserQuestion:
- question: "Proceed with revert?"
- header: "Approve?"
- options: Approve | Abort

If "Abort": display "Revert cancelled. No changes made." and exit.
If "Approve": ask for a reason:

```
AskUserQuestion(
  header: "Reason",
  question: "Brief reason for the revert (used in commit message):",
  options: []
)
```

Store the response as REVERT_REASON. Continue to execute_revert.
</step>

<step name="execute_revert">
**HARD CONSTRAINT: Use `fossil merge --backout` and one new check-in. NEVER discard or rewrite committed history; `gsd_run vcs revert --all` is used ONLY for the conflict cleanup documented below, on a checkout this step has just verified clean.**

**Dirty-checkout guard (run first, before any backout):**

Run `gsd_run vcs is-clean --raw`. If it does not print `true`, display `gsd_run vcs status --raw` and abort:
```
Checkout has uncommitted changes. Commit or stash them (gsd_run vcs stash --message ...) before running /gsd:undo.
```
Exit immediately — do not proceed to any revert operations.

---

Sort COMMITS in reverse chronological order (newest first). If they came from `vcs log` or `select-revert-commits` (already newest-first), they are already in correct order.

For each check-in id in COMMITS, apply its inverse to the checkout (uncommitted), then check for conflicts:
```bash
fossil merge --backout ${HASH}
_BACKOUT_RC=$?
_CONFLICTS=$(gsd_run vcs status --raw 2>/dev/null | grep '^CONFLICT' || true)
```

If `_BACKOUT_RC` is non-zero or `_CONFLICTS` is non-empty (merge conflict or error):
1. Display the error message and the conflicting paths
2. Run cleanup — this discards every pending backout of this run, the first or a mid-sequence one alike (the checkout was verified clean before the first backout, so nothing else is lost):
   ```bash
   gsd_run vcs revert --all
   ```
3. Display:
   ```
### ERROR

   Revert failed on commit ${HASH}.
   Likely cause: merge conflict with subsequent changes.

   **To fix:** Resolve the conflict manually or revert check-ins individually.
   All pending backouts have been discarded — the checkout is clean.
   ```
4. Exit with error.

After all backouts are applied cleanly, record them as a single check-in (Fossil commits a pending merge or backout as a unit, so no file list is named). `--raw` prints the new check-in id; keep it as REVERT_HASH:

For MODE=phase:
```bash
REVERT_HASH=$(gsd_run vcs commit-merge --message "revert(${TARGET_PHASE}): undo phase ${TARGET_PHASE} — ${REVERT_REASON}" --raw)
```

For MODE=plan:
```bash
REVERT_HASH=$(gsd_run vcs commit-merge --message "revert(${TARGET_PLAN}): undo plan ${TARGET_PLAN} — ${REVERT_REASON}" --raw)
```

For MODE=last:
```bash
REVERT_HASH=$(gsd_run vcs commit-merge --message "revert: undo ${N} selected commits — ${REVERT_REASON}" --raw)
```
</step>

<step name="summary">
Display the completion banner:

```
### GSD ► UNDO COMPLETE ✓
```

Show summary:
```
  ✓ ${N} check-in(s) reverted
  ✓ Single revert check-in created: ${REVERT_HASH}
```

Show next steps:
```
---

## ▶ Next Up — [${PROJECT_CODE}] ${PROJECT_TITLE}

**Review state** — verify project is in expected state after revert

/clear then:

/gsd:progress

---

**Also available:**
- `/gsd:execute-phase ${PHASE}` — re-execute if needed
- `/gsd:undo --last 1` — undo the revert itself if something went wrong

---
```
</step>

</process>

<success_criteria>
- [ ] Arguments parsed correctly for all three modes
- [ ] --phase mode anchors selection on the phase's own directory (find-phase -> PHASE_START), never a repository-wide commit-subject grep
- [ ] --phase and --plan modes fail closed when no anchor resolves, never widening to an unbounded search
- [ ] Dependency check warns when downstream phases have started (MODE=phase)
- [ ] Dependency check warns when later plans reference target plan outputs (MODE=plan)
- [ ] Dirty-checkout guard aborts if the checkout has uncommitted changes
- [ ] Confirmation gate shown before any revert execution
- [ ] Reverts use fossil merge --backout in reverse chronological order
- [ ] Single check-in created (gsd_run vcs commit-merge) after all backouts applied
- [ ] Error handling cleans up both first-call and mid-sequence conflict cases
- [ ] Committed history is NEVER discarded or rewritten; vcs revert --all runs only on the pending backouts of a checkout verified clean
</success_criteria>
