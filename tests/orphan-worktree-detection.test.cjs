// Structural checks verify the health seam exports worktree inspection capability.
// Behavioral tests cover detection flow via validate health output.

/**
 * GSD Tools Tests - Orphan/Stale Worktree Detection (W017)
 *
 * Tests for feat/worktree-health-w017-2167:
 *   - Checkout safety module exports health inspection interface (structural)
 *   - No false positives on projects without executor checkouts (Fossil project)
 *   - Adding the check does not regress baseline health status
 */

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { runGsdTools } = require('./helpers.cjs');
const { skipUnless } = require('./helpers/bash-probe.cjs');
const { createFossilProject, cleanupFossilProject } = require('./helpers/fossil-project.cjs');

const FOSSIL_SKIP = skipUnless('fossil');

// ─── Helpers ────────────────────────────────────────────────────────────────

function writeMinimalProjectMd(tmpDir) {
  const sections = ['## What This Is', '## Core Value', '## Requirements'];
  const content = sections.map(s => `${s}\n\nContent here.\n`).join('\n');
  fs.writeFileSync(
    path.join(tmpDir, '.planning', 'PROJECT.md'),
    `# Project\n\n${content}`
  );
}

function writeMinimalRoadmap(tmpDir) {
  fs.writeFileSync(
    path.join(tmpDir, '.planning', 'ROADMAP.md'),
    '# Roadmap\n\n### Phase 1: Setup\n'
  );
}

function writeMinimalStateMd(tmpDir) {
  fs.writeFileSync(
    path.join(tmpDir, '.planning', 'STATE.md'),
    '# Session State\n\n## Current Position\n\nPhase: 1\n'
  );
}

function writeValidConfigJson(tmpDir) {
  fs.writeFileSync(
    path.join(tmpDir, '.planning', 'config.json'),
    JSON.stringify({
      model_profile: 'balanced',
      commit_docs: true,
      workflow: { nyquist_validation: true, ai_integration_phase: true },
    }, null, 2)
  );
}

function setupHealthyProject(tmpDir) {
  writeMinimalProjectMd(tmpDir);
  writeMinimalRoadmap(tmpDir);
  writeMinimalStateMd(tmpDir);
  writeValidConfigJson(tmpDir);
  fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '01-setup'), { recursive: true });
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. Structural: checkout safety module exposes inspection interface
// ─────────────────────────────────────────────────────────────────────────────

describe('W017: structural presence', () => {
  test('checkout-safety module exports inspectCheckoutHealth', () => {
    const modulePath = path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', 'checkout-safety.cjs');
    const seam = require(modulePath);
    assert.strictEqual(typeof seam.inspectCheckoutHealth, 'function');
  });

  test('checkout-safety module exports executor checkout listing interface', () => {
    const modulePath = path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', 'checkout-safety.cjs');
    const seam = require(modulePath);
    assert.strictEqual(typeof seam.listExecutorCheckouts, 'function');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. No executor checkouts = no W017
// ─────────────────────────────────────────────────────────────────────────────

describe('W017: no false positives', { skip: FOSSIL_SKIP }, () => {
  let fx;
  let tmpDir;

  beforeEach(() => {
    fx = createFossilProject();
    tmpDir = fx.dir;
    setupHealthyProject(tmpDir);
  });

  afterEach(() => cleanupFossilProject(fx));

  test('no W017 when project has no linked worktrees', () => {
    const result = runGsdTools('validate health --raw', tmpDir, { FOSSIL_HOME: fx.home, FOSSIL_USER: fx.user });
    assert.ok(result.success, `validate health should succeed: ${result.error || ''}`);
    const parsed = JSON.parse(result.output);

    // Collect all warning codes
    const warningCodes = (parsed.warnings || []).map(w => w.code);
    assert.ok(!warningCodes.includes('W017'), `W017 should not fire when no executor checkouts exist, got warnings: ${JSON.stringify(warningCodes)}`);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. Clean project still reports healthy
// ─────────────────────────────────────────────────────────────────────────────

describe('W017: no regression on healthy projects', { skip: FOSSIL_SKIP }, () => {
  let fx;
  let tmpDir;

  beforeEach(() => {
    fx = createFossilProject();
    tmpDir = fx.dir;
    setupHealthyProject(tmpDir);
  });

  afterEach(() => cleanupFossilProject(fx));

  test('validate health still reports healthy on a clean project', () => {
    const result = runGsdTools('validate health --raw', tmpDir, { FOSSIL_HOME: fx.home, FOSSIL_USER: fx.user });
    assert.ok(result.success, `validate health should succeed: ${result.error || ''}`);
    const parsed = JSON.parse(result.output);
    assert.equal(parsed.status, 'healthy', `Expected healthy status, got ${parsed.status}. Errors: ${JSON.stringify(parsed.errors)}. Warnings: ${JSON.stringify(parsed.warnings)}`);
  });
});
