/**
 * Undo Commit Selection — issue #4661 (epic #4906, Phase 5), fed by Fossil (ADR-XXXX).
 *
 * Pure scope matching for `/gsd:undo --phase N` / `--plan N-M`. Each check-in
 * subject is parsed through the SAME anchored conventional-commit grammar the
 * changelog/PR-title gate uses (`HEADER_RE` from scripts/release-notes/
 * conventional-title.cjs), and the declared scope is compared to the already
 * validated target id by exact string equality: no regex is built from user
 * input, a subject that only MENTIONS a scope is not selected, and
 * `feat(03-01)!:` matches like `feat(03-01):` (the four bug classes of #4661).
 *
 * No fs/child_process here: callers pass records from vcs.checkinsInRange (or
 * vcs.timeline) through `commitsFromCheckins`. KNOWN LIMIT: `unwrapSubject`
 * strips ONE `fixup! `/`squash! `/`Revert "..."` layer; a doubly wrapped
 * subject is left unparseable (never selected, never mis-selected).
 */

import path from 'node:path';

// Reuse the exact HEADER_RE the changelog classifier and PR-title CI gate
// already depend on (#1549) — never fork a second copy of this grammar. A
// bare `require()` (not a TS `import ... = require(...)`) is used
// deliberately: `scripts/` sits outside this build's `rootDir` ("src", see
// tsconfig.build.json) and carries no `.d.ts`, so a type-checked import-equals
// would fail module resolution (TS7016) under `strict`/`noImplicitAny`. A
// plain `require()` resolves through Node's ambient `NodeRequire` type
// (`(id: string) => any`) instead, sidestepping that check entirely — the
// cast below is the only place the resulting shape is asserted.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const conventionalTitle = require(
  path.resolve(__dirname, '..', '..', '..', 'scripts', 'release-notes', 'conventional-title.cjs'),
) as { HEADER_RE: RegExp };

const { HEADER_RE } = conventionalTitle;

// ─── Types ────────────────────────────────────────────────────────────────

export interface CommitRecord {
  sha: string;
  subject: string;
}

export interface ClassifiedCommit {
  sha: string;
  subject: string;
  /** The raw scope text (parens stripped), or null if none was declared/parseable. */
  parsedScope: string | null;
  matched: boolean;
}

export interface ScopeSelectionResult {
  selected: CommitRecord[];
  classified: ClassifiedCommit[];
}

/**
 * `'phase'` mode additionally accepts a scope of the form `<targetId>-<rest>`
 * (a plan-scoped commit belonging to the target phase), matching the
 * tolerance the old `\(0*${TARGET_PHASE}(-[0-9]+)?\):` grep had for phase
 * mode. `'plan'` mode is exact-match only.
 */
export type SelectionMode = 'phase' | 'plan';

/** The fields of a vcs.cts TimelineEntry / RangeEntry this module reads. */
export interface CheckinRecord {
  id: string;
  comment: string;
  /** Parent count; more than 1 is a merge check-in. Absent counts as 1. */
  parents?: number;
}

/**
 * Turn vcs check-ins (newest first) into `{sha, subject}` records: the
 * subject is the first line of the comment, and merge check-ins are dropped
 * (git log --no-merges), since reverting a merge whole is never a scope match.
 */
export function commitsFromCheckins(checkins: readonly CheckinRecord[]): CommitRecord[] {
  return checkins
    .filter(c => (c.parents ?? 1) <= 1)
    .map(c => ({ sha: c.id, subject: (c.comment.split(/\r?\n/, 1)[0] ?? '').trim() }));
}

// ─── Subject unwrapping (Known limit: exactly ONE level) ──────────────────

const FIXUP_PREFIX = 'fixup! ';
const SQUASH_PREFIX = 'squash! ';
const REVERT_RE = /^Revert "(.*)"$/;

/**
 * Strip exactly one `fixup! `/`squash! `/`Revert "..."` wrapper layer off a
 * commit subject, returning the (possibly) unwrapped remainder. Never
 * recurses — a doubly-wrapped subject is returned with only its outermost
 * layer removed, which is intentionally still unparseable by `HEADER_RE` (see
 * module doc comment).
 */
function unwrapSubject(subject: string): string {
  if (subject.startsWith(FIXUP_PREFIX)) return subject.slice(FIXUP_PREFIX.length);
  if (subject.startsWith(SQUASH_PREFIX)) return subject.slice(SQUASH_PREFIX.length);
  const revertMatch = REVERT_RE.exec(subject);
  if (revertMatch) return revertMatch[1];
  return subject;
}

/**
 * Parse a (possibly wrapped) commit subject into its declared conventional-
 * commit scope, or `null` when the subject carries no parseable scope: no
 * clean `type[(scope)][!]:` header at all, or a header with no `(scope)`
 * group. Never regex-matches against untrusted `targetId` — this function
 * only ever consumes the commit's OWN subject text.
 */
function parseDeclaredScope(subject: string): string | null {
  const unwrapped = unwrapSubject(subject);
  const m = HEADER_RE.exec(unwrapped);
  if (!m) return null;
  const scopeWithParens = m[2]; // e.g. "(03-01)" — includes parens, or undefined
  if (!scopeWithParens) return null;
  // HEADER_RE's scope group is `\([^)]*\)` — always at least the two paren
  // characters when present, so slicing them off is safe unconditionally.
  return scopeWithParens.slice(1, -1);
}

/**
 * Select commits whose DECLARED conventional-commit scope identifies
 * `targetId`, by exact string equality (`'plan'` mode) or exact-or-phase-
 * prefixed equality (`'phase'` mode). `targetId` is assumed ALREADY
 * VALIDATED/NORMALIZED by the caller (e.g. via `validatePhaseNumber` from
 * `src/security.cts`) — this function performs no validation of its own, and
 * never builds a regex from it (string equality / `startsWith` only), so a
 * malformed or metacharacter-laden `targetId` cannot cause a wildcard-style
 * over-match the way the retired grep pipelines could.
 */
export function selectCommitsByDeclaredScope(
  commits: CommitRecord[],
  targetId: string,
  mode: SelectionMode = 'plan',
): ScopeSelectionResult {
  const phasePrefix = `${targetId}-`;
  const classified: ClassifiedCommit[] = commits.map(({ sha, subject }) => {
    const parsedScope = parseDeclaredScope(subject);
    let matched = false;
    if (parsedScope !== null) {
      matched = mode === 'phase'
        ? parsedScope === targetId || parsedScope.startsWith(phasePrefix)
        : parsedScope === targetId;
    }
    return { sha, subject, parsedScope, matched };
  });
  const selected = classified
    .filter((c) => c.matched)
    .map(({ sha, subject }) => ({ sha, subject }));
  return { selected, classified };
}
