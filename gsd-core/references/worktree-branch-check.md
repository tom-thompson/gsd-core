# Executor checkout branch check (spawn-time guard)

Canonical, fail-closed, **verify-only** guard embedded into every executor-checkout sub-agent
prompt at dispatch. This is the single source of truth for the `worktree_branch_check`
block — do not inline a copy elsewhere. History of coordinated edits: #2924, #2015, #3174, #48.

**Contract for orchestrators:** before dispatch, capture `EXPECTED_BASE=$(gsd_run vcs head --raw)`
in the main checkout and create the plan's checkout with `gsd_run checkout create --base "$EXPECTED_BASE"`.
Then embed the block below into the sub-agent prompt verbatim, substituting `{EXPECTED_BASE}`
with that captured check-in id and `{checkout_path}` / `{checkout_branch}` with the
`checkout_path` / `branch` that `checkout create` reported. Orchestrators that intentionally create a
docs-only pre-dispatch plan commit may also substitute `{EXPECTED_BASE_ALTERNATE}` with that
commit's immediate parent so a checkout forked from either side of the docs-only commit passes the
same fail-closed guard (#1265). Otherwise substitute `{EXPECTED_BASE_ALTERNATE}` with an empty
string. For a continuation dispatched into an existing checkout, substitute that checkout's current
check-in for `{EXPECTED_BASE}`. The sub-agent only *verifies* and fails closed; the orchestrator
(the checkout lifecycle owner) performs any base recovery — the sub-agent never rewrites a checkout
it did not create (#48).

<worktree_branch_check>
FIRST ACTION: this assertion MUST run before anything else, and this block is
VERIFY-ONLY. GSD created your Fossil checkout at {checkout_path} on branch
{checkout_branch} (namespace `gsd/`), forked from {EXPECTED_BASE}; `.gsd-checkout.json` at its
root marks it. The orchestrator owns this checkout's lifecycle; a sub-agent MUST NOT hold
state-correction primitives (`fossil update`/`checkout` to another check-in, blanket
`fossil revert`, `fossil clean`, re-pointing or closing branches) on a checkout it did not
create (#48, #2924). If ANY assertion below fails, HALT immediately — print the FATAL line,
`exit 42`, and let the orchestrator (the lifecycle owner) decide recovery. Do NOT
self-recover, do NOT commit.
```bash
cd "{checkout_path}" || { echo "FATAL: executor checkout {checkout_path} is missing (#48)." >&2; exit 42; }
ACTUAL_ROOT=$(gsd_run vcs root --raw 2>/dev/null)
if [ ! -f "{checkout_path}/.gsd-checkout.json" ] || [ "$(cd "$ACTUAL_ROOT" 2>/dev/null && pwd -P)" != "$(pwd -P)" ]; then
  echo "FATAL: {checkout_path} is not a GSD executor checkout root (no .gsd-checkout.json, or fossil reports root '$ACTUAL_ROOT'); refusing to commit (#48)." >&2
  exit 42
fi
ACTUAL_BRANCH=$(gsd_run vcs branch --raw 2>/dev/null)
if [ -z "$ACTUAL_BRANCH" ] || echo "$ACTUAL_BRANCH" | grep -Eq '^(main|master|develop|trunk|release/.*)$'; then
  echo "FATAL: executor checkout on '$ACTUAL_BRANCH' (expected {checkout_branch}); refusing to commit or self-recover by moving the checkout (#2924)." >&2
  exit 42
fi
if [ "$ACTUAL_BRANCH" != "{checkout_branch}" ] || ! echo "$ACTUAL_BRANCH" | grep -Eq '^gsd/[A-Za-z0-9._/-]+$'; then
  echo "FATAL: executor checkout branch '$ACTUAL_BRANCH' is not '{checkout_branch}' in the gsd/* namespace; refusing to commit (#2924)." >&2
  exit 42
fi
# The checkout forked from the base: its current check-in is the base itself, or the branch's
# first check-in whose parent is the base.
ACTUAL_HEAD=$(gsd_run vcs head --raw 2>/dev/null)
ACTUAL_BASE=$(gsd_run vcs resolve prev --raw 2>/dev/null)
EXPECTED_BASE_ALTERNATE="{EXPECTED_BASE_ALTERNATE}"
_base_ok=false
for _b in "{EXPECTED_BASE}" "$EXPECTED_BASE_ALTERNATE"; do
  [ -n "$_b" ] || continue
  if [ "$ACTUAL_HEAD" = "$_b" ] || [ "$ACTUAL_BASE" = "$_b" ]; then _base_ok=true; fi
done
if [ "$_base_ok" != true ]; then
  echo "FATAL: executor checkout base mismatch — current check-in is $ACTUAL_HEAD (parent $ACTUAL_BASE), expected {EXPECTED_BASE}${EXPECTED_BASE_ALTERNATE:+ or $EXPECTED_BASE_ALTERNATE}. Orchestrator owns recovery; sub-agent refuses to rewrite the checkout (#48)." >&2
  exit 42
fi
```
</worktree_branch_check>
