#!/usr/bin/env node
// gsd-hook-version: {{GSD_VERSION}}
// gsd-windsurf-pre-write.js — Windsurf/Cascade pre_write_code hook (ADR-1239 / #2100)
//
// Cascade (Windsurf's agent) invokes this script before each file-write tool
// call executes, via the workspace/global hooks.json hook bus.
//
// Input schema (Cascade pre_write_code envelope, JSON on stdin):
//   { agent_action_name: 'pre_write_code', trajectory_id, execution_id,
//     timestamp, model_name,
//     tool_info: { file_path, edits: [{ old_string, new_string }] } }
//
// Decision protocol — DISTINCT from Cursor's stdout-JSON form:
//   - exit 0  -> allow the write to proceed (no stdout contract)
//   - exit 2  -> BLOCK the write; the printed stderr text is the reason shown
//                to the agent/user
//
// Behaviour: reimplements the core containment check from
// hooks/gsd-worktree-path-guard.js (shared via hooks/lib/checkout-containment.js)
// — block a write whose file_path lands in a DIFFERENT Fossil checkout than
// the current working directory's, or on a checkout database file. Unlike the
// Claude Code guard this applies in ANY checkout, not only a GSD executor one
// (Cascade has no executor dispatch). No process is started: checkout roots
// come from the nearest checkout database on disk. Fails OPEN on any error, a
// cwd outside every checkout, or a missing build artifact — a hook bug must
// never wedge Cascade.
//
// Cascade hooks docs (reference): https://docs.windsurf.com/llms-full.txt ,
//                                  https://docs.devin.ai/desktop/cascade/hooks

'use strict';

const path = require('path');
const { allow, deny } = require('./lib/hook-exit.js');
const { checkContainment } = require('./lib/checkout-containment.js');

// #3911 (ADR-3889 Phase 7): the exit(2) call site (block(), below) is
// migrated to hook-exit.js's deny(undefined, reason) — see
// gsd-windsurf-pre-command.js's identical note for the fixed defect
// (terminateNow's fd 1/fd 2 writes now run in independent try/catch blocks).

// gsd-core/bin/lib/vcs.cjs (required by checkout-containment.js) is a build
// artifact a raw install may lack (#3582): self-heal once; if it is still
// absent the check reports 'unknown' and this guard fails open with a note.
try {
  const { ensureRuntimeBuild } = require('../gsd-core/bin/ensure-runtime-build.cjs');
  ensureRuntimeBuild();
} catch {
  // artifact absent and not buildable: checkContainment reports 'unknown'
}

function block(reason) {
  deny(undefined, `GSD windsurf pre_write_code guard: ${reason}\n`);
}

let input = '';
const stdinTimeout = setTimeout(() => allow(undefined), 10000);
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  clearTimeout(stdinTimeout);
  try {
    const data = JSON.parse(input || '{}');
    const toolInfo = (data && typeof data.tool_info === 'object' && data.tool_info) || {};
    const rawFilePath = typeof toolInfo.file_path === 'string' ? toolInfo.file_path : '';
    if (!rawFilePath) { allow(undefined); return; }

    const cwd = process.cwd();
    const filePath = path.isAbsolute(rawFilePath) ? path.resolve(rawFilePath) : path.resolve(cwd, rawFilePath);

    const result = checkContainment({ activeDir: cwd, filePath });
    if (result.verdict === 'unknown') {
      // #3911: "could not check" is not "nothing to check" — say so; the allow is unchanged.
      try {
        process.stderr.write(
          'gsd-windsurf-pre-write: could not load gsd-core/bin/lib/vcs.cjs — allowing this write because ' +
          'the checkout could not be resolved, not because it was checked (#3911).\n',
        );
      } catch { /* stderr closed: the allow stands */ }
      allow(undefined);
      return;
    }
    if (result.verdict === 'allow') { allow(undefined); return; }

    if (result.why === 'checkout-db') {
      block(
        `'${filePath}' is a Fossil checkout database, not a file in the active project at ` +
        `'${result.activeRoot}'. Writing to version-control internals via an absolute path is not permitted. ` +
        `Use a relative path. (cwd: '${cwd}')`,
      );
      return;
    }

    // BLOCK: file resolves to a different checkout than the active project.
    block(
      `'${filePath}' resolves to checkout root '${result.fileRoot}' which differs from the active project root ` +
      `'${result.activeRoot}'. This likely means an absolute path was derived from a different checkout. ` +
      `Use a relative path within the active project, or re-derive the base directory with ` +
      `\`fossil info\` (its local-root line) from the active project. (cwd: '${cwd}')`,
    );
  } catch {
    // Silent fail-open — never block a valid tool call due to a hook bug.
    allow(undefined);
  }
});
