'use strict';
// hooks/lib/vcs-probe.js — classify a bounded fossil probe's result,
// distinguishing a GENUINE negative answer (fossil ran and said "no") from
// "could not determine" (timeout / spawn failure / signal kill) — #3911.
// A timed-out probe looks exactly like "not a checkout" (exit 0, empty
// output) unless the result is inspected for error/signal, so a guard that
// fails open on it must say why. This module never changes a decision or an
// exit code; it only answers "was this answer real?".
//
// Accepted shapes: a raw spawnSync() result, the seam's SpawnResultOutput
// ({ exitCode, signal, error, timedOut }), or a VcsResult from
// gsd-core/bin/lib/vcs.cjs, whose `indeterminate` flag is the same rule.
// Raw results follow tests/helpers/process-seam.cjs's evidence-over-
// classification order: a populated `status` outranks an attached `error`.

/**
 * @param {*} result a raw spawnSync() result, a SpawnResultOutput, or a VcsResult
 * @returns {{determined: true} | {determined: false, reason: string}}
 */
function classifyVcsProbe(result) {
  if (result && typeof result.ok === 'boolean') {
    if (result.ok || result.indeterminate !== true) return { determined: true };
    return { determined: false, reason: typeof result.reason === 'string' && result.reason ? result.reason : 'could not run (unknown reason)' };
  }
  if (result && typeof result.timedOut === 'boolean' && 'exitCode' in result) {
    if (result.timedOut) return { determined: false, reason: result.signal ? `timed out (signal ${result.signal})` : 'timed out' };
    if (result.signal) return { determined: false, reason: `timed out (signal ${result.signal})` };
    if (result.exitCode === 127 || (result.error && result.exitCode !== 0)) {
      const code = result.error && result.error.code ? result.error.code : 'ENOENT';
      return { determined: false, reason: `spawn failed (${code})` };
    }
    return { determined: true };
  }

  const error = result && result.error;
  const status = result ? result.status : null;
  const signal = result ? result.signal : null;

  if (!error && signal === null) {
    // A real exit — status 0 or non-zero is a genuine, trustworthy answer.
    return { determined: true };
  }
  if (status !== null && status !== undefined) {
    // `status` is only ever populated by a real exit; it outranks an attached
    // `error` even at the exact timeout boundary (process-seam.cjs's own
    // "evidence over classification" rule).
    return { determined: true };
  }

  const code = error ? (error.code ?? null) : null;
  let reason;
  if (code === 'ETIMEDOUT' || (signal !== null && signal !== undefined)) {
    reason = signal ? `timed out (signal ${signal})` : 'timed out';
  } else if (code) {
    reason = `spawn failed (${code})`;
  } else {
    reason = 'could not run (unknown reason)';
  }
  return { determined: false, reason };
}

/**
 * If `result` could not be determined (timeout / spawn failure / signal
 * kill), write a stderr diagnostic naming the probe and why — never changes
 * any exit code, never throws. A no-op when the probe genuinely ran and
 * answered.
 *
 * @param {string} hookName - e.g. 'gsd-statusline'
 * @param {string} probeLabel - e.g. "fossil changes --differ"
 * @param {*} result - see classifyVcsProbe
 */
function reportIfUndetermined(hookName, probeLabel, result) {
  const classification = classifyVcsProbe(result);
  if (classification.determined) return;
  try {
    process.stderr.write(
      `${hookName}: fossil probe '${probeLabel}' ${classification.reason} — ` +
      `allowing this call because the probe's answer is unknown, not because ` +
      `fossil answered "no" (#3911).\n`
    );
  } catch {
    // A stderr write failing (EPIPE, closed fd) must never itself change the
    // hook's fail-open outcome.
  }
}

// Per-probe budget for the fossil probes of BLOCKING guards. A probe that times
// out fails OPEN (see reportIfUndetermined above), which is the same outcome
// as the host killing the hook — so a budget sized to a typical ~0.1s run
// silently disables the gate on a starved host (a 2000ms budget was exceeded
// on a loaded Windows runner, #5180). Worst case for a guard that runs up to
// BLOCKING_GUARD_MAX_SEQUENTIAL_PROBES sequential probes:
//   3 x 5000ms + ~500ms node start/kill/reap = ~15.5s,
// inside the 120s host budget blocking guards are registered with (#3981).
// The containment guards (worktree path, windsurf pre-write, workflow
// force-add) now answer from the filesystem with no probe at all; the budget
// stays the contract the host adapters (.opencode/.kilo plugins, pi) size
// their kill timers from, so a guard that ever probes again cannot undercut it.
const BLOCKING_GUARD_PROBE_TIMEOUT_MS = 5000;
const BLOCKING_GUARD_MAX_SEQUENTIAL_PROBES = 3;

module.exports = {
  classifyVcsProbe,
  reportIfUndetermined,
  BLOCKING_GUARD_PROBE_TIMEOUT_MS,
  BLOCKING_GUARD_MAX_SEQUENTIAL_PROBES,
};
