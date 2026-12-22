'use strict';

/**
 * Shared fixtures for the #5758 bounded dispatch-isolation sentinel read tests
 * (tests/isolation-sentinel-read.test.cjs, tests/isolation-sentinel-read.platform.test.cjs).
 *
 * Every hook run is a child process under the process seam's default backstop. A reader that
 * blocks (FIFO with no writer, an endless device) is SIGKILLed when the backstop fires and reports
 * `signal: 'SIGKILL'`; a reader that returns exits by itself with `signal: null`. That distinction
 * is the regression signal.
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createFossilRepo, cleanupFossilRepo } = require('./fossil-repo.cjs');
const { runNode, requireExited } = require('./process-seam.cjs');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SENTINEL_MODULE = path.join(REPO_ROOT, 'hooks', 'lib', 'isolation-sentinel.js');
const GUARD_HOOK = path.join(REPO_ROOT, 'hooks', 'gsd-agent-isolation-guard.js');
const CURSOR_HOOK = path.join(REPO_ROOT, 'hooks', 'gsd-cursor-subagent-start.js');

const PHASE = '03';
const PLAN = '03-02-hardening';
const MARKER = `[gsd:dispatch phase="${PHASE}" plan="${PLAN}"] Execute the plan.`;

const LEGACY_REL = path.join('.gsd', 'dispatch-isolation-sentinel.json');
const KEYED_DIR_REL = path.join('.gsd', 'dispatch-isolation');
const KEYED_REL = path.join(KEYED_DIR_REL, `${PHASE}--${PLAN}.json`);

function validBody(overrides = {}) {
  return { isolation: 'none', harness_flag: null, phase: PHASE, plan: PLAN, written_at: Date.now(), ...overrides };
}

/** Valid-JSON sentinel text of exactly `bytes` bytes (padded with trailing spaces). */
function paddedBody(bytes, overrides = {}) {
  const json = JSON.stringify(validBody(overrides));
  if (json.length > bytes) throw new Error(`body is ${json.length} bytes, cannot pad down to ${bytes}`);
  return json + ' '.repeat(bytes - json.length);
}

function writeFileAt(root, rel, text) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

// Fossil fixtures by project root: a hook run against one gets the fixture's FOSSIL_HOME/FOSSIL_USER.
const FOSSIL_PROJECTS = new Map();

function childEnv(root) {
  const env = { ...process.env, GSD_TEST_MODE: '1' };
  const fx = root ? FOSSIL_PROJECTS.get(root) : null;
  if (fx) Object.assign(env, { FOSSIL_HOME: fx.home, FOSSIL_USER: fx.user });
  delete env.GSD_RUNTIME;
  delete env.CURSOR_CONFIG_DIR;
  return env;
}

function spawnReader(args, { input, cwd, root }) {
  const r = runNode(args, {
    input,
    cwd,
    env: childEnv(root),
    killSignal: 'SIGKILL',
  });
  return { status: r.exitCode, signal: r.signal, stdout: r.stdout, stderr: r.stderr, outcome: r.outcome };
}

/** readSentinel(root, {dispatchIds}) in a bounded child. `result` is the parsed return value. */
function readSentinelBounded(root, dispatchIds = null) {
  const script = [
    `const { readSentinel } = require(${JSON.stringify(SENTINEL_MODULE)});`,
    `const ids = JSON.parse(process.argv[2]);`,
    `process.stdout.write(JSON.stringify(readSentinel(process.argv[1], { dispatchIds: ids })));`,
  ].join('\n');
  const r = spawnReader(['-e', script, root, JSON.stringify(dispatchIds)], { input: '', cwd: os.tmpdir(), root });
  let result = null;
  try { result = JSON.parse(r.stdout); } catch { /* a killed child leaves no output */ }
  return { ...r, result };
}

function runGuard(root) {
  const payload = {
    hook_event_name: 'PreToolUse',
    tool_name: 'Agent',
    tool_input: { subagent_type: 'gsd-executor', prompt: MARKER },
  };
  return requireExited(spawnReader([GUARD_HOOK], { input: JSON.stringify(payload), cwd: root, root }), 'agent guard');
}

function runCursor(root) {
  const payload = {
    hook_event_name: 'subagentStart',
    conversation_id: 'conv-1',
    generation_id: 'gen-1',
    workspace_roots: [root],
    subagent_id: 'sub-1',
    subagent_type: 'gsd-executor',
    task: MARKER,
    parent_conversation_id: 'conv-0',
    tool_call_id: 'call-1',
    subagent_model: 'auto',
    is_parallel_worker: false,
  };
  return requireExited(spawnReader([CURSOR_HOOK], { input: JSON.stringify(payload), cwd: os.tmpdir(), root }), 'cursor hook');
}

/**
 * A GSD project in the main checkout of a real Fossil repository (`.planning/` with `config.json`
 * naming `runtime`). Production project roots are checkouts; the guards degrade to 'none' outside one.
 */
function makeFossilProject(prefix, runtime) {
  const fx = createFossilRepo({ prefix });
  const root = fx.main;
  fs.mkdirSync(path.join(root, '.planning'), { recursive: true });
  fs.writeFileSync(path.join(root, '.planning', 'config.json'), JSON.stringify({ runtime }));
  FOSSIL_PROJECTS.set(root, fx);
  return root;
}

/** Project whose config resolves the agent guard to harness-worktree (a flag-less dispatch is denied). */
function makeGuardProject() {
  return makeFossilProject('gsd-5758-guard-', 'claude');
}

/** Project whose config resolves the cursor hook to harness-worktree (main checkout -> deny). */
function makeCursorProject() {
  return makeFossilProject('gsd-5758-cursor-', 'cursor');
}

/** Remove a project made by makeGuardProject/makeCursorProject, repository and all. */
function cleanupProject(root) {
  const fx = FOSSIL_PROJECTS.get(root);
  if (!fx) return;
  FOSSIL_PROJECTS.delete(root);
  cleanupFossilRepo(fx);
}

module.exports = {
  PHASE,
  PLAN,
  LEGACY_REL,
  KEYED_DIR_REL,
  KEYED_REL,
  validBody,
  paddedBody,
  writeFileAt,
  readSentinelBounded,
  runGuard,
  runCursor,
  makeGuardProject,
  makeCursorProject,
  cleanupProject,
};
