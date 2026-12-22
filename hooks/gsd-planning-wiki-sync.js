#!/usr/bin/env node
'use strict';
// gsd-hook-version: {{GSD_VERSION}}
// gsd-planning-wiki-sync.js — write-through for planning docs kept in the
// Fossil wiki (ADR-XXXX §3, Phase 7b).
//
//  - PostToolUse on Write/Edit/MultiEdit of a file under `.planning/`: push
//    that one page (`planning push --path <rel>` semantics). A page that moved
//    since the last pull is refused (stale_page), and the agent is told to run
//    `gsd-tools planning pull`.
//  - SessionStart: `planning pull` refreshes the mirror from the wiki.
//
// Advisory only: always exits 0. A no-op when the project's store is "files",
// when the path is local state/config/cache, or outside a Fossil checkout.
// A fossil call that timed out or could not spawn is reported on stderr as
// "could not tell" (#3911, hooks/lib/vcs-probe.js), never as a sync failure.

const path = require('node:path');
const { HOOK_ON_CRASH, allow, crash } = require('./lib/hook-exit.js');
const { reportIfUndetermined } = require('./lib/vcs-probe.js');

const ON_CRASH = HOOK_ON_CRASH.ALLOW;
const HOOK_NAME = 'gsd-planning-wiki-sync';
/** Per fossil call. A push is ~3 calls (export, id, commit) plus the index page; the host budget is 30s. */
const FOSSIL_TIMEOUT_MS = 5000;
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'write_file', 'replace']);

function ensureBuild() {
  try {
    const { ensureRuntimeBuild } = require('../gsd-core/bin/ensure-runtime-build.cjs');
    ensureRuntimeBuild();
  } catch { /* an installed tree ships the build */ }
}

function loadStore() {
  ensureBuild();
  try {
    return require('../gsd-core/bin/lib/planning-store-wiki.cjs');
  } catch {
    return null;
  }
}

function context(event, text) {
  return { hookSpecificOutput: { hookEventName: event, additionalContext: text } };
}

/** Pure decision for tests: returns the payload to print (or undefined). `store` is the compiled module. */
function decide(input, store = loadStore(), deps = { timeout: FOSSIL_TIMEOUT_MS }) {
  if (!input || typeof input !== 'object' || store === null) return undefined;
  const event = input.hook_event_name;
  const cwd = typeof input.cwd === 'string' && input.cwd !== '' ? input.cwd : process.cwd();

  if (event === 'SessionStart') {
    const root = projectRootFor(cwd);
    if (root === null) return undefined;
    const r = store.pullProject(root, deps);
    if (r.indeterminate) reportIfUndetermined(HOOK_NAME, 'fossil wiki (pull)', { ok: false, indeterminate: true, reason: (r.errors || []).join('; ') });
    const conflicts = Array.isArray(r.conflicts) ? r.conflicts : [];
    if (conflicts.length > 0) {
      return context('SessionStart', `GSD planning mirror: ${conflicts.length} page(s) changed both locally and in the Fossil wiki and were left as they are: ${conflicts.join(', ')}. Resolve before editing them (the wiki is the source of truth).`);
    }
    return undefined;
  }

  if (event !== 'PostToolUse' && event !== 'AfterTool') return undefined;
  if (!WRITE_TOOLS.has(input.tool_name)) return undefined;
  const ti = input.tool_input || {};
  const file = typeof ti.file_path === 'string' ? ti.file_path : (typeof ti.path === 'string' ? ti.path : null);
  if (file === null) return undefined;
  const abs = path.resolve(cwd, file);
  if (!abs.split(path.sep).includes('.planning')) return undefined;
  const r = store.pushFile(abs, deps);
  if (r.skipped) return undefined;
  if (r.indeterminate) {
    reportIfUndetermined(HOOK_NAME, 'fossil wiki (push)', { ok: false, indeterminate: true, reason: (r.errors || []).join('; ') });
    return undefined;
  }
  if (Array.isArray(r.stale) && r.stale.length > 0) {
    return context('PostToolUse', `GSD planning: the wiki page for .planning/${r.path} changed since this mirror was pulled, so your edit was NOT written to the wiki (stale_page). Run \`gsd-tools planning pull\`, re-apply the edit, and it will sync.`);
  }
  if (r.ok !== true && Array.isArray(r.errors) && r.errors.length > 0) {
    try { process.stderr.write(`${HOOK_NAME}: push of .planning/${r.path} failed: ${r.errors.join('; ')}\n`); } catch { /* fail open */ }
  }
  return undefined;
}

/**
 * The project root for a session that starts in `start`, from the Project
 * Context seam (ADR-4908): null when no `.planning` is found or the compiled
 * seam cannot load.
 */
function projectRootFor(start) {
  ensureBuild();
  try {
    const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');
    const ctx = resolveProjectContext(start);
    return ctx.provenance.source === 'none' ? null : ctx.projectRoot;
  } catch {
    return null;
  }
}

function main() {
  let raw = '';
  const stdinTimeout = setTimeout(() => allow(undefined), 8000);
  process.stdin.on('error', () => { clearTimeout(stdinTimeout); allow(undefined); });
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { raw += chunk; });
  process.stdin.on('end', () => {
    clearTimeout(stdinTimeout);
    try {
      allow(decide(JSON.parse(raw)));
    } catch {
      crash(ON_CRASH, undefined);
    }
  });
}

if (require.main === module) main();

module.exports = { decide, projectRootFor, FOSSIL_TIMEOUT_MS };
