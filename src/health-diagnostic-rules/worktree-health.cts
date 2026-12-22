/**
 * Health Diagnostic — Worktree health rules (Phase 11, #3309, ADR-3180
 * §8.2/§8.3/§8.5).
 *
 * Group: "Worktree health" (design doc, "Rule table organization" table) —
 * W020 (×3 internal conditions, one subject: "the worktree health scan
 * itself is degraded", design doc "Rejected alternatives" §3), W017 (orphan
 * worktree), W027 (NEW — the split-off "stale worktree" subject, design
 * doc's "New codes for the two split subjects" section).
 *
 * Ported behavior-preserving from `cmdValidateHealth`
 * (`src/verify.cts:2193-2268`), the exact call sites for W020/W017/W027 (the
 * pre-migration source still names the split-off stale-worktree site
 * 'W017' — this batch is what actually applies the W027 split).
 *
 * ADR-XXXX §2: the subjects are executor checkouts (src/checkout-safety.cts),
 * separate `fossil open` checkouts of one repository; the codes are unchanged.
 * W020's three conditions are vcs_timed_out / vcs_list_failed (scan-level,
 * from `inspectCheckoutHealth`'s `reason`, carried through on
 * `PlanningSnapshot.worktreeHealth`) and a per-finding 'unverified' kind.
 * 'not_a_checkout' stays silent, as a non-repository cwd always has.
 *
 * W027 restores the pre-migration active-worktree exclusion
 * (`verify.cts:2233-2242`) via `PlanningSnapshot.cwd` — see `checkW027`'s own
 * comment below for the mechanism.
 *
 * Design: .gsd/phase/refactor-3309-health-diagnostic-rule-table/40-design.md
 *
 * ADR-457 build-at-publish: source in
 * src/health-diagnostic-rules/worktree-health.cts, compiled to
 * gsd-core/bin/lib/health-diagnostic-rules/worktree-health.cjs (gitignored).
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports
import shellCmdProjection = require('../shell-command-projection.cjs');

// eslint-disable-next-line @typescript-eslint/no-require-imports -- type-only; erased at compile time, no runtime require emitted
import type planningSnapshotMod = require('../planning-snapshot.cjs');

type PlanningSnapshot = ReturnType<typeof planningSnapshotMod.buildPlanningSnapshot>;

// eslint-disable-next-line @typescript-eslint/no-require-imports
import healthDiagnosticMod = require('../health-diagnostic-types.cjs');
const { SEVERITY, adviseRemedy } = healthDiagnosticMod;
type Diagnostic = healthDiagnosticMod.Diagnostic;
type Rule = healthDiagnosticMod.Rule;

// eslint-disable-next-line @typescript-eslint/no-require-imports
import planningScopeMod = require('../planning-scope.cjs');
const { SCOPE } = planningScopeMod;

// ─── W020 — worktree health scan itself is degraded (verify.cts:2193-2264) ─
//
// ONE rule, THREE internal conditions, one subject ("the checkout health scan
// itself is degraded"): (a) listing the repository's checkouts timed out,
// (b) it failed outright, (c) an 'unverified' finding (the directory could
// not be stat'ed). 'not_a_checkout' and a thrown exception ('exception') are
// DELIBERATELY silent: a cwd outside any Fossil checkout has nothing to scan.

function checkW020(snapshot: PlanningSnapshot): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const { scope, reason } = snapshot.worktreeHealth;
  const degraded = scope === SCOPE.UNREADABLE;

  // (a) — listing checkouts timed out (could not tell, #3911).
  if (degraded && reason === 'vcs_timed_out') {
    diagnostics.push({
      code: 'W020',
      severity: SEVERITY.WARNING,
      message:
        'Checkout health check degraded: listing the repository\'s checkouts timed out — orphan/stale executor checkouts could not be inspected',
      remedy: adviseRemedy(
        'Run: gsd-tools checkout list to diagnose; check for a hung fossil process or a busy (locked) repository file',
      ),
    });
  }

  // (b) — listing checkouts failed outright.
  if (degraded && reason === 'vcs_list_failed') {
    diagnostics.push({
      code: 'W020',
      severity: SEVERITY.WARNING,
      message:
        'Checkout health check degraded: listing the repository\'s checkouts failed — orphan/stale executor checkouts could not be inspected',
      remedy: adviseRemedy(
        'Run: gsd-tools checkout list to diagnose; check the repository file and its permissions',
      ),
    });
  }

  // (c) — per-finding 'unverified' (existsSync ok, statSync threw).
  for (const finding of snapshot.worktreeHealth.value) {
    if (finding.kind !== 'unverified') continue;
    diagnostics.push({
      code: 'W020',
      severity: SEVERITY.WARNING,
      message: `Checkout health check degraded: could not stat ${finding.path} — presence/staleness could not be verified`,
      remedy: adviseRemedy('Check filesystem permissions on the checkout path, or investigate why statSync failed for it'),
    });
  }

  return diagnostics;
}

// ─── W017 — orphan checkout record ─────────────────────────────────────────
//
// `finding.kind === 'orphan'` — the repository still records a checkout whose
// checkout database is gone (a directory deleted without `fossil close`).
// One Diagnostic per finding; `checkout reap-orphans` forgets the record.

function checkW017(snapshot: PlanningSnapshot): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  for (const finding of snapshot.worktreeHealth.value) {
    if (finding.kind !== 'orphan') continue;
    diagnostics.push({
      code: 'W017',
      severity: SEVERITY.WARNING,
      message: `Orphan checkout record: ${finding.path} (no checkout exists there any more)`,
      remedy: adviseRemedy('gsd-tools checkout reap-orphans'),
    });
  }
  return diagnostics;
}

// ─── W027 — stale executor checkout (the split-off half of the pre-migration
// 'W017' site) ───────────────────────────────────────────────────────────
//
// `finding.kind === 'stale'` — age-based. Excludes the active session's own
// worktree, restored via `snapshot.cwd` (see module doc, gap 2 — RESOLVED):
// a 'stale' finding is skipped when `snapshot.cwd` equals the finding's path
// or is nested under it, the exact comparison `verify.cts:2238-2241` made
// against `process.cwd()`. Per this batch's brief: the interpolated command
// (with the real path) lives in `message`; `remedy.args.command` stays a
// static `<path>` template, mirroring the split the brief specifies.

// ─── #3663 — path-comparison provenance helper ─────────────────────────────
//
// snapshot.cwd is raw process-cwd-derived — path.resolve() normalizes
// separators and relative segments but NOT casing, and a process launched via
// a differently-cased path echoes that spelling back. finding.path is
// `fossil`-recorded (via listCheckouts), which keeps the canonical
// on-disk casing (forward slashes). Comparing those two spellings strictly
// misclassifies the ACTIVE worktree as stale on win32 — so the comparison
// folds case ONLY on win32 (case-insensitive filesystem, via the Shell
// Command Projection seam's toComparablePathKey — the platform-conditional
// fold policy lives there, not per call site) and stays case-sensitive on
// POSIX, where differently-cased paths are genuinely different directories.
// No realpath resolution — that would change symlink matching behavior.
function isActiveWorktreePath(
  activeCwd: string,
  worktreePath: string,
  platform: string = process.platform,
): boolean {
  const active = shellCmdProjection.toComparablePathKey(activeCwd, platform);
  const worktree = shellCmdProjection.toComparablePathKey(worktreePath, platform);
  return active === worktree || active.startsWith(worktree + '/'); // allow-handrolled-containment: worktree identity matching, not a containment gate
}

function checkW027(snapshot: PlanningSnapshot): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const activeCwd = snapshot.cwd;
  for (const finding of snapshot.worktreeHealth.value) {
    if (finding.kind !== 'stale') continue;
    if (isActiveWorktreePath(activeCwd, finding.path)) continue;
    diagnostics.push({
      code: 'W027',
      severity: SEVERITY.WARNING,
      // #3280: staleness is an mtime heuristic and says nothing about whether
      // the checkout is clean. `checkout remove` refuses uncommitted work, so
      // the remedy checks for it FIRST and keeps `--force` an explicit opt-in.
      message: `Stale executor checkout: ${finding.path} (last modified ${finding.ageMinutes} minutes ago). Inspect uncommitted work first: fossil changes --differ (run in ${finding.path}); if clean run: gsd-tools checkout remove --path ${finding.path}; only add --force to discard changes`,
      remedy: adviseRemedy(
        'fossil changes --differ (in <path>); if clean: gsd-tools checkout remove --path <path>; add --force only to discard changes',
      ),
    });
  }
  return diagnostics;
}

// ─── Exports ────────────────────────────────────────────────────────────────

const RULES: Rule[] = [
  {
    code: 'W020',
    severity: SEVERITY.WARNING,
    description: 'Checkout health scan degraded — listing checkouts timed out, failed, or a finding could not be verified',
    repairable: false,
    check: checkW020,
  },
  {
    code: 'W017',
    severity: SEVERITY.WARNING,
    description: 'Orphan checkout record (no checkout exists at the recorded path)',
    repairable: false,
    check: checkW017,
  },
  {
    code: 'W027',
    severity: SEVERITY.WARNING,
    description: 'Stale executor checkout (not modified in a long time)',
    repairable: false,
    check: checkW027,
  },
];

export = { RULES, isActiveWorktreePath };
