// allow-test-rule: source-text-is-the-product
// Workflow markdown is the installed orchestration contract.

'use strict';

/**
 * Executor checkout lifecycle contracts (Fossil port of the git-worktree cleanup cluster).
 *
 * Seam: gsd-core/workflows/{execute-phase,execute-plan}.md, agents/gsd-executor.md,
 *       gsd-core/references/worktree-branch-check.md
 *
 * GSD creates every executor checkout itself (`gsd_run checkout create`, a separate `fossil open`
 * of the project repository marked by `.gsd-checkout.json`), merges the wave back with
 * `gsd_run checkout cleanup-wave`, and pins each executor to its checkout. The git-era wording
 * pins (symbolic-ref, update-ref, `git worktree list`, agent-* branches) are gone with git; the
 * behaviors they guarded are asserted here against the Fossil wording, and the #48 cwd-drift
 * guard and #630 manifest reader are executed against real Fossil checkouts.
 *
 * quick.md's own dispatch/cleanup contracts belong to the quick workflow's tests.
 */

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readFileNormalized, cleanup } = require('./helpers.cjs');
const { createFossilRepo, cleanupFossilRepo, fossilOrThrow } = require('./helpers/fossil-repo.cjs');
const { skipUnless } = require('./helpers/bash-probe.cjs');
const { gsdRunPrelude } = require('./helpers/gsd-run-prelude.cjs');
const { runHook, runNode } = require('./helpers/process-seam.cjs');
const { HOOK_FANOUT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { scanFencedBlocks } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');

const REPO_ROOT = path.join(__dirname, '..');
const EXECUTE_PHASE_PATH = path.join(REPO_ROOT, 'gsd-core', 'workflows', 'execute-phase.md');
const EXECUTE_PLAN_PATH = path.join(REPO_ROOT, 'gsd-core', 'workflows', 'execute-plan.md');
const EXECUTOR_AGENT_PATH = path.join(REPO_ROOT, 'agents', 'gsd-executor.md');
const BRANCH_CHECK_PATH = path.join(REPO_ROOT, 'gsd-core', 'references', 'worktree-branch-check.md');
const CLEANUP_TAIL_PATH = path.join(REPO_ROOT, 'gsd-core', 'workflows', 'execute-phase', 'steps', 'checkout-cleanup-tail.md');

const read = (p) => readFileNormalized(p);

function extractNamedBlock(markdown, blockName) {
  const open = `<${blockName}>`;
  const close = `</${blockName}>`;
  const start = markdown.indexOf(open);
  if (start === -1) return null;
  const end = markdown.indexOf(close, start + open.length);
  return end === -1 ? null : markdown.slice(start + open.length, end);
}

function bashFences(markdown) {
  const lines = markdown.split('\n');
  return scanFencedBlocks(lines)
    .filter((b) => b.closeLineIdx !== -1 && ['bash', 'sh'].includes((b.infoString || '').trim()))
    .map((b) => lines.slice(b.openLineIdx + 1, b.closeLineIdx).join('\n'));
}

// ─── #2924 / #48: the spawn-time branch check fragment ───────────────────────

describe('worktree_branch_check fragment: verify-only, fail-closed, Fossil checkout', () => {
  const fragment = read(BRANCH_CHECK_PATH);
  const block = extractNamedBlock(fragment, 'worktree_branch_check');

  test('execute-phase.md embeds the canonical fragment rather than a copy', () => {
    const content = read(EXECUTE_PHASE_PATH);
    assert.ok(content.includes('gsd-core/references/worktree-branch-check.md'));
    assert.ok(!/ACTUAL_BRANCH=\$\(/.test(extractNamedBlock(content, 'worktree_branch_check') || ''), 'no inlined copy');
  });

  test('the block exists and fails closed with exit 42 (#48)', () => {
    assert.ok(block, 'fragment carries a <worktree_branch_check> block');
    const script = bashFences(block).join('\n');
    assert.ok(script.length > 0, 'block carries a bash fence');
    assert.ok(/exit 42/.test(script));
    assert.ok(/FATAL:/.test(script));
  });

  test('the block reads the checkout through the GSD verbs and the .gsd-checkout.json marker', () => {
    const script = bashFences(block).join('\n');
    assert.ok(script.includes('gsd_run vcs branch --raw'));
    assert.ok(script.includes('gsd_run vcs head --raw'));
    assert.ok(script.includes('.gsd-checkout.json'));
    assert.ok(!/\bgit\b/.test(script), 'no git command survives in the guard');
  });

  test('the block never moves the checkout itself (verify-only, #48/#2924)', () => {
    const script = bashFences(block).join('\n');
    for (const forbidden of [/fossil update\b/, /fossil checkout\b/, /fossil revert\b/, /fossil clean\b/, /fossil merge\b/]) {
      assert.ok(!forbidden.test(script), `guard script must not run ${forbidden}`);
    }
  });

  test('protected branch names and the positive gsd/* allow-list are enforced (#2924)', () => {
    const script = bashFences(block).join('\n');
    assert.ok(/main\|master\|develop\|trunk\|release/.test(script), 'protected names refused');
    assert.ok(script.includes("'^gsd/[A-Za-z0-9._/-]+$'"), 'positive gsd/* allow-list');
  });
});

describe('worktree_branch_check fragment: executed against a real checkout', { skip: skipUnless('fossil', 'bash') }, () => {
  let fx;
  let checkoutDir;
  let base;
  let script;

  before(() => {
    fx = createFossilRepo({ prefix: 'gsd-branchcheck-' });
    base = fossilOrThrow(fx, ['timeline', '-n', '1', '-t', 'ci', '-F', '%H']).split(/\r?\n/)[0].trim();
    checkoutDir = path.join(fx.root, 'exec');
    fs.mkdirSync(checkoutDir);
    fossilOrThrow(fx, ['open', fx.repository, '--nosync'], checkoutDir);
    fossilOrThrow(fx, ['branch', 'new', 'gsd/01-01', base, '--nosync'], checkoutDir);
    fossilOrThrow(fx, ['update', 'gsd/01-01'], checkoutDir);
    fs.writeFileSync(path.join(checkoutDir, '.gsd-checkout.json'), JSON.stringify({ main: fx.main, branch: 'gsd/01-01', plan: '01-01' }));
    script = bashFences(extractNamedBlock(read(BRANCH_CHECK_PATH), 'worktree_branch_check')).join('\n');
  });

  after(() => { if (fx) cleanupFossilRepo(fx); });

  function run(substitutions) {
    let s = script;
    for (const [k, v] of Object.entries(substitutions)) s = s.split(k).join(v);
    const r = runHook('-c', [gsdRunPrelude() + s], {
      interpreter: 'bash',
      cwd: fx.root,
      env: { ...process.env, FOSSIL_HOME: fx.home, FOSSIL_USER: fx.user, CLAUDE_ENV_FILE: '' },
      timeoutMs: HOOK_FANOUT_TIMEOUT_MS,
    });
    return { status: r.exitCode, stderr: r.stderr || '' };
  }

  const subs = (over = {}) => ({
    '{checkout_path}': checkoutDir.replace(/\\/g, '/'),
    '{checkout_branch}': 'gsd/01-01',
    '{EXPECTED_BASE_ALTERNATE}': '',
    '{EXPECTED_BASE}': base,
    ...over,
  });

  test('passes in the checkout GSD created, on its branch, forked from the base', () => {
    const r = run(subs());
    assert.equal(r.status, 0, r.stderr);
  });

  test('exits 42 on a base mismatch', () => {
    const r = run(subs({ '{EXPECTED_BASE}': '0'.repeat(64) }));
    assert.equal(r.status, 42, r.stderr);
    assert.match(r.stderr, /base mismatch/);
  });

  test('exits 42 when the prompt names a different branch', () => {
    const r = run(subs({ '{checkout_branch}': 'gsd/other' }));
    assert.equal(r.status, 42, r.stderr);
  });

  test('exits 42 in the main checkout (no .gsd-checkout.json marker)', () => {
    const r = run(subs({ '{checkout_path}': fx.main.replace(/\\/g, '/') }));
    assert.equal(r.status, 42, r.stderr);
  });
});

// ─── #2924: hooks run by default ──────────────────────────────────────────────

describe('commit hooks are not bypassed by default (#2924)', () => {
  test('execute-phase parallel_execution never instructs a default bypass', () => {
    const block = extractNamedBlock(read(EXECUTE_PHASE_PATH), 'parallel_execution');
    assert.ok(block);
    // --no-verify appears only behind the workflow.worktree_skip_hooks opt-out, read with a false default.
    assert.ok(block.includes('gsd_run query config-get workflow.worktree_skip_hooks --raw --default false'), 'the opt-out is read from config');
    assert.match(block, /when it prints `true`, add `--no-verify`/, '--no-verify is gated on the opt-out');
    assert.strictEqual((block.match(/--no-verify/g) || []).length, 1, 'no other --no-verify in the executor prompt');
    assert.match(block, /Otherwise never bypass the hooks/);
  });

  test('execute-plan precommit handling lets hooks run for a parallel executor', () => {
    const block = extractNamedBlock(read(EXECUTE_PLAN_PATH), 'precommit_failure_handling');
    assert.ok(block);
    assert.ok(block.includes('gsd_run vcs commit'));
    assert.ok(/Do NOT bypass them by default/.test(block));
    assert.ok(block.includes('workflow.worktree_skip_hooks --raw --default false'), 'the opt-out is read from config');
    assert.ok(/pass `--no-verify` to `gsd_run vcs commit`/.test(block), 'the opt-out maps to --no-verify');
  });
});

// ─── Executor protections ─────────────────────────────────────────────────────

describe('gsd-executor.md: destructive VCS prohibition and commit protocol', () => {
  const agent = read(EXECUTOR_AGENT_PATH);

  test('the destructive_vcs_prohibition block forbids clean, blanket revert and moving the checkout', () => {
    const block = extractNamedBlock(agent, 'destructive_vcs_prohibition');
    assert.ok(block, 'gsd-executor.md carries a <destructive_vcs_prohibition> block');
    assert.ok(block.includes('`fossil clean`'));
    assert.ok(block.includes('`fossil revert` with no file list'));
    assert.ok(block.includes('`fossil update` / `fossil checkout`'));
    assert.ok(/protected branch/.test(block) && block.includes('#2924'));
    assert.ok(block.includes('`fossil stash`'), 'the stash rule is explained for Fossil');
  });

  test('task commits name an explicit file list through gsd_run vcs commit (no staging index)', () => {
    const block = extractNamedBlock(agent, 'task_commit_protocol');
    assert.ok(block);
    assert.ok(block.includes('gsd_run vcs commit --add-new --user clanker'));
    assert.ok(block.includes('Fossil has no staging index'));
    assert.ok(!/\bgit (add|commit)\b/.test(block));
  });

  test('step 0 enforces the positive gsd/* allow-list in an executor checkout (#2924)', () => {
    const block = extractNamedBlock(agent, 'task_commit_protocol');
    const script = bashFences(block).join('\n');
    assert.ok(script.includes('.gsd-checkout.json'));
    assert.ok(script.includes("'^gsd/[A-Za-z0-9._/-]+$'"));
  });

  test('a post-commit deletion check reads the check-in just made (#1977)', () => {
    const block = extractNamedBlock(agent, 'task_commit_protocol');
    assert.ok(block.includes('fossil diff --brief --from prev --to current'));
    assert.ok(/WARNING: Commit includes file deletions/.test(block));
  });

  test('a database-busy commit is retried, never "fixed" by deleting a lock', () => {
    const block = extractNamedBlock(agent, 'task_commit_protocol');
    assert.ok(/busy\/locked \(SQLite\)/.test(block));
    assert.ok(block.includes('never delete `.fslckout`'));
  });
});

// ─── Wave dispatch and cleanup (execute-phase) ────────────────────────────────

describe('execute-phase: checkout dispatch and manifest-scoped cleanup', () => {
  const content = read(EXECUTE_PHASE_PATH);

  test('no Agent() dispatch carries a harness isolation parameter', () => {
    assert.ok(!/isolation="worktree"/.test(content.replace(/`[^`]*`/g, '')), 'isolation="worktree" only appears as quoted history, if at all');
    assert.ok(content.includes('No isolation= parameter'));
  });

  test('each checkout is created before its dispatch, one at a time (#1511)', () => {
    assert.ok(content.includes('checkout create --plan {plan_id}'));
    assert.ok(/one at a time with `run_in_background: true`/.test(content));
    assert.ok(/Do NOT\s+send all Agent calls in a single message/.test(content));
  });

  test('the executor prompt pins the checkout path and every Bash call cds into it', () => {
    const open = content.indexOf('<checkout path="{checkout_path}" branch="{checkout_branch}">');
    const block = open === -1 ? null : content.slice(open, content.indexOf('</checkout>', open));
    assert.ok(block, 'a <checkout path branch> block is in the prompt');
    assert.ok(block.includes('begin EVERY Bash call with `cd "{checkout_path}" && `'));
    assert.ok(content.includes("PROJECT_ROOT='{checkout_path}'"));
  });

  test('cleanup requires the wave manifest and never discovers checkouts globally (#3384)', () => {
    assert.ok(content.includes('BLOCKED: missing WAVE_CHECKOUT_MANIFEST; refusing broad checkout cleanup (#3384).'));
    assert.ok(/Do not fall\s+back to broad checkout discovery/.test(content));
    const cleanupLine = content.split('\n').find((l) => /gsd_run checkout cleanup-wave --manifest "\$WAVE_CHECKOUT_MANIFEST"/.test(l));
    assert.ok(cleanupLine && /\|\| exit 1/.test(cleanupLine), 'cleanup-wave is fail-closed (#1756/#2384)');
  });

  test('the manifest is opened with a top-level checkouts list and the orchestrator root (#630)', () => {
    assert.ok(content.includes('JSON.stringify({orchestrator_root:process.env.ORCH_ROOT||null,checkouts:[]})'));
  });

  test('both cleanup guards pin to the manifest orchestrator_root and check EXPECTED_BRANCH (#3425)', () => {
    const readers = (content + '\n' + read(CLEANUP_TAIL_PATH)).split('\n').filter((l) => l.includes('PRIMARY_WT=$(MANIFEST="$WAVE_CHECKOUT_MANIFEST" node -e'));
    assert.equal(readers.length, 2, 'templated path and cleanup-tail both resolve PRIMARY_WT from the manifest');
    assert.ok(content.includes('FATAL: orchestrator on \'$ORCH_BRANCH\' but expected \'$EXPECTED_BRANCH\' before checkout cleanup'));
  });

  test('the cleanup-tail removes only manifest checkouts and never forces a dirty one', () => {
    assert.ok(content.includes('execute-phase/steps/checkout-cleanup-tail.md'), 'step 5.5 routes the deviation case to the tail');
    const tail = read(CLEANUP_TAIL_PATH);
    assert.ok(tail.includes('for(const w of j.checkouts||[])if(w.checkout_path)'));
    assert.ok(tail.includes('gsd_run checkout remove --path "$WT" --close-branch'));
    assert.ok(!/remove --path "\$WT" --close-branch --force|remove --path "\$WT" --force/.test(tail.split('\n').filter((l) => !l.includes('echo')).join('\n')), 'no unconditional --force');
  });

  test('executor exit 42 / FATAL is handled fail-closed by the orchestrator (#48)', () => {
    const policy = read(path.join(REPO_ROOT, 'gsd-core', 'workflows', 'execute-phase', 'steps', 'worktree-recovery-policy.md'));
    assert.ok(/exit 42|FATAL/.test(policy));
    assert.ok(/do NOT merge/i.test(policy));
  });
});

// ─── #630: the shipped manifest reader, executed ──────────────────────────────

describe('bug #630: the manifest reader resolves the orchestrator root', () => {
  function readerScript() {
    const m = read(EXECUTE_PHASE_PATH).match(/PRIMARY_WT=\$\(MANIFEST="\$WAVE_CHECKOUT_MANIFEST" node -e '([^']*)'\)/);
    assert.ok(m, 'execute-phase.md carries the manifest reader one-liner');
    return m[1];
  }

  function runReader(manifestBody) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-630-'));
    try {
      const manifest = path.join(dir, 'wave.json');
      fs.writeFileSync(manifest, JSON.stringify(manifestBody) + '\n');
      const r = runNode(['-e', readerScript()], { env: { ...process.env, MANIFEST: manifest } });
      assert.equal(r.exitCode, 0, r.stderr);
      return r.stdout;
    } finally { cleanup(dir); }
  }

  test('a lane orchestrator root is returned verbatim', () => {
    assert.equal(runReader({ orchestrator_root: '/work/lane', checkouts: [] }), '/work/lane');
  });

  test('a manifest without orchestrator_root yields nothing, so the fallback engages', () => {
    assert.equal(runReader({ checkouts: [] }), '');
  });
});

// ─── #48: the execute_waves cwd-drift guard, executed ─────────────────────────

function extractCwdGuardBash() {
  const content = read(EXECUTE_PHASE_PATH);
  const at = content.indexOf('# gsd:guard=orchestrator-cwd-drift');
  assert.notEqual(at, -1, 'execute-phase.md carries the orchestrator cwd-drift guard');
  const start = content.lastIndexOf('```bash', at);
  const end = content.indexOf('```', at);
  const guard = content.slice(start + '```bash'.length, end);
  assert.ok(guard.includes('gsd_run query project-context --raw'));
  assert.ok(guard.includes('.gsd-checkout.json'));
  return guard;
}

describe('bug #48: orchestrator cwd-drift guard — executable e2e', { skip: skipUnless('fossil', 'bash') }, () => {
  let fx;
  let executorDir;
  let executorSubdir;
  let laneDir;
  let guard;

  before(() => {
    fx = createFossilRepo({ prefix: 'gsd-48-' });
    // An executor checkout: second `fossil open`, gsd/* branch, GSD marker.
    executorDir = path.join(fx.root, 'exec');
    fs.mkdirSync(executorDir);
    fossilOrThrow(fx, ['open', fx.repository, '--nosync'], executorDir);
    fossilOrThrow(fx, ['branch', 'new', 'gsd/01-01', 'trunk', '--nosync'], executorDir);
    fossilOrThrow(fx, ['update', 'gsd/01-01'], executorDir);
    fs.writeFileSync(path.join(executorDir, '.gsd-checkout.json'), JSON.stringify({ main: fx.main, branch: 'gsd/01-01', plan: '01-01' }));
    executorSubdir = path.join(executorDir, 'src', 'deep');
    fs.mkdirSync(executorSubdir, { recursive: true });
    // A legitimate unmarked second checkout on a feature branch (a lane orchestrator).
    laneDir = path.join(fx.root, 'lane');
    fs.mkdirSync(laneDir);
    fossilOrThrow(fx, ['open', fx.repository, '--nosync'], laneDir);
    fossilOrThrow(fx, ['branch', 'new', 'feature/lane', 'trunk', '--nosync'], laneDir);
    fossilOrThrow(fx, ['update', 'feature/lane'], laneDir);
    guard = extractCwdGuardBash();
  });

  after(() => { if (fx) cleanupFossilRepo(fx); });

  function runGuard(cwd) {
    const r = runHook('-c', [gsdRunPrelude() + guard], {
      interpreter: 'bash',
      cwd,
      env: { ...process.env, FOSSIL_HOME: fx.home, FOSSIL_USER: fx.user, CLAUDE_ENV_FILE: '' },
      timeoutMs: HOOK_FANOUT_TIMEOUT_MS,
    });
    return { status: r.exitCode, stderr: r.stderr || '' };
  }

  test('passes from the main checkout (exit 0)', () => {
    const r = runGuard(fx.main);
    assert.equal(r.status, 0, r.stderr);
  });

  test('passes from an unmarked lane checkout on a feature branch (exit 0)', () => {
    const r = runGuard(laneDir);
    assert.equal(r.status, 0, r.stderr);
  });

  test('fails closed (exit 1) inside an executor checkout', () => {
    const r = runGuard(executorDir);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /executor checkout/);
  });

  test('fails closed (exit 1) from a subdirectory of an executor checkout', () => {
    const r = runGuard(executorSubdir);
    assert.equal(r.status, 1, r.stderr);
  });

  test('fails closed (exit 1) outside any checkout', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-48-none-'));
    try {
      const r = runGuard(dir);
      assert.equal(r.status, 1, r.stderr);
    } finally { cleanup(dir); }
  });
});

